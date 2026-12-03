/**
 * Tests for panel/lib/tts/transport.ts — 豆包语音合成大模型 3.0.
 *
 * Covers the bidirectional WebSocket path (the transient X-Api-Key handshake
 * rule, init → text + flush batches, serialized playback vs parallel
 * downloads, socket reuse, an abort mid-batch, error mapping, the
 * fresh-session retry, idle close) and the HTTP fallback (a refused handshake,
 * the cooldown, no declarativeNetRequest, HTTP error events).
 *
 * The socket is a scripted fake speaking the API's JSON text frames; nothing
 * touches the network. Pattern follows the podcast-direct tests.
 */
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

// --- chrome mock: only declarativeNetRequest is touched (the config is passed in) ---
const updateSessionRules = vi.fn(() => Promise.resolve());
vi.stubGlobal('chrome', { declarativeNetRequest: { updateSessionRules } });

import {
  synthesizeBatch, TtsError, TTS_WS_RULE_ID, SESSION_IDLE_CLOSE_MS, WS_COOLDOWN_MS,
  errorKeyForCode, __resetTtsTransportForTesting,
} from '../../src/panel/lib/tts/transport.js';

// --- A scripted socket: JSON text frames in and out, like the real API ---
type Script = (msg: Record<string, unknown>, ws: FakeWS) => void;

class FakeWS extends EventTarget {
  static instances: FakeWS[] = [];
  static failOpen = false;
  static script: Script = () => {};
  binaryType = 'blob';
  readyState = 0;
  sent: Record<string, unknown>[] = [];
  closed = false;
  /** How many rule updates had happened when `init` went out (2 = installed + removed). */
  ruleCallsAtInit = -1;

  constructor(public url: string) {
    super();
    FakeWS.instances.push(this);
    queueMicrotask(() => {
      if (FakeWS.failOpen) {
        this.readyState = 3;
        this.dispatchEvent(new Event('error'));
        this.drop(1006);
        return;
      }
      this.readyState = 1;
      this.dispatchEvent(new Event('open'));
    });
  }

  send(data: string) {
    if (this.readyState !== 1) throw new Error('InvalidStateError: the socket is not open');
    const msg = JSON.parse(data) as Record<string, unknown>;
    if (msg.event === 'init') this.ruleCallsAtInit = updateSessionRules.mock.calls.length;
    this.sent.push(msg);
    queueMicrotask(() => FakeWS.script(msg, this));
  }

  /** Server → client event. */
  receive(event: Record<string, unknown>): void {
    this.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(event) }));
  }

  texts(): string[] {
    return this.sent.filter(m => m.event === 'text').map(m => String(m.content));
  }

  /** The server, or the network, dropped the socket. */
  drop(code = 1006): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.dispatchEvent(Object.assign(new Event('close'), { code, reason: '' }));
  }

  close(): void { this.drop(1000); }

  /** A half-open socket: dead on the far side, but no close event has arrived. */
  goSilent(): void { this.readyState = 3; }
}

const FLUSHED = 'TTS_STREAM_FINAL_REASON_FLUSHED';
const CLOSED = 'TTS_STREAM_FINAL_REASON_CLOSED';

/** The last text sent before a flush, as the server would read it. */
const lastText = (ws: FakeWS): string => ws.texts().at(-1)!;

/** A well-behaved server: ready on init, echoes each batch as two audio chunks + final(FLUSHED). */
const echoServer: Script = (msg, ws) => {
  if (msg.event === 'init') ws.receive({ event: 'ready', session_id: 'sess-1' });
  if (msg.event === 'close') ws.receive({ event: 'final', is_final: true, reason: CLOSED });
  if (msg.event !== 'flush') return;
  const text = lastText(ws);
  ws.receive({ event: 'audio', audio: btoa(text[0]) });
  ws.receive({ event: 'audio', audio: btoa(text.slice(1)) });
  ws.receive({ event: 'final', is_final: true, reason: FLUSHED });
};

/** Only the session setup is answered — batches are driven by the test. */
const holdServer: Script = msg => {
  if (msg.event === 'init') FakeWS.instances.at(-1)!.receive({ event: 'ready' });
};

