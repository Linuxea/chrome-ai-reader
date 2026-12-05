import { safePostMessage } from './sw-utils';
import { readSettings } from '../platform/settings';
import { createSSEParser, type SSEEvent } from '../shared/sse';
import type { PodcastPreviewResponse } from '../shared/protocol';

/**
 * 豆包语音播客, over HTTP SSE — the one podcast transport.
 *
 * The API also has a WebSocket, and that is what this feature used: first
 * through a local Node proxy (a browser cannot put headers on a WebSocket
 * handshake), then "direct mode" (F13) with a declarativeNetRequest rule
 * adding them — which could not work on current Chrome, because modifyHeaders
 * rules are not applied to a SERVICE WORKER's WebSocket (see
 * panel/lib/tts/transport.ts). The SSE endpoint needs neither: `fetch` sets
 * its own headers, so the worker calls the API itself and relays the same port
 * messages the proxy used to send. No proxy to start, no direct-mode switch.
 *
 * One thing to know about this endpoint: it answers HTTP 200 even when the
 * request is refused. A bad key (or a bad resource id) arrives as an in-stream
 * event — `153`, code 45000010, "Invalid X-Api-Key" (captured live 2026-12-04)
 * — so the status line proves nothing; the events decide.
 *
 * The voices are the script's: each line of `nlp_texts` names its own in
 * `speaker` (the panel maps A / B to the configured pair —
 * shared/podcast-voices.ts, which also says which ids are accepted and how
 * that was measured). One that is not comes back as `153` / 55000000
 * "resource ID is mismatched with speaker related resource", mapped to
 * `podcast.voiceUnavailable`.
 *
 * Besides the panel's port stream there is a second caller: the options
 * page's "listen to this pair" (`previewPodcast`) — the same request,
 * answered once with the whole mp3.
 */

export const PODCAST_SSE_URL = 'https://openspeech.bytedance.com/api/v3/podcast/sse';
/**
 * The one value the vendor's doc gives for `x-api-resource-id` on this
 * endpoint ("固定值"). Not a setting: it used to be one, and a field for a
 * constant only invited mistakes (a wrong value is refused exactly like a
 * wrong key). Should the vendor ever ship another id, it changes here.
 */
export const PODCAST_RESOURCE_ID = 'volc.service_type.10050';
/** No bytes from the API for this long → give up (the panel would sit on "synthesizing" forever). */
export const PODCAST_IDLE_TIMEOUT_MS = 120_000;
/**
 * What the endpoint answers to an invalid key — and, verbatim, to an invalid
 * resource id (measured while that was still configurable; it cannot be wrong
 * any more, so this code now means the key).
 */
const PODCAST_UNAUTHORIZED = 45000010;
/**
 * Documented as "服务端通用错误" (a generic server error) — and measured
 * 2026-12-05 to be what a voice the podcast cannot use comes back as: the
 * 3.0 ids tried, and any unknown id, all with the message below. That message
 * is what tells that case from a real server error.
 */
const PODCAST_SERVER_ERROR = 55000000;
const PODCAST_VOICE_MISMATCH = /mismatched with speaker/i;

interface NlpText {
  speaker: string;
  text: string;
}
interface AudioConfig {
  format: string;
  sample_rate: number;
  speech_rate: number;
}

/** Upstream event codes — the same ones the WebSocket protocol uses. */
const PodcastEvent = {
  SessionStarted: 150,
  SessionCanceled: 151,
  SessionFinished: 152,
  SessionFailed: 153,
  Usage: 154,
  RoundStart: 360,
  RoundResponse: 361, // one chunk of audio
  RoundEnd: 362,
  PodcastEnd: 363,
} as const;

/** What the panel's podcast controller consumes (podcast-audio port). */
export type PodcastPortMessage =
  | { type: 'audio_chunk'; data: string }
  | { type: 'round_start'; idx: number; speaker: string }
  | { type: 'round_end'; audioDuration: number; startTime: number; endTime: number }
  | { type: 'done' }
  | { type: 'error'; error?: string; errorKey?: string };

/** One upstream `data:` JSON object. */
interface SseMessage {
  code?: number;
  message?: string;
  reqid?: string;
  /** Base64 mp3 — on `361` only. */
  data?: string;
  payload?: Record<string, unknown>;
}

