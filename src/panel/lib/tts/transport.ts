/**
 * 豆包语音合成大模型 3.0 transport — panel side.
 *
 * Primary path: the bidirectional WebSocket
 * (`wss://voice.cn-beijing.volces.com/api/v3/text-to-speech/{voice_id}/streaming-input`).
 * One session per socket. Text goes up in batches (`text` + `flush`) and every
 * flushed batch comes back as ONE standalone mp3 — the API documents a separate
 * file header per batch (verified live 2026-12-04) — which is exactly the unit
 * the engine, the segment cache and the WebAudio player already work with.
 * Consecutive batches of one answer share a socket, so a long answer is not
 * one HTTP request per segment.
 *
 * WHY THIS RUNS IN THE PANEL AND NOT IN THE WORKER. The browser WebSocket API
 * cannot set request headers, and the API authenticates the handshake with
 * `X-Api-Key`; a declarativeNetRequest session rule adds it (platform/dnr.ts).
 * But Chrome does not apply modifyHeaders rules to a WebSocket upgrade asked
 * for by an extension SERVICE WORKER (Chromium issue 40815149; measured
 * 2026-12-04 on Chrome 159: the worker's socket is refused, a side-panel's and
 * a tab's are accepted). So the socket is opened here — where synthesis was
 * always consumed anyway — and the worker is not part of TTS at all. The rule
 * lives exactly from before the socket is created to its `open` event, and
 * handshakes are serialized, so one transient rule serves them all.
 *
 * Fallback: when the socket cannot be established at all — no
 * declarativeNetRequest, a refused handshake, a network that blocks WebSocket
 * — the same batch runs over the HTTP streaming endpoint. Over HTTP an auth
 * failure comes back as a readable JSON `error` event; a browser WebSocket only
 * ever reports "connection failed". After a failed handshake the socket path
 * sits out a cooldown, so a systematically blocked network does not pay the
 * handshake timeout on every segment.
 *
 * Pooling: playback uses ONE session at a time (consecutive batches share it),
 * downloads two in parallel (speed matters there, continuity does not). An
 * idle session is closed after SESSION_IDLE_CLOSE_MS; nothing here outlives
 * the page. (The side panel and a fullscreen tab each have their own pool. If
 * both happen to handshake in the same instant, one may lose the shared rule
 * early and use HTTP for that batch — benign, and rare.)
 */

import { TTS_AUDIO_PARAMS, type TtsConfig } from '@/shared/tts-params';
import { removeSessionRules, setSessionHeaderRule } from '@/platform/dnr';

export const TTS_WS_BASE = 'wss://voice.cn-beijing.volces.com/api/v3/text-to-speech';
export const TTS_HTTP_BASE = 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech';
/** Session rule that injects X-Api-Key into the handshake (next to the podcast's 4201). */
export const TTS_WS_RULE_ID = 4202;

const FINAL_FLUSHED = 'TTS_STREAM_FINAL_REASON_FLUSHED';
const FINAL_CLOSED = 'TTS_STREAM_FINAL_REASON_CLOSED';

const HANDSHAKE_TIMEOUT_MS = 10_000;
const READY_TIMEOUT_MS = 10_000;
/** No server event for this long while a batch is in flight → the batch fails. */
const BATCH_IDLE_TIMEOUT_MS = 30_000;
/**
 * An idle pooled session is closed after this long. Only bounds how long an
 * idle socket is kept: the server itself still synthesized on a session that
 * had been idle for 35s (live probe).
 */
export const SESSION_IDLE_CLOSE_MS = 20_000;
/** The socket is shut this long after `close`, whether or not the server answered. */
const CLOSE_TIMEOUT_MS = 3_000;
/** After a failed handshake, go straight to HTTP for this long. */
export const WS_COOLDOWN_MS = 60_000;
const DOWNLOAD_SESSIONS = 2;

// ---------------------------------------------------------------------------
// Wire types
// ---------------------------------------------------------------------------

