import { vi, describe, it, expect, beforeEach } from 'vitest';

vi.mock('../../src/shared/tts-cache.js', () => ({
  ttsCacheKey: vi.fn(async (_voice, text) => `k:${text}`),
  getCachedSegmentAudio: vi.fn(async () => null),
  putSegmentAudio: vi.fn(async () => {}),
}));

// A controllable stand-in for the 3.0 transport: every call is recorded and
// settled by the test — what the programmable ports did before synthesis
// moved in-process. Everything else of the real module (TtsError) stays.
const transport = vi.hoisted(() => ({ calls: [] }));
vi.mock('../../src/panel/lib/tts/transport.js', async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    synthesizeBatch: vi.fn((config, text, opts) => new Promise((resolve, reject) => {
      transport.calls.push({ config, text, opts, resolve, reject });
    })),
  };
});

import * as cacheMock from '../../src/shared/tts-cache.js';
import { TTSSynthEngine, getTtsConfig, ttsConfigFromSettings } from '../../src/panel/lib/tts/engine.js';
import { TtsError } from '../../src/panel/lib/tts/transport.js';

vi.hoisted(() => {
  globalThis.chrome = {};
});

const CONFIG = { apiKey: 'k', voiceId: 'v3-voice', modelId: 'doubao-seed-tts-3.0', language: 'zh' };
const bytesOf = (s) => new TextEncoder().encode(s).buffer;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const calls = () => transport.calls;

/** One synthesis attempt of the fake transport: deliver `text` as one chunk and finish. */
function finish(call, text) {
  call.opts.onChunk(bytesOf(text));
  call.resolve();
}

function makeEngine(overrides = {}) {
  const delivered = [];
  const events = { drained: false, error: null, errorKey: undefined };
  const engine = new TTSSynthEngine({
    config: Promise.resolve(CONFIG),
    getBufferedAheadMs: () => 0,
    onSegmentAudio: (bytes) => delivered.push(bytes),
    onDrained: () => { events.drained = true; },
    onError: (m, key) => { events.error = m; events.errorKey = key; },
    ...overrides,
  });
  return { engine, delivered, events };
}

async function deliveredText(delivered) {
  return Promise.all(delivered.map((bytes) => new Blob([bytes]).text()));
}