/**
 * Generate a podcast: the worker calls the API and relays its event stream to
 * the panel until the session ends. The panel closing (user cancelled,
 * navigated) aborts the request.
 */
export async function callPodcast(
  nlpTexts: NlpText[],
  audioConfig: AudioConfig,
  port: chrome.runtime.Port
): Promise<void> {
  const { speechApiKey } = await readSettings(['speechApiKey']);
  if (!speechApiKey) {
    safePostMessage(port, { type: 'error', errorKey: 'podcast.noTtsConfig' });
    return;
  }

  const abort = new AbortController();
  port.onDisconnect.addListener(() => abort.abort());

  try {
    const response = await postPodcast(nlpTexts, audioConfig, speechApiKey, abort.signal);
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`Podcast API HTTP ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`);
    }
    await relay(response.body!, (msg) => safePostMessage(port, msg));
  } catch (e) {
    if (abort.signal.aborted) return; // the panel went away
    console.error('[Podcast] callPodcast error:', (e as Error).message);
    safePostMessage(port, { type: 'error', error: (e as Error).message || 'Podcast request failed' });
  }
}

/**
 * The one request both callers send — a podcast and the options page's
 * preview: `action: 3`, the script as it is (the model call that wrote it is
 * over; the API must not re-summarize). `speaker_info.speakers` is NOT sent:
 * the endpoint takes the voices with or without it (measured 2026-12-05), and
 * this is the shape the panel has always sent.
 */
async function postPodcast(
  nlpTexts: NlpText[],
  audioConfig: AudioConfig | undefined,
  speechApiKey: string,
  signal?: AbortSignal
): Promise<Response> {
  return fetch(PODCAST_SSE_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      'x-api-key': speechApiKey,
      'x-api-resource-id': PODCAST_RESOURCE_ID,
    },
    body: JSON.stringify({
      action: 3,
      nlp_texts: nlpTexts,
      use_head_music: false,
      use_tail_music: false,
      speaker_info: { random_order: true },
      audio_config: {
        format: audioConfig?.format || 'mp3',
        sample_rate: audioConfig?.sample_rate || 24000,
        speech_rate: audioConfig?.speech_rate || 0,
      },
    }),
    signal,
  });
}

/** The preview is heard, not archived: the panel's own audio settings. */
const PREVIEW_AUDIO_CONFIG: AudioConfig = { format: 'mp3', sample_rate: 24000, speech_rate: 0 };
/** The API's per-request limits, applied here too so a page cannot send past them. */
const PREVIEW_MAX_ROUNDS = 10;
const PREVIEW_MAX_CHARS = 300;

/** Whatever arrived, as lines the API accepts — anything else is dropped. */
function toNlpTexts(input: unknown): NlpText[] {
  if (!Array.isArray(input)) return [];
  return input
    .filter((line): line is { speaker: unknown; text: unknown } => typeof line === 'object' && line !== null)
    .map((line) => ({ speaker: String(line.speaker ?? '').trim(), text: String(line.text ?? '') }))
    .filter((line) => line.speaker && line.text)
    .slice(0, PREVIEW_MAX_ROUNDS)
    .map((line) => ({ speaker: line.speaker, text: line.text.slice(0, PREVIEW_MAX_CHARS) }));
}

/**
 * The options page's "listen to this pair": the podcast request, collected
 * into ONE mp3 and answered once. Never throws — a failure is the answer,
 * with the same localized keys the port's errors carry.
 */
export async function previewPodcast(nlpTexts: unknown): Promise<PodcastPreviewResponse> {
  const lines = toNlpTexts(nlpTexts);
  if (lines.length === 0) return { success: false, error: 'Podcast preview: nothing to synthesize' };
  const { speechApiKey } = await readSettings(['speechApiKey']);
  if (!speechApiKey) return { success: false, errorKey: 'podcast.noTtsConfig' };

  const chunks: Uint8Array[] = [];
  let failure: PodcastPreviewResponse | null = null;
  try {
    const response = await postPodcast(lines, PREVIEW_AUDIO_CONFIG, speechApiKey);
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`Podcast API HTTP ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`);
    }
    await relay(response.body!, (msg) => {
      if (msg.type === 'audio_chunk' && msg.data) chunks.push(base64ToBytes(msg.data));
      else if (msg.type === 'error') failure = { success: false, error: msg.error, errorKey: msg.errorKey };
    });
  } catch (e) {
    return { success: false, error: (e as Error).message || 'Podcast request failed' };
  }
  if (failure) return failure;
  if (chunks.length === 0) return { success: false, error: 'Podcast preview: no audio came back' };
  return { success: true, audio: bytesToBase64(concat(chunks)) };
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/** In 32 KiB steps: `fromCharCode` takes its arguments one per byte. */
function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const STEP = 0x8000;
  for (let i = 0; i < bytes.length; i += STEP) bin += String.fromCharCode(...bytes.subarray(i, i + STEP));
  return btoa(bin);
}