/** `play` = one serialized session; `download` = sessions in parallel. */
export type TtsMode = 'play' | 'download';

type ClientEvent =
  | {
      event: 'init';
      model_id: string;
      language_code: string;
      output_format: object;
      text_normalization: boolean;
      enable_markdown_filter: boolean;
    }
  | { event: 'text'; content: string }
  | { event: 'flush' }
  | { event: 'close' };

export interface TtsApiError {
  type?: string;
  code?: string;
  message?: string;
  param?: string | null;
  request_id?: string;
}

export type TtsServerEvent =
  | { event: 'ready'; session_id?: string }
  | { event: 'audio'; audio: string }
  | { event: 'alignment'; text?: string; words?: unknown[] }
  | { event: 'final'; is_final?: boolean; reason?: string }
  | { event: 'error'; error: TtsApiError };

/** One server event — a JSON text frame, or an already-parsed JSON body. Anything else is null. */
export function parseServerEvent(raw: unknown): TtsServerEvent | null {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object') return null;
  if (typeof (parsed as { event?: unknown }).event !== 'string') return null;
  return parsed as TtsServerEvent;
}

/** The `init` parameters (WS) and the request body minus `text` (HTTP) — one definition for both. */
function initParams(config: TtsConfig) {
  return {
    model_id: config.modelId,
    language_code: config.language,
    output_format: {
      format: TTS_AUDIO_PARAMS.format,
      sample_rate: TTS_AUDIO_PARAMS.sampleRate,
      bit_rate: TTS_AUDIO_PARAMS.bitRate,
    },
    text_normalization: true,
    // The engine strips Markdown itself before sending — the text it sends is the cache key.
    enable_markdown_filter: false,
  };
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class TtsError extends Error {
  constructor(
    message: string,
    /** i18n key naming the failure class for the toast. */
    readonly errorKey: string = 'error.ttsSynthFailed',
    /** The transport could not be established — the caller may fall back to HTTP. */
    readonly connectFailure = false,
    /** The socket died before any audio reached this batch — a fresh session may fix it. */
    readonly retryable = false
  ) {
    super(message);
    this.name = 'TtsError';
  }
}

/** i18n key naming the failure class of an API `error` event (by its `code`). */
export function errorKeyForCode(code: string | undefined): string {
  switch (code) {
    case 'invalid_api_key':
    case 'missing_api_key':
    case 'invalid_authorization_header':
    case 'unauthorized': // what the endpoint really answers to a bad key (seen live, HTTP 401)
      return 'error.ttsAuth';
    case 'insufficient_credits':
      return 'error.ttsCredits';
    case 'voice_not_found':
    case 'invalid_voice_id':
    case 'voice_access_denied':
      return 'error.ttsVoice';
    case 'forbidden':
    case 'insufficient_permissions':
    case 'model_access_denied':
    case 'model_not_found':
      return 'error.ttsPermission';
    case 'rate_limit_exceeded':
    case 'concurrent_limit_exceeded':
      return 'error.ttsBusy';
    default:
      return 'error.ttsError';
  }
}

/** The API's own error as a TtsError. Code, message and request id all reach the toast. */
export function apiError(err: TtsApiError | null | undefined, context = ''): TtsError {
  const code = typeof err?.code === 'string' ? err.code : '';
  const message = typeof err?.message === 'string' ? err.message : '';
  const requestId = typeof err?.request_id === 'string' ? err.request_id : '';
  const text =
    `${code ? `${code}: ` : ''}${message || 'TTS synthesis failed'}` +
    `${context ? ` [${context}]` : ''}${requestId ? ` (request_id ${requestId})` : ''}`;
  return new TtsError(text, errorKeyForCode(code));
}

// ---------------------------------------------------------------------------
// Socket
// ---------------------------------------------------------------------------

const socketUrl = (voiceId: string): string => `${TTS_WS_BASE}/${encodeURIComponent(voiceId)}/streaming-input`;

function handshake(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const settle = (error: Error | null): void => {
      if (timer) clearTimeout(timer);
      ws.removeEventListener('open', onOpen);
      ws.removeEventListener('error', onError);
      ws.removeEventListener('close', onClose);
      if (error) reject(error);
      else resolve();
    };
    const onOpen = (): void => settle(null);
    const onError = (): void =>
      settle(new TtsError('WebSocket handshake failed (rejected or blocked)', 'error.ttsFailed', true));
    const onClose = (): void => settle(new TtsError('WebSocket closed during the handshake', 'error.ttsFailed', true));
    timer = setTimeout(
      () => settle(new TtsError('WebSocket handshake timed out', 'error.ttsFailed', true)),
      HANDSHAKE_TIMEOUT_MS
    );
    ws.addEventListener('open', onOpen);
    ws.addEventListener('error', onError);
    ws.addEventListener('close', onClose);
  });
}