describe('TTSSynthEngine', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    transport.calls.length = 0;
    cacheMock.getCachedSegmentAudio.mockResolvedValue(null);
  });

  it('pipelines two segments concurrently but delivers strictly in order', async () => {
    const { engine, delivered, events } = makeEngine();
    engine.enqueue('seg one');
    engine.enqueue('seg two');
    engine.endInput();

    await vi.waitFor(() => expect(calls().length).toBe(2)); // concurrent, not serial
    expect(calls().map(c => c.text)).toEqual(['seg one', 'seg two']);

    // Second segment finishes FIRST (out of order) — must not be delivered yet
    finish(calls()[1], 'B');
    await sleep(20);
    expect(delivered.length).toBe(0);
    expect(events.drained).toBe(false);

    // Segment one completes → both deliver, in index order
    calls()[0].opts.onChunk(bytesOf('A1'));
    calls()[0].opts.onChunk(bytesOf('A2'));
    calls()[0].resolve();

    await vi.waitFor(() => expect(events.drained).toBe(true));
    expect(await deliveredText(delivered)).toEqual(['A1A2', 'B']); // one segment = one complete mp3
  });

  it('writes each synthesized segment to the cache exactly once', async () => {
    const { engine, events } = makeEngine();
    engine.enqueue('only');
    engine.endInput();
    await vi.waitFor(() => expect(calls().length).toBe(1));

    finish(calls()[0], 'abc');
    await vi.waitFor(() => expect(events.drained).toBe(true));
    expect(cacheMock.putSegmentAudio).toHaveBeenCalledTimes(1);
    expect(cacheMock.putSegmentAudio).toHaveBeenCalledWith('k:only', expect.any(Blob));
    expect(await new Blob([cacheMock.putSegmentAudio.mock.calls[0][1]]).text()).toBe('abc');
  });

  it('serves a cache hit without synthesizing', async () => {
    cacheMock.getCachedSegmentAudio.mockResolvedValue(new Blob(['cached-audio']));
    const { engine, delivered, events } = makeEngine();
    engine.enqueue('warm');
    engine.endInput();

    await vi.waitFor(() => expect(events.drained).toBe(true));
    expect(calls().length).toBe(0);
    expect((await deliveredText(delivered))[0]).toBe('cached-audio');
  });

  it('names the cache key by the voice of the config it was given', async () => {
    const { engine, events } = makeEngine({ config: Promise.resolve({ ...CONFIG, voiceId: 'other' }) });
    engine.enqueue('text');
    engine.endInput();
    await vi.waitFor(() => expect(calls().length).toBe(1));
    expect(cacheMock.ttsCacheKey).toHaveBeenCalledWith(expect.objectContaining({ voiceId: 'other', modelId: 'doubao-seed-tts-3.0' }), 'text');
    finish(calls()[0], 'x');
    await vi.waitFor(() => expect(events.drained).toBe(true));
  });

  it('passes its mode to the transport (play by default, download for the downloader)', async () => {
    const a = makeEngine();
    a.engine.enqueue('one');
    a.engine.endInput();
    const b = makeEngine({ mode: 'download' });
    b.engine.enqueue('one');
    b.engine.endInput();
    await vi.waitFor(() => expect(calls().length).toBe(2));
    expect(calls().map(c => c.opts.mode)).toEqual(['play', 'download']);
  });

  it('backpressure: no dispatch while playable audio exceeds the lookahead', async () => {
    let ahead = 40_000; // > 30s default lookahead
    const { engine, delivered } = makeEngine({ getBufferedAheadMs: () => ahead });

    engine.enqueue('one');
    engine.enqueue('two');
    engine.endInput();
    await sleep(60);
    expect(calls().length).toBe(0); // throttled before anything went out

    ahead = 0;
    engine.notifyProgress(); // playback advanced — dispatch resumes
    await vi.waitFor(() => expect(calls().length).toBe(2));

    finish(calls()[0], 'a');
    finish(calls()[1], 'b');
    await vi.waitFor(() => expect(delivered.length).toBe(2));
    expect((await deliveredText(delivered)).join('')).toBe('ab');
  });

  it('retries a failed segment once, then succeeds', async () => {
    const { engine, events } = makeEngine();
    engine.enqueue('flaky');
    engine.endInput();
    await vi.waitFor(() => expect(calls().length).toBe(1));

    calls()[0].reject(new TtsError('boom', 'error.ttsError'));
    // (the failure reaches the engine through a microtask)
    await vi.waitFor(() => expect(calls()[0].opts.signal.aborted).toBe(true)); // the dead attempt is cancelled
    expect(events.error).toBeNull(); // retry pending, playback not failed

    await vi.waitFor(() => expect(calls().length).toBe(2), { timeout: 2000 }); // ~300ms backoff
    finish(calls()[1], 'ok');
    await vi.waitFor(() => expect(events.drained).toBe(true));
    expect(events.error).toBeNull();
  });

  it('a failure after partial delivery: the retry keeps nothing of the dead attempt (no doubled audio)', async () => {
    const { engine, delivered, events } = makeEngine();
    engine.enqueue('half');
    engine.endInput();
    await vi.waitFor(() => expect(calls().length).toBe(1));

    // the socket died after the batch's first bytes had arrived
    calls()[0].opts.onChunk(bytesOf('beg'));
    calls()[0].reject(new TtsError('WebSocket closed (1006)', 'error.ttsFailed'));
    await vi.waitFor(() => expect(calls().length).toBe(2), { timeout: 2000 });

    finish(calls()[1], 'whole segment');
    await vi.waitFor(() => expect(events.drained).toBe(true));
    expect(await deliveredText(delivered)).toEqual(['whole segment']);
  });

  it('second failure after retry aborts the engine with onError', async () => {
    const { engine, events } = makeEngine();
    engine.enqueue('doomed');
    engine.endInput();
    await vi.waitFor(() => expect(calls().length).toBe(1));

    calls()[0].reject(new TtsError('first', 'error.ttsError'));
    await vi.waitFor(() => expect(calls().length).toBe(2), { timeout: 2000 });
    calls()[1].reject(new TtsError('second', 'error.ttsError'));
    await vi.waitFor(() => expect(events.error).toBe('second'));
  });

  it('a missing API key names the fix, not a generic failure', async () => {
    // What the user sees is `t(errorKey)`: the key must say "configure the API
    // Key", which a bare "TTS synthesis failed" never did.
    const { engine, events } = makeEngine({ config: Promise.resolve({ ...CONFIG, apiKey: '' }) });
    engine.enqueue('unconfigured');
    engine.endInput();

    await vi.waitFor(() => expect(events.error).toBe('error.noTtsConfig'), { timeout: 2000 }); // retried once first
    expect(events.errorKey).toBe('error.noTtsConfig');
    expect(calls().length).toBe(0); // nothing was ever sent without a key
  });

  it('an upstream refusal keeps both the API message and its error key', async () => {
    const { engine, events } = makeEngine();
    engine.enqueue('doomed');
    engine.endInput();
    await vi.waitFor(() => expect(calls().length).toBe(1));
    calls()[0].reject(new TtsError('speaker not found', 'error.ttsError'));
    await vi.waitFor(() => expect(calls().length).toBe(2), { timeout: 2000 });
    calls()[1].reject(new TtsError('speaker not found', 'error.ttsError'));
    await vi.waitFor(() => expect(events.error).toBe('speaker not found'));
    expect(events.errorKey).toBe('error.ttsError');
  });

  it('abort cancels the synthesis in flight and suppresses every later callback', async () => {
    const { engine, delivered, events } = makeEngine();
    engine.enqueue('one');
    await vi.waitFor(() => expect(calls().length).toBe(1));

    engine.abort();
    expect(calls()[0].opts.signal.aborted).toBe(true);

    calls()[0].opts.onChunk(bytesOf('late'));
    calls()[0].reject(new TtsError('late'));
    await sleep(30); // the rejection is swallowed: the attempt was already cancelled
    expect(delivered.length).toBe(0);
    expect(events.error).toBeNull();
    expect(events.drained).toBe(false);
  });

  it('endInput with nothing enqueued drains immediately', async () => {
    const { engine, events } = makeEngine();
    engine.endInput();
    expect(events.drained).toBe(true);
  });

  it('enqueue after endInput is ignored', async () => {
    const { engine } = makeEngine();
    engine.endInput();
    engine.enqueue('late');
    await sleep(30);
    expect(calls().length).toBe(0);
  });

  it('ignores empty/whitespace segments', async () => {
    const { engine, events } = makeEngine();
    engine.enqueue('   ');
    engine.enqueue('');
    engine.endInput();
    await sleep(30);
    expect(calls().length).toBe(0);
    expect(events.drained).toBe(true);
  });
});