/**
 * Translate the API's event stream into port messages, until the session
 * ends. Throws when the stream ends without a terminal event (the connection
 * dropped, or the API went silent) — the panel would never learn otherwise.
 */
async function relay(body: ReadableStream<Uint8Array>, post: (msg: PodcastPortMessage) => void): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const parser = createSSEParser();
  /** Set by a terminal event (152 / 153 / 151): the session is over, for better or worse. */
  let finished = false;
  let silent = false;

  const handle = (ev: SSEEvent): void => {
    let msg: SseMessage = {};
    try {
      msg = JSON.parse(ev.data) as SseMessage;
    } catch {
      /* not JSON: nothing to relay */
    }
    const payload = msg.payload ?? {};
    switch (Number(ev.event)) {
      case PodcastEvent.RoundResponse:
        if (typeof msg.data === 'string' && msg.data) post({ type: 'audio_chunk', data: msg.data });
        return;
      case PodcastEvent.RoundStart:
        post({ type: 'round_start', idx: Number(payload.round_id ?? 0), speaker: String(payload.speaker ?? '') });
        return;
      case PodcastEvent.RoundEnd:
        if (typeof payload.audio_duration === 'number') {
          post({
            type: 'round_end',
            audioDuration: payload.audio_duration,
            startTime: Number(payload.start_time ?? 0),
            endTime: Number(payload.end_time ?? 0),
          });
        }
        return;
      case PodcastEvent.SessionFinished:
        finished = true;
        if (msg.code === undefined || msg.code === 0 || msg.code === 20000000) post({ type: 'done' });
        else post({ type: 'error', error: describe(msg) });
        return;
      case PodcastEvent.SessionFailed:
      case PodcastEvent.SessionCanceled:
        finished = true; // no `done` will follow
        post({ type: 'error', error: describe(msg), errorKey: errorKeyForPodcast(msg) });
        return;
      default:
        // 150 session started, 154 usage, 363 podcast end: nothing the panel shows.
        return;
    }
  };

  const stopReading = (): void => {
    void reader.cancel().catch(() => {});
  };
  let idle: ReturnType<typeof setTimeout> | null = null;
  const armWatchdog = (): void => {
    if (idle) clearTimeout(idle);
    idle = setTimeout(() => {
      silent = true;
      stopReading();
    }, PODCAST_IDLE_TIMEOUT_MS);
  };

  try {
    armWatchdog();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      armWatchdog();
      for (const ev of parser.push(decoder.decode(value, { stream: true }))) handle(ev);
      if (finished) {
        stopReading();
        break;
      }
    }
    if (!finished) for (const ev of parser.flush()) handle(ev);
  } finally {
    if (idle) clearTimeout(idle);
  }
  if (silent) throw new Error(`Podcast API went silent for ${PODCAST_IDLE_TIMEOUT_MS / 1000}s`);
  if (!finished) throw new Error('Podcast stream ended before it finished');
}

/** The API's own words for the panel's status line: `code: message (reqid …)`. */
function describe(msg: SseMessage): string {
  const text = [msg.code !== undefined ? String(msg.code) : '', msg.message || ''].filter(Boolean).join(': ');
  const reqid = typeof msg.reqid === 'string' && msg.reqid ? ` (reqid ${msg.reqid})` : '';
  return (text || 'Podcast synthesis failed') + reqid;
}

/**
 * A failure the user can act on gets a localized key; anything else shows
 * the API's message.
 */
function errorKeyForPodcast(msg: SseMessage): string | undefined {
  if (msg.code === PODCAST_UNAUTHORIZED) return 'podcast.authFailed';
  if (msg.code === PODCAST_SERVER_ERROR && PODCAST_VOICE_MISMATCH.test(msg.message ?? '')) {
    return 'podcast.voiceUnavailable';
  }
  return undefined;
}