/** Handshakes run one at a time: each owns the transient header rule from install to `open`. */
let handshakeChain: Promise<unknown> = Promise.resolve();

async function openSocket(config: TtsConfig, WebSocketImpl: typeof WebSocket): Promise<WebSocket> {
  const attempt = async (): Promise<WebSocket> => {
    // The rule carries the API Key: it exists exactly from here to the socket's `open`.
    try {
      await setSessionHeaderRule({
        id: TTS_WS_RULE_ID,
        urlFilter: `|${TTS_WS_BASE}/`,
        resourceTypes: ['websocket'],
        headers: { 'X-Api-Key': config.apiKey },
      });
    } catch (e) {
      throw new TtsError(`${(e as Error).message} — the handshake cannot carry X-Api-Key`, 'error.ttsFailed', true);
    }
    let ws: WebSocket;
    try {
      ws = new WebSocketImpl(socketUrl(config.voiceId));
    } catch (e) {
      await removeSessionRules([TTS_WS_RULE_ID]);
      throw new TtsError(`WebSocket could not be created: ${(e as Error).message}`, 'error.ttsFailed', true);
    }
    try {
      await handshake(ws);
      return ws;
    } catch (e) {
      try {
        ws.close();
      } catch {
        /* never opened */
      }
      throw e;
    } finally {
      await removeSessionRules([TTS_WS_RULE_ID]);
    }
  };
  const next = handshakeChain.then(attempt, attempt);
  handshakeChain = next.catch(() => {});
  return next;
}

/** Startup sweep: a rule could only be orphaned by a page torn down mid-handshake, and it carries the key. */
export async function removeTtsHandshakeRule(): Promise<void> {
  await removeSessionRules([TTS_WS_RULE_ID]);
}

// ---------------------------------------------------------------------------
// Session — one socket, batches in FIFO order
// ---------------------------------------------------------------------------

interface Batch {
  text: string;
  onChunk: (bytes: ArrayBuffer) => void;
  /** Playback stopped listening: the audio is drained and dropped, the session stays usable. */
  cancelled: boolean;
  /** Whether any audio arrived — guards the "nothing arrived, try a fresh session" retry. */
  gotAudio: boolean;
  sent: boolean;
  resolve: () => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

const noop = (): void => {};

export interface TtsSessionHooks {
  /** The queue just emptied — the session can take a batch again. */
  onDrained: (session: TtsSession) => void;
  /** The session is unusable from this moment on. */
  onDead: (session: TtsSession, error: Error) => void;
  /** The session has been idle for SESSION_IDLE_CLOSE_MS. */
  onIdle: (session: TtsSession) => void;
}

export class TtsSession {
  /** Resolves on the server's `ready` — the earliest a batch may be sent. */
  readonly ready: Promise<void>;

  private queue: Batch[] = [];
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private failure: Error | null = null;
  private readySettled = false;
  private closing = false;
  private resolveReady!: () => void;
  private rejectReady!: (e: Error) => void;