describe('ttsConfigFromSettings / getTtsConfig', () => {
  it('fills the 3.0 defaults for whatever is unset', () => {
    expect(ttsConfigFromSettings({})).toEqual({
      apiKey: '', voiceId: 'ICL_uranus_female_zh_wumeikeren_tob_v3', modelId: 'doubao-seed-tts-3.0', language: 'zh',
    });
    expect(ttsConfigFromSettings({ speechApiKey: 'k', ttsVoice: 'my_voice', language: 'en' })).toEqual({
      apiKey: 'k', voiceId: 'my_voice', modelId: 'doubao-seed-tts-3.0', language: 'en',
    });
    expect(ttsConfigFromSettings({ language: 'fr' }).language).toBe('zh'); // only en is told apart from zh
  });

  it('getTtsConfig falls back to defaults when settings are unavailable', async () => {
    const config = await getTtsConfig();
    expect(config).toEqual({
      apiKey: '', voiceId: 'ICL_uranus_female_zh_wumeikeren_tob_v3', modelId: 'doubao-seed-tts-3.0', language: 'zh',
    });
  });

  it('getTtsConfig reads the key (a secret), the voice and the UI language', async () => {
    globalThis.chrome.storage = {
      local: { get: () => Promise.resolve({ speechApiKey: 'secret' }) },
      sync: { get: () => Promise.resolve({ ttsVoice: 'my_voice', language: 'en' }) },
    };
    expect(await getTtsConfig()).toEqual({ apiKey: 'secret', voiceId: 'my_voice', modelId: 'doubao-seed-tts-3.0', language: 'en' });
    delete globalThis.chrome.storage;
  });
});