vi.stubGlobal('WebSocket', FakeWS);

// --- Test helpers ---
const CONFIG = { apiKey: 'test-api-key', voiceId: 'zh_female_test', modelId: 'doubao-seed-tts-3.0', language: 'zh' };
const WS_URL = 'wss://voice.cn-beijing.volces.com/api/v3/text-to-speech/zh_female_test/streaming-input';
const HTTP_URL = 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech/zh_female_test/streaming';
const bytesOf = (s: string): ArrayBuffer => new TextEncoder().encode(s).buffer;
const textOf = async (buffers: ArrayBuffer[]): Promise<string> =>
  (await Promise.all(buffers.map(b => new Blob([b]).text()))).join('');

/** Run one batch, collecting the bytes it delivers. */
function run(text: string, { mode = 'play', signal }: { mode?: 'play' | 'download'; signal?: AbortSignal } = {}) {
  const chunks: ArrayBuffer[] = [];
  const promise = synthesizeBatch(CONFIG, text, { mode, onChunk: b => chunks.push(b), signal });
  return { promise, chunks, text: () => textOf(chunks) };
}

/** A JSONL response body, split into tiny chunks so line reassembly is exercised. */
function jsonlBody(lines: string[]): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(`${lines.join('\n')}\n`);
  return new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
      controller.close();
    },
  });
}

const httpOk = (text: string) => ({
  ok: true,
  body: jsonlBody([
    JSON.stringify({ event: 'ready', session_id: 's' }),
    JSON.stringify({ event: 'audio', audio: btoa(text[0]) }),
    JSON.stringify({ event: 'audio', audio: btoa(text.slice(1)) }),
    JSON.stringify({ event: 'final', is_final: true, reason: CLOSED }),
  ]),
});