  constructor(
    private readonly ws: WebSocket,
    config: TtsConfig,
    private readonly hooks: TtsSessionHooks
  ) {
    this.ready = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    const readyTimer = setTimeout(
      () => this.fail(new TtsError('TTS session was not ready in time', 'error.ttsFailed', true)),
      READY_TIMEOUT_MS
    );
    this.ready.then(
      () => clearTimeout(readyTimer),
      () => clearTimeout(readyTimer)
    );

    ws.addEventListener('message', (ev) => this.onMessage(ev));
    ws.addEventListener('close', (ev) => this.fail(this.transportError(`WebSocket closed (${ev.code})`)));
    ws.addEventListener('error', () => this.fail(this.transportError('WebSocket error')));

    if (!this.send({ event: 'init', ...initParams(config) })) {
      this.fail(new TtsError('WebSocket could not send init', 'error.ttsFailed', true));
    }
  }

  /**
   * The socket died. Before `ready` this is a transport that never came up
   * (→ HTTP fallback); after it, a session that died mid-flight. Such a
   * session is worth one silent retry on a fresh socket ONLY while nothing
   * has reached the batch in flight — retrying a half-delivered batch would
   * deliver its beginning twice. Once audio arrived, the batch fails and the
   * engine re-synthesizes the whole segment.
   */
  private transportError(message: string): TtsError {
    const headGotAudio = this.queue[0]?.gotAudio ?? false;
    return new TtsError(message, 'error.ttsFailed', !this.readySettled, !headGotAudio);
  }

  /** True when the session can take a batch right away. */
  isIdle(): boolean {
    return !this.failure && !this.closing && this.readySettled && this.queue.length === 0;
  }

  /**
   * Submit one batch: `text` + `flush`. Resolves on `final(FLUSHED)` — the
   * moment the batch's complete mp3 has been delivered through `onChunk`.
   */
  run(text: string, onChunk: (bytes: ArrayBuffer) => void, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (this.failure) {
        reject(this.failure);
        return;
      }
      if (this.closing) {
        reject(new TtsError('TTS session is closing', 'error.ttsFailed', false, true));
        return;
      }
      const batch: Batch = {
        text,
        onChunk,
        cancelled: false,
        gotAudio: false,
        sent: false,
        resolve,
        reject,
        timer: null,
      };
      this.queue.push(batch);
      signal?.addEventListener('abort', () => this.cancel(batch), { once: true });
      if (signal?.aborted) this.cancel(batch);
      if (this.queue[0] === batch) this.pump();
    });
  }

  /**
   * Idle close: end the session politely (`close` → `final(CLOSED)`), bounded
   * by a timer. Measured live (2026-12-04): the server answers `close` with
   * `final(CLOSED)` while it was sent within ~8s of the last activity, and
   * ignores it after ~20s idle (the socket just stays open) — which is why
   * the timer closes it regardless. Either way the session is over for us.
   */
  retire(): void {
    if (this.failure || this.closing) return;
    this.closing = true;
    this.clearIdleTimer();
    this.send({ event: 'close' });
    setTimeout(() => this.dispose(), CLOSE_TIMEOUT_MS);
  }

  /** The session is over: every queued batch fails with `error` (cancelled ones just resolve). */
  fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    if (!this.readySettled) {
      this.readySettled = true;
      this.rejectReady(error);
    }
    this.clearIdleTimer();
    const pending = this.queue;
    this.queue = [];
    for (const batch of pending) this.settle(batch, batch.cancelled ? null : error);
    this.dispose();
    this.hooks.onDead(this, error);
  }

  // --- internals -------------------------------------------------------------

  /** Stop forwarding this batch's audio. It is still drained to its `final`, so the session stays in sync. */
  private cancel(batch: Batch): void {
    if (batch.cancelled) return;
    batch.cancelled = true;
    batch.onChunk = noop;
    batch.resolve();
  }

  private dispose(): void {
    this.closing = true;
    try {
      this.ws.close();
    } catch {
      /* already closed */
    }
  }

  private send(event: ClientEvent): boolean {
    try {
      this.ws.send(JSON.stringify(event));
      return true;
    } catch {
      return false;
    }
  }

  private onMessage(ev: MessageEvent): void {
    const msg = parseServerEvent(ev.data);
    if (!msg) return;
    const head = this.queue[0];
    switch (msg.event) {
      case 'ready':
        if (!this.readySettled) {
          this.readySettled = true;
          this.resolveReady();
        }
        return;
      case 'audio': {
        // Audio only means something for the head batch; anything else is late.
        if (typeof msg.audio !== 'string' || !msg.audio || !head) return;
        let bytes: ArrayBuffer;
        try {
          bytes = decodeBase64(msg.audio);
        } catch {
          this.fail(new TtsError('Undecodable audio chunk', 'error.ttsSynthFailed'));
          return;
        }
        head.gotAudio = true;
        head.onChunk(bytes);
        this.kick(head);
        return;
      }
      case 'alignment':
        if (head) this.kick(head);
        return;
      case 'final':
        // `is_final` is true on both finals — only `reason` tells them apart.
        if (msg.reason === FINAL_FLUSHED) {
          if (!head) return;
          this.queue.shift();
          this.settle(head, null);
          this.pump();
        } else if (msg.reason === FINAL_CLOSED) {
          // The reply to our own `close` (idle retirement), or an unexpected
          // end — with a batch in flight, that batch failed.
          this.fail(new TtsError('The server ended the session', 'error.ttsFailed', false, true));
        }
        return;
      case 'error':
        this.fail(apiError(msg.error));
        return;
    }
  }

  /** The head changed: start the next batch, or start the idle countdown. */
  private pump(): void {
    this.clearIdleTimer();
    const next = this.queue[0];
    if (!next) {
      this.idleTimer = setTimeout(() => {
        this.idleTimer = null;
        this.hooks.onIdle(this);
      }, SESSION_IDLE_CLOSE_MS);
      this.hooks.onDrained(this);
      return;
    }
    if (next.sent) return;
    next.sent = true;
    if (!this.send({ event: 'text', content: next.text }) || !this.send({ event: 'flush' })) {
      this.fail(new TtsError('WebSocket could not send the batch', 'error.ttsFailed', false, !next.gotAudio));
      return;
    }
    this.kick(next);
  }

  /** (Re)arm the no-data watchdog of a batch in flight. */
  private kick(batch: Batch): void {
    if (batch.timer) clearTimeout(batch.timer);
    batch.timer = setTimeout(() => {
      batch.timer = null;
      this.fail(new TtsError('No data from the TTS server for 30s', 'error.ttsFailed', false, !batch.gotAudio));
    }, BATCH_IDLE_TIMEOUT_MS);
  }

  private settle(batch: Batch, error: Error | null): void {
    if (batch.timer) {
      clearTimeout(batch.timer);
      batch.timer = null;
    }
    if (error) batch.reject(error);
    else batch.resolve();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }
}

// ---------------------------------------------------------------------------
// Pool
// ---------------------------------------------------------------------------

const pools: Record<TtsMode, TtsSession[]> = { play: [], download: [] };
/** Sessions being opened right now — they count against their mode's limit before they exist. */
const opening: Record<TtsMode, number> = { play: 0, download: 0 };
/** Requests waiting for a session of their mode to free up or appear (FIFO). */
const slotWaiters: Record<TtsMode, Array<() => void>> = { play: [], download: [] };
/** JSON of the config both pools were opened for (key, voice, model, language). */
let pooledFor = '';
/** Until this time, requests skip the socket and go straight to HTTP. */
let wsDownUntil = 0;

const sessionLimit = (mode: TtsMode): number => (mode === 'download' ? DOWNLOAD_SESSIONS : 1);