beforeEach(() => {
  vi.clearAllMocks();
  (globalThis.chrome as unknown as Record<string, unknown>).declarativeNetRequest = { updateSessionRules };
  FakeWS.instances = [];
  FakeWS.failOpen = false;
  FakeWS.script = echoServer;
  __resetTtsTransportForTesting();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  __resetTtsTransportForTesting();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('synthesizeBatch — the 3.0 WebSocket', () => {
  it('authenticates the handshake with a transient X-Api-Key rule, gone before the first event is sent', async () => {
    await run('hello').promise;

    const first = updateSessionRules.mock.calls[0][0] as { removeRuleIds: number[]; addRules: Array<Record<string, unknown>> };
    expect(first.removeRuleIds).toEqual([TTS_WS_RULE_ID]);
    expect(first.addRules[0]).toMatchObject({
      id: TTS_WS_RULE_ID,
      action: { type: 'modifyHeaders', requestHeaders: [{ header: 'X-Api-Key', operation: 'set', value: 'test-api-key' }] },
      // that endpoint only, WebSocket upgrades only
      condition: { urlFilter: '|wss://voice.cn-beijing.volces.com/api/v3/text-to-speech/', resourceTypes: ['websocket'] },
    });
    // installed → socket opened → removed: all before `init` went out
    expect(FakeWS.instances[0].ruleCallsAtInit).toBe(2);
    expect(updateSessionRules).toHaveBeenLastCalledWith({ removeRuleIds: [TTS_WS_RULE_ID] });
    expect(updateSessionRules).toHaveBeenCalledTimes(2);
  });

  it('puts the voice in the URL and sends init, then text + flush', async () => {
    await run('hello').promise;

    const ws = FakeWS.instances[0];
    expect(ws.url).toBe(WS_URL);
    expect(ws.sent).toEqual([
      {
        event: 'init',
        model_id: 'doubao-seed-tts-3.0',
        language_code: 'zh',
        output_format: { format: 'mp3', sample_rate: 24000, bit_rate: 64000 },
        text_normalization: true,
        enable_markdown_filter: false,
      },
      { event: 'text', content: 'hello' },
      { event: 'flush' },
    ]);
  });

  it('escapes the voice id in the URL', async () => {
    await synthesizeBatch({ ...CONFIG, voiceId: 'voice/with space' }, 'hello', { mode: 'play', onChunk: () => {} });
    expect(FakeWS.instances[0].url).toBe(
      'wss://voice.cn-beijing.volces.com/api/v3/text-to-speech/voice%2Fwith%20space/streaming-input',
    );
  });

  it('delivers the audio as bytes, in order', async () => {
    const { promise, text } = run('hello');
    await promise;
    expect(await text()).toBe('hello');
  });

  it('does not open anything for a call that is already aborted', async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    await run('hello', { signal: ctrl.signal }).promise;
    expect(FakeWS.instances).toHaveLength(0);
    expect(updateSessionRules).not.toHaveBeenCalled();
  });

  it('reuses one socket for consecutive playback batches', async () => {
    await run('one').promise;
    await run('two').promise;
    await run('three').promise;

    expect(FakeWS.instances).toHaveLength(1);
    expect(FakeWS.instances[0].texts()).toEqual(['one', 'two', 'three']);
    expect(FakeWS.instances[0].sent.filter(m => m.event === 'init')).toHaveLength(1);
  });

  it('serializes concurrent playback batches on one socket', async () => {
    FakeWS.script = holdServer;
    const a = run('one');
    const b = run('two');

    await vi.waitFor(() => expect(FakeWS.instances[0].texts()).toEqual(['one']));
    const ws = FakeWS.instances[0];
    ws.receive({ event: 'audio', audio: btoa('A') });
    ws.receive({ event: 'final', is_final: true, reason: FLUSHED });

    // the first final(FLUSHED) releases the second batch on the same socket
    await vi.waitFor(() => expect(ws.texts()).toEqual(['one', 'two']));
    ws.receive({ event: 'audio', audio: btoa('B') });
    ws.receive({ event: 'final', is_final: true, reason: FLUSHED });

    await Promise.all([a.promise, b.promise]);
    expect(FakeWS.instances).toHaveLength(1);
    expect([await a.text(), await b.text()]).toEqual(['A', 'B']);
  });

  it('runs two download batches in parallel on two sockets', async () => {
    await Promise.all([run('one', { mode: 'download' }).promise, run('two', { mode: 'download' }).promise]);

    expect(FakeWS.instances).toHaveLength(2);
    expect(FakeWS.instances.map(ws => ws.texts())).toEqual([['one'], ['two']]);
  });

  it('stops delivering when aborted mid-batch, and keeps the session usable', async () => {
    FakeWS.script = holdServer;
    const ctrl = new AbortController();
    const first = run('first', { signal: ctrl.signal });
    await vi.waitFor(() => expect(FakeWS.instances[0].texts()).toEqual(['first']));

    const ws = FakeWS.instances[0];
    ws.receive({ event: 'audio', audio: btoa('a') });
    await vi.waitFor(() => expect(first.chunks).toHaveLength(1));
    ctrl.abort();

    // the abandoned batch is drained to its final; nothing more is delivered
    ws.receive({ event: 'audio', audio: btoa('b') });
    ws.receive({ event: 'final', is_final: true, reason: FLUSHED });
    await first.promise; // resolves quietly
    expect(await first.text()).toBe('a');

    // …and the session is still in sync: the next segment goes over the same socket
    FakeWS.script = echoServer;
    const second = run('second');
    await second.promise;
    expect(FakeWS.instances).toHaveLength(1);
    expect(ws.texts()).toEqual(['first', 'second']);
    expect(await second.text()).toBe('second');
  });

  it('maps an API error event to its error key and drops the session', async () => {
    FakeWS.script = msg => {
      if (msg.event === 'init') FakeWS.instances[0].receive({ event: 'ready' });
      if (msg.event === 'flush') {
        FakeWS.instances[0].receive({
          event: 'error',
          error: { type: 'authentication_error', code: 'invalid_api_key', message: 'Invalid API key', request_id: 'req-1' },
        });
      }
    };
    const { promise } = run('hello');
    await expect(promise).rejects.toMatchObject({
      message: 'invalid_api_key: Invalid API key (request_id req-1)',
      errorKey: 'error.ttsAuth',
    });

    // a fresh socket for the next request
    FakeWS.script = echoServer;
    await run('again').promise;
    expect(FakeWS.instances).toHaveLength(2);
  });

  it('a socket dropped mid-batch is an error, with no second attempt and no duplicate audio', async () => {
    const sockets: FakeWS[] = [];
    FakeWS.script = (msg, ws) => {
      if (msg.event === 'init') ws.receive({ event: 'ready' });
      if (msg.event === 'flush') {
        sockets.push(ws);
        ws.receive({ event: 'audio', audio: btoa('x') });
        ws.drop(1006);
      }
    };
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockClear();
    const { promise, text } = run('hello');
    await expect(promise).rejects.toMatchObject({ message: 'WebSocket closed (1006)', errorKey: 'error.ttsFailed' });
    // the half-delivered batch is NOT retried on a fresh socket (that would
    // deliver its beginning twice); the engine re-synthesizes the segment
    expect(sockets).toHaveLength(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    // the bytes that did arrive before the drop were delivered
    expect(await text()).toBe('x');
  });

  it('fails a batch whose audio cannot be decoded', async () => {
    FakeWS.script = (msg, ws) => {
      if (msg.event === 'init') ws.receive({ event: 'ready' });
      if (msg.event === 'flush') ws.receive({ event: 'audio', audio: '%%% not base64 %%%' });
    };
    await expect(run('hello').promise).rejects.toMatchObject({ message: 'Undecodable audio chunk', errorKey: 'error.ttsSynthFailed' });
  });

  it('retries once on a fresh session when a pooled socket died silently before any audio arrived', async () => {
    await run('warm').promise;
    expect(FakeWS.instances).toHaveLength(1);

    // the idle socket is dead on the far side, but no close event ever came
    FakeWS.instances[0].goSilent();
    const next = run('next');
    await next.promise;

    expect(FakeWS.instances).toHaveLength(2);
    expect(FakeWS.instances[1].texts()).toEqual(['next']);
    expect(await next.text()).toBe('next');
  });

  it('closes an idle session after the grace period, and opens a new one later', async () => {
    vi.useFakeTimers();
    await run('hello').promise;
    const ws = FakeWS.instances[0];
    expect(ws.sent.some(m => m.event === 'close')).toBe(false);

    vi.advanceTimersByTime(SESSION_IDLE_CLOSE_MS);
    expect(ws.sent.at(-1)).toEqual({ event: 'close' });
    ws.receive({ event: 'final', is_final: true, reason: CLOSED });
    expect(ws.closed).toBe(true);

    await run('again').promise;
    expect(FakeWS.instances).toHaveLength(2);
  });

  it('retires pooled sessions when the config changes', async () => {
    await run('one').promise;
    await synthesizeBatch({ ...CONFIG, voiceId: 'another_voice' }, 'two', { mode: 'play', onChunk: () => {} });

    expect(FakeWS.instances).toHaveLength(2);
    expect(FakeWS.instances[0].sent.at(-1)).toEqual({ event: 'close' });
    expect(FakeWS.instances[1].url).toContain('/another_voice/');
  });
});

describe('synthesizeBatch — the HTTP fallback', () => {
  it('runs the batch over HTTP when the handshake is refused', async () => {
    FakeWS.failOpen = true;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(httpOk('hello') as unknown as Response);
    const { promise, text } = run('hello');
    await promise;

    expect(fetchSpy).toHaveBeenCalledWith(HTTP_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'test-api-key' },
      body: JSON.stringify({
        model_id: 'doubao-seed-tts-3.0',
        language_code: 'zh',
        output_format: { format: 'mp3', sample_rate: 24000, bit_rate: 64000 },
        text_normalization: true,
        enable_markdown_filter: false,
        text: 'hello',
      }),
    });
    expect(await text()).toBe('hello');
    // the refused handshake still cleaned up its rule
    expect(updateSessionRules).toHaveBeenLastCalledWith({ removeRuleIds: [TTS_WS_RULE_ID] });
  });

  it('names an HTTP auth failure from its error event', async () => {
    FakeWS.failOpen = true;
    // A real 401 body, captured from the live endpoint on 2026-12-04 (the ids are truncated).
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: false,
      status: 401,
      json: () => Promise.resolve({
        event: 'error',
        error: { type: 'authentication_error', code: 'unauthorized', message: 'Invalid X-Api-Key', param: '', request_id: 'ad6256a2', log_id: '2026…' },
      }),
    } as unknown as Response);
    await expect(run('hello').promise).rejects.toMatchObject({
      message: 'unauthorized: Invalid X-Api-Key [HTTP 401] (request_id ad6256a2)',
      errorKey: 'error.ttsAuth',
    });
  });

  it('surfaces an error event streamed over HTTP', async () => {
    FakeWS.failOpen = true;
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      body: jsonlBody([JSON.stringify({ event: 'error', error: { code: 'voice_not_found', message: 'no such voice' } })]),
    } as unknown as Response);
    await expect(run('hello').promise).rejects.toMatchObject({ message: 'voice_not_found: no such voice', errorKey: 'error.ttsVoice' });
  });

  it('goes straight to HTTP while the socket path is in cooldown, then tries the socket again', async () => {
    FakeWS.failOpen = true;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.resolve(httpOk('hello') as unknown as Response));

    await run('one').promise;
    await run('two').promise;
    expect(FakeWS.instances).toHaveLength(1); // the second request did not try the socket again
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    FakeWS.failOpen = false;
    // …until the cooldown is over, when the socket is tried again.
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + WS_COOLDOWN_MS + 1);
    const third = run('three');
    await third.promise;
    expect(FakeWS.instances).toHaveLength(2); // the socket is back
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(await third.text()).toBe('three');
  });

  it('uses HTTP directly when declarativeNetRequest is unavailable', async () => {
    (globalThis.chrome as unknown as Record<string, unknown>).declarativeNetRequest = undefined;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(httpOk('hello') as unknown as Response);
    const { promise, text } = run('hello');
    await promise;

    expect(FakeWS.instances).toHaveLength(0);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(await text()).toBe('hello');
  });

  it('reports a network failure of the fallback itself', async () => {
    FakeWS.failOpen = true;
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(run('hello').promise).rejects.toMatchObject({ message: 'Failed to fetch', errorKey: 'error.ttsFailed' });
  });

  it('an abort during the HTTP fallback resolves quietly', async () => {
    FakeWS.failOpen = true;
    const ctrl = new AbortController();
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => { ctrl.abort(); return Promise.reject(new DOMException('Aborted', 'AbortError')); });
    await run('hello', { signal: ctrl.signal }).promise; // no rejection
  });
});

describe('errorKeyForCode', () => {
  it('names the failure class of every documented code', () => {
    expect(errorKeyForCode('invalid_api_key')).toBe('error.ttsAuth');
    expect(errorKeyForCode('missing_api_key')).toBe('error.ttsAuth');
    expect(errorKeyForCode('unauthorized')).toBe('error.ttsAuth');
    expect(errorKeyForCode('insufficient_credits')).toBe('error.ttsCredits');
    expect(errorKeyForCode('voice_not_found')).toBe('error.ttsVoice');
    expect(errorKeyForCode('voice_access_denied')).toBe('error.ttsVoice');
    expect(errorKeyForCode('invalid_voice_id')).toBe('error.ttsVoice');
    expect(errorKeyForCode('model_access_denied')).toBe('error.ttsPermission');
    expect(errorKeyForCode('insufficient_permissions')).toBe('error.ttsPermission');
    expect(errorKeyForCode('concurrent_limit_exceeded')).toBe('error.ttsBusy');
    expect(errorKeyForCode('rate_limit_exceeded')).toBe('error.ttsBusy');
    expect(errorKeyForCode('text_too_long')).toBe('error.ttsError');
    expect(errorKeyForCode(undefined)).toBe('error.ttsError');
  });
});