/** One waiting request of `mode` re-evaluates the pool (a session drained, appeared, or died). */
function notifySlot(mode: TtsMode): void {
  slotWaiters[mode].shift()?.();
}

function waitForSlot(mode: TtsMode): Promise<void> {
  return new Promise((resolve) => slotWaiters[mode].push(resolve));
}

function drop(session: TtsSession): void {
  for (const pool of [pools.play, pools.download]) {
    const i = pool.indexOf(session);
    if (i >= 0) pool.splice(i, 1);
  }
}

async function openSession(config: TtsConfig, mode: TtsMode, WebSocketImpl: typeof WebSocket): Promise<TtsSession> {
  const ws = await openSocket(config, WebSocketImpl);
  const session = new TtsSession(ws, config, {
    onDrained: () => notifySlot(mode),
    onDead: (s) => {
      drop(s);
      notifySlot(mode);
    },
    onIdle: (s) => {
      drop(s);
      s.retire();
    },
  });
  await session.ready;
  return session;
}

/**
 * A session of `mode` for the next batch: an idle one if there is, else a new
 * one while the mode's limit allows, else the first to free up. Requests are
 * served in arrival order — one opened by this request is this request's.
 */
async function acquire(config: TtsConfig, mode: TtsMode, WebSocketImpl: typeof WebSocket): Promise<TtsSession> {
  const key = JSON.stringify(config);
  if (pooledFor !== key) {
    // A setting changed: every pooled session is bound to the old key / voice / language.
    pooledFor = key;
    for (const pool of [pools.play, pools.download]) pool.splice(0).forEach((s) => s.retire());
  }
  const pool = pools[mode];
  // Bounded only against a pathological wake-up loop; every round is triggered by a real pool event.
  for (let round = 0; round < 50; round++) {
    const idle = pool.find((s) => s.isIdle());
    if (idle) return idle;
    if (pool.length + opening[mode] < sessionLimit(mode)) {
      opening[mode]++;
      let session: TtsSession;
      try {
        session = await openSession(config, mode, WebSocketImpl);
      } finally {
        opening[mode]--;
        notifySlot(mode);
      }
      if (pooledFor !== key) {
        session.retire();
        continue;
      } // a setting changed during the handshake
      pool.push(session);
      // Whoever is already waiting for this mode gets its turn AFTER this
      // request has taken the session it just opened.
      queueMicrotask(() => notifySlot(mode));
      return session;
    }
    await waitForSlot(mode);
  }
  throw new TtsError('No TTS session became available', 'error.ttsFailed');
}

/**
 * One batch over the pooled WebSocket sessions. Rejects with a
 * `connectFailure` TtsError when the transport could not be established; any
 * other failure belongs to this batch and is final.
 */
async function runBatch(
  config: TtsConfig,
  text: string,
  opts: { mode: TtsMode; onChunk: (bytes: ArrayBuffer) => void; signal?: AbortSignal },
  WebSocketImpl: typeof WebSocket = WebSocket
): Promise<void> {
  if (Date.now() < wsDownUntil) {
    throw new TtsError('WebSocket transport is in cooldown after a failed handshake', 'error.ttsFailed', true);
  }
  for (let attempt = 0; ; attempt++) {
    let session: TtsSession;
    try {
      session = await acquire(config, opts.mode, WebSocketImpl);
    } catch (e) {
      if (e instanceof TtsError && e.connectFailure) wsDownUntil = Date.now() + WS_COOLDOWN_MS;
      throw e;
    }
    if (opts.signal?.aborted) return;
    try {
      await session.run(text, opts.onChunk, opts.signal);
      return;
    } catch (e) {
      // A pooled socket that turned out dead before any audio reached this
      // batch (closed while idle, a server-side idle cutoff): one fresh session.
      if (attempt === 0 && e instanceof TtsError && e.retryable) continue;
      throw e;
    }
  }
}

// ---------------------------------------------------------------------------
// Fallback — the HTTP streaming endpoint (JSONL over a streamed POST body)
// ---------------------------------------------------------------------------

async function readJsonl(body: ReadableStream<Uint8Array>, onEvent: (ev: TtsServerEvent) => void): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const emit = (line: string): void => {
    const event = parseServerEvent(line.trim());
    if (event) onEvent(event);
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) emit(line);
    }
    emit(buffer);
  } finally {
    reader.cancel().catch(() => {});
  }
}

/** One batch over HTTP — same events as the socket, one batch per request. */
async function synthesizeHttp(
  config: TtsConfig,
  text: string,
  opts: { onChunk: (bytes: ArrayBuffer) => void; signal?: AbortSignal }
): Promise<void> {
  const url = `${TTS_HTTP_BASE}/${encodeURIComponent(config.voiceId)}/streaming`;
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Api-Key': config.apiKey },
      body: JSON.stringify({ ...initParams(config), text }),
      signal: opts.signal,
    });
  } catch (e) {
    if (opts.signal?.aborted) return;
    throw new TtsError((e as Error)?.message || 'TTS request failed', 'error.ttsFailed');
  }
  if (!response.ok) {
    // Validation and auth failures carry the same `error` event, as a JSON body.
    const body = await (typeof response.json === 'function' ? response.json() : Promise.resolve(null)).catch(
      () => null
    );
    const event = parseServerEvent(body);
    throw apiError(event?.event === 'error' ? event.error : null, `HTTP ${response.status}`);
  }
  let ended = false;
  try {
    await readJsonl(response.body!, (ev) => {
      if (ev.event === 'audio') {
        if (typeof ev.audio !== 'string' || !ev.audio) return;
        let bytes: ArrayBuffer;
        try {
          bytes = decodeBase64(ev.audio);
        } catch {
          throw new TtsError('Undecodable audio chunk', 'error.ttsSynthFailed');
        }
        opts.onChunk(bytes);
      } else if (ev.event === 'final') {
        if (ev.reason === FINAL_CLOSED || ev.is_final) ended = true;
      } else if (ev.event === 'error') {
        throw apiError(ev.error);
      }
    });
  } catch (e) {
    if (opts.signal?.aborted) return;
    throw e;
  }
  if (!ended) console.warn('[TTS] HTTP stream ended without a final event');
}

// ---------------------------------------------------------------------------
// The one entry point
// ---------------------------------------------------------------------------

/**
 * Synthesize one segment (one batch): its mp3 bytes through `onChunk`, in
 * order, when the batch is complete. Resolves when the whole batch arrived;
 * rejects with a TtsError otherwise (`errorKey` names the failure for the UI).
 * An aborted `signal` stops the delivery and resolves quietly.
 */
export async function synthesizeBatch(
  config: TtsConfig,
  text: string,
  opts: { mode: TtsMode; onChunk: (bytes: ArrayBuffer) => void; signal?: AbortSignal }
): Promise<void> {
  if (opts.signal?.aborted) return; // stopped before anything was sent — not even a socket is opened
  try {
    await runBatch(config, text, opts);
  } catch (e) {
    if (!(e instanceof TtsError) || !e.connectFailure) throw e;
    console.warn('[TTS] WebSocket unavailable, using the HTTP endpoint:', e.message);
    await synthesizeHttp(config, text, opts);
  }
}

function decodeBase64(data: string): ArrayBuffer {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer as ArrayBuffer;
}

/** Test seam: drop every pooled session, wake every waiter and forget the cooldown. */
export function __resetTtsTransportForTesting(): void {
  for (const pool of [pools.play, pools.download]) pool.splice(0).forEach((s) => s.retire());
  for (const mode of ['play', 'download'] as const) slotWaiters[mode].splice(0).forEach((w) => w());
  pooledFor = '';
  wsDownUntil = 0;
  handshakeChain = Promise.resolve();
}
