/**
 * Tests for background/sw-podcast.ts — the 豆包语音播客 HTTP SSE transport.
 *
 * The worker calls the API itself (one speech API Key, `x-api-key`) and
 * relays the event stream to the panel as the same port messages the retired
 * local proxy used to send. Covers the request shape, the event translation,
 * the in-stream failure this endpoint answers with HTTP 200, the guards for a
 * truncated or silent stream, and the abort when the panel disconnects.
 *
 * Pattern follows sw-openai.test.js: mock chrome.storage (promise-style),
 * mock sw-utils.safePostMessage, mock fetch with a ReadableStream SSE body.
 */
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

// --- chrome.storage: the speech key is a secret (local), the rest is sync ---
const store: Record<string, Record<string, unknown>> = { sync: {}, local: {} };
vi.stubGlobal('chrome', {
  storage: {
    local: { get: (keys: string[]) => Promise.resolve(pick(store.local, keys)) },
    sync: { get: (keys: string[]) => Promise.resolve(pick(store.sync, keys)) },
  },
});

function pick(area: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) if (area[k] !== undefined) out[k] = area[k];
  return out;
}

vi.mock('../../src/background/sw-utils.js', () => ({
  safePostMessage: vi.fn(),
}));

import {
  callPodcast,
  previewPodcast,
  PODCAST_SSE_URL,
  PODCAST_IDLE_TIMEOUT_MS,
} from '../../src/background/sw-podcast.js';
import { safePostMessage } from '../../src/background/sw-utils.js';

// --- Test helpers ---
function createMockPort() {
  const disconnectListeners = new Set<() => void>();
  return {
    postMessage: vi.fn(),
    onDisconnect: {
      addListener: vi.fn((fn: () => void) => disconnectListeners.add(fn)),
      removeListener: vi.fn(),
    },
    _simulateDisconnect() {
      disconnectListeners.forEach(fn => fn());
    },
  };
}

type MockPort = ReturnType<typeof createMockPort>;
const posted = (port: MockPort): Array<Record<string, unknown>> =>
  safePostMessage.mock.calls.filter(c => c[0] === port).map(c => c[1] as Record<string, unknown>);

type SseEntry = { event: string; data: Record<string, unknown> | string };
const enc = new TextEncoder();

/** An SSE response body, split into small chunks so event reassembly is exercised. */
function createSSEBody(events: SseEntry[], chunkSize = 100): ReadableStream<Uint8Array> {
  const text = events.map(e => `event: ${e.event}\ndata: ${typeof e.data === 'string' ? e.data : JSON.stringify(e.data)}\n\n`).join('');
  const bytes = enc.encode(text);
  return new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += chunkSize) controller.enqueue(bytes.slice(i, i + chunkSize));
      controller.close();
    },
  });
}

/** A body that sends `events` and then stays open until `signal` aborts. */
function createHangingBody(events: SseEntry[], signal: AbortSignal): ReadableStream<Uint8Array> {
  const bytes = enc.encode(events.map(e => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join(''));
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      signal.addEventListener('abort', () => controller.error(new DOMException('Aborted', 'AbortError')), { once: true });
    },
  });
}

const A = 'zh_male_dayixiansheng_v2_saturn_bigtts';
const B = 'zh_female_mizaitongxue_v2_saturn_bigtts';
const sampleNlpTexts = [{ speaker: A, text: '你好，欢迎来到测试播客。' }, { speaker: B, text: '今天我们测试新的流式接口。' }];
const sampleAudioConfig = { format: 'mp3', sample_rate: 24000, speech_rate: 0 };

/** A real stream, in the order the endpoint sent it on 2026-12-04 (ids shortened). */
const HAPPY: SseEntry[] = [
  { event: '150', data: { code: 0 } },
  { event: '360', data: { code: 0, payload: { round_id: 0, round_type: '', speaker: A, text: '你好，欢迎来到测试播客。' } } },
  { event: '361', data: { code: 0, session_id: 's1', data: btoa('audio-1') } },
  { event: '361', data: { code: 0, session_id: 's1', data: btoa('audio-2') } },
  { event: '362', data: { code: 0, payload: { audio_duration: 1.949, end_time: 1.949, start_time: 0 } } },
  { event: '154', data: { code: 20000000, payload: { usage: { input_text_tokens: 0, output_audio_tokens: 48, total_tokens: 48 } } } },
  { event: '360', data: { code: 0, payload: { round_id: 1, round_type: '', speaker: B, text: '今天我们测试新的流式接口。' } } },
  { event: '361', data: { code: 0, session_id: 's1', data: btoa('audio-3') } },
  { event: '362', data: { code: 0, payload: { audio_duration: 2.029, end_time: 3.978, start_time: 1.949 } } },
  { event: '363', data: { code: 0 } },
  { event: '152', data: { code: 20000000, message: 'ok', session_id: 's1' } },
];

const okResponse = (events: SseEntry[], chunkSize?: number) => ({ ok: true, status: 200, body: createSSEBody(events, chunkSize) }) as unknown as Response;
const lastInit = (): RequestInit => (fetch as ReturnType<typeof vi.fn>).mock.calls.at(-1)![1] as RequestInit;
const lastBody = (): Record<string, unknown> => JSON.parse(lastInit().body as string);

let consoleError: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  store.sync = {};
  store.local = { speechApiKey: 'speech-key' };
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('background/sw-podcast — configuration', () => {
  it('sends error podcast.noTtsConfig when the speech API Key is missing and never calls the API', async () => {
    store.local = {};
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockClear();
    const port = createMockPort();
    await callPodcast(sampleNlpTexts, sampleAudioConfig, port as unknown as chrome.runtime.Port);
    expect(posted(port)).toEqual([{ type: 'error', errorKey: 'podcast.noTtsConfig' }]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('background/sw-podcast — the request', () => {
  it('POSTs the script to the SSE endpoint with the speech key and the default resource id', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(okResponse(HAPPY));
    await callPodcast(sampleNlpTexts, sampleAudioConfig, createMockPort() as unknown as chrome.runtime.Port);

    expect(fetchSpy).toHaveBeenCalledWith(PODCAST_SSE_URL, expect.objectContaining({
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'x-api-key': 'speech-key',
        'x-api-resource-id': 'volc.service_type.10050',
      },
      signal: expect.any(AbortSignal),
    }));
    expect(PODCAST_SSE_URL).toBe('https://openspeech.bytedance.com/api/v3/podcast/sse');
  });

  it('asks the API to synthesize the script as sent (action 3), not to summarize anything', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(okResponse(HAPPY));
    await callPodcast(sampleNlpTexts, sampleAudioConfig, createMockPort() as unknown as chrome.runtime.Port);

    expect(lastBody()).toEqual({
      action: 3,
      nlp_texts: sampleNlpTexts,
      use_head_music: false,
      use_tail_music: false,
      speaker_info: { random_order: true },
      audio_config: { format: 'mp3', sample_rate: 24000, speech_rate: 0 },
    });
  });

  it('fills in the audio defaults the panel left out', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(okResponse(HAPPY));
    await callPodcast(sampleNlpTexts, {} as typeof sampleAudioConfig, createMockPort() as unknown as chrome.runtime.Port);
    expect(lastBody().audio_config).toEqual({ format: 'mp3', sample_rate: 24000, speech_rate: 0 });
  });

  it('always sends the vendor’s fixed resource id — one stored by an older version is ignored', async () => {
    store.sync = { podcastResourceId: 'volc.service_type.custom' };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(okResponse(HAPPY));
    await callPodcast(sampleNlpTexts, sampleAudioConfig, createMockPort() as unknown as chrome.runtime.Port);
    expect((lastInit().headers as Record<string, string>)['x-api-resource-id']).toBe('volc.service_type.10050');
  });
});

describe('background/sw-podcast — relaying the event stream', () => {
  it('translates audio, round start / end and the finish into the port messages the panel consumes', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(okResponse(HAPPY));
    const port = createMockPort();
    await callPodcast(sampleNlpTexts, sampleAudioConfig, port as unknown as chrome.runtime.Port);

    expect(posted(port)).toEqual([
      { type: 'round_start', idx: 0, speaker: A },
      { type: 'audio_chunk', data: btoa('audio-1') },
      { type: 'audio_chunk', data: btoa('audio-2') },
      { type: 'round_end', audioDuration: 1.949, startTime: 0, endTime: 1.949 },
      { type: 'round_start', idx: 1, speaker: B },
      { type: 'audio_chunk', data: btoa('audio-3') },
      { type: 'round_end', audioDuration: 2.029, startTime: 1.949, endTime: 3.978 },
      { type: 'done' },
    ]);
  });

  it('reassembles events split at any byte boundary', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(okResponse(HAPPY, 7));
    const port = createMockPort();
    await callPodcast(sampleNlpTexts, sampleAudioConfig, port as unknown as chrome.runtime.Port);
    expect(posted(port).at(-1)).toEqual({ type: 'done' });
    expect(posted(port).filter(m => m.type === 'audio_chunk')).toHaveLength(3);
  });

  it('nothing is posted after the session finished', async () => {
    const trailing: SseEntry[] = [...HAPPY, { event: '361', data: { code: 0, data: btoa('late') } }];
    const reader = createSSEBody(trailing).getReader();
    const cancel = vi.fn(() => reader.cancel());
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true, status: 200, body: { getReader: () => ({ read: () => reader.read(), cancel }) },
    } as unknown as Response);
    const port = createMockPort();
    await callPodcast(sampleNlpTexts, sampleAudioConfig, port as unknown as chrome.runtime.Port);
    expect(posted(port).at(-1)).toEqual({ type: 'done' });
    expect(cancel).toHaveBeenCalled(); // the connection is released instead of drained
  });
});

describe('background/sw-podcast — failures', () => {
  // The endpoint answers a bad key — and, verbatim, a bad resource id — with
  // HTTP 200 and this event (captured live 2026-12-04).
  const badKey: SseEntry[] = [{ event: '153', data: { reqid: 'r1', code: 45000010, message: 'Invalid X-Api-Key' } }];

  it('a bad key arrives in-stream with HTTP 200: the status line is not trusted, the event is', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(okResponse(badKey));
    const port = createMockPort();
    await callPodcast(sampleNlpTexts, sampleAudioConfig, port as unknown as chrome.runtime.Port);

    expect(posted(port)).toEqual([{
      type: 'error',
      error: '45000010: Invalid X-Api-Key (reqid r1)',
      errorKey: 'podcast.authFailed', // the panel shows this one localized: it names the fix
    }]);
  });

  it('a failed session with another code shows the API message, without a localized key', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(okResponse([{ event: '153', data: { code: 45000001, message: 'bad params' } }]));
    const port = createMockPort();
    await callPodcast(sampleNlpTexts, sampleAudioConfig, port as unknown as chrome.runtime.Port);
    expect(posted(port)).toEqual([{ type: 'error', error: '45000001: bad params', errorKey: undefined }]);
  });

  it('a canceled session is an error too, and never a done', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(okResponse([{ event: '151', data: { code: 45000000, message: 'canceled' } }]));
    const port = createMockPort();
    await callPodcast(sampleNlpTexts, sampleAudioConfig, port as unknown as chrome.runtime.Port);
    expect(posted(port).map(m => m.type)).toEqual(['error']);
  });

  it('a session-finished event that is not a success code is an error', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(okResponse([{ event: '152', data: { code: 55000000, message: 'server error' } }]));
    const port = createMockPort();
    await callPodcast(sampleNlpTexts, sampleAudioConfig, port as unknown as chrome.runtime.Port);
    expect(posted(port)).toEqual([{ type: 'error', error: '55000000: server error' }]);
  });

  it('a non-200 response is an error naming the status and the body', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: false, status: 503, text: () => Promise.resolve('maintenance') } as unknown as Response);
    const port = createMockPort();
    await callPodcast(sampleNlpTexts, sampleAudioConfig, port as unknown as chrome.runtime.Port);
    expect(posted(port)).toEqual([{ type: 'error', error: 'Podcast API HTTP 503: maintenance' }]);
    expect(consoleError).toHaveBeenCalled();
  });

  it('a network failure is reported as what it is', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'));
    const port = createMockPort();
    await callPodcast(sampleNlpTexts, sampleAudioConfig, port as unknown as chrome.runtime.Port);
    expect(posted(port)).toEqual([{ type: 'error', error: 'Failed to fetch' }]);
  });

  it('a stream that ends before the session finished is an error, not a silent stop', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(okResponse(HAPPY.slice(0, 4))); // cut after the first round's audio
    const port = createMockPort();
    await callPodcast(sampleNlpTexts, sampleAudioConfig, port as unknown as chrome.runtime.Port);

    const messages = posted(port);
    expect(messages.at(-1)).toEqual({ type: 'error', error: 'Podcast stream ended before it finished' });
    expect(messages.some(m => m.type === 'done')).toBe(false);
    // what did arrive was relayed first
    expect(messages.slice(0, 3).map(m => m.type)).toEqual(['round_start', 'audio_chunk', 'audio_chunk']);
  });

  it('a stream that goes silent is given up on after the idle timeout', async () => {
    vi.useFakeTimers();
    const first: SseEntry[] = [{ event: '361', data: { code: 0, data: btoa('audio-1') } }];
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true, status: 200, body: createHangingBody(first, new AbortController().signal) } as unknown as Response);
    const port = createMockPort();
    const run = callPodcast(sampleNlpTexts, sampleAudioConfig, port as unknown as chrome.runtime.Port);
    await vi.advanceTimersByTimeAsync(10); // request sent, first chunk relayed

    await vi.advanceTimersByTimeAsync(PODCAST_IDLE_TIMEOUT_MS / 2);
    await vi.advanceTimersByTimeAsync(PODCAST_IDLE_TIMEOUT_MS / 2);
    await vi.advanceTimersByTimeAsync(PODCAST_IDLE_TIMEOUT_MS / 2);

    await run;
    expect(posted(port).at(-1)).toEqual({ type: 'error', error: 'Podcast API went silent for 120s' });
    expect(posted(port)[0]).toEqual({ type: 'audio_chunk', data: btoa('audio-1') });
  });
});

describe('background/sw-podcast — the panel goes away', () => {
  it('a port disconnect aborts the request and nothing more is posted', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      const signal = (init as RequestInit).signal as AbortSignal;
      return Promise.resolve({ ok: true, status: 200, body: createHangingBody(HAPPY.slice(1, 4), signal) } as unknown as Response);
    });
    const port = createMockPort();
    const run = callPodcast(sampleNlpTexts, sampleAudioConfig, port as unknown as chrome.runtime.Port);
    await vi.waitFor(() => expect(posted(port)).toHaveLength(3)); // round started, two audio chunks

    port._simulateDisconnect(); // the user cancelled / closed the panel
    expect((lastInit().signal as AbortSignal).aborted).toBe(true);
    await run; // returns quietly

    expect(posted(port)).toHaveLength(3); // no `done`, no error — nobody is listening
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('a missing-key report is posted without touching the network', async () => {
    store.local = {};
    const port = createMockPort();
    await callPodcast([], sampleAudioConfig, port as unknown as chrome.runtime.Port);
    expect(posted(port)).toEqual([{ type: 'error', errorKey: 'podcast.noTtsConfig' }]);
  });
});

describe('background/sw-podcast — a voice the podcast cannot use', () => {
  // What every 3.0 id — and any unknown id — comes back as (captured live 2026-12-05).
  const A_3_0 = 'multi_male_shenyeboke_v3_uranus_bigtts';
  const badVoice: SseEntry[] = [
    { event: '150', data: { code: 0 } },
    {
      event: '153',
      data: { code: 55000000, message: 'resource ID is mismatched with speaker related resource', reqid: 'r2' },
    },
  ];

  it('is named for the user — podcast.voiceUnavailable — with the raw message alongside', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(okResponse(badVoice));
    const port = createMockPort();
    await callPodcast([{ speaker: A_3_0, text: '你好' }], sampleAudioConfig, port as unknown as chrome.runtime.Port);
    expect(posted(port)).toEqual([
      {
        type: 'error',
        error: '55000000: resource ID is mismatched with speaker related resource (reqid r2)',
        errorKey: 'podcast.voiceUnavailable',
      },
    ]);
  });

  it('55000000 with another message is a real server error: the API message, no voice key', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      okResponse([{ event: '153', data: { code: 55000000, message: 'internal error' } }])
    );
    const port = createMockPort();
    await callPodcast(sampleNlpTexts, sampleAudioConfig, port as unknown as chrome.runtime.Port);
    expect(posted(port)).toEqual([{ type: 'error', error: '55000000: internal error', errorKey: undefined }]);
  });
});

describe("background/sw-podcast — previewPodcast (the options page's “listen to this pair”)", () => {
  it('sends the podcast request and answers once with the whole mp3', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(okResponse(HAPPY));
    const response = await previewPodcast(sampleNlpTexts);

    expect(response).toEqual({ success: true, audio: btoa('audio-1audio-2audio-3') });
    // the same request a podcast is — the page sent the voices, the worker adds nothing
    expect(lastBody()).toEqual({
      action: 3,
      nlp_texts: sampleNlpTexts,
      use_head_music: false,
      use_tail_music: false,
      speaker_info: { random_order: true },
      audio_config: { format: 'mp3', sample_rate: 24000, speech_rate: 0 },
    });
    expect((lastInit().headers as Record<string, string>)['x-api-key']).toBe('speech-key');
    expect(lastInit().signal).toBeUndefined(); // no port to go away: nothing to abort
  });

  it('carries audio of any size through base64 intact', async () => {
    const big = 'A'.repeat(40_000); // several 32 KiB steps on the way back
    const data = btoa(big);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      okResponse([
        { event: '150', data: { code: 0 } },
        { event: '361', data: { code: 0, data } },
        { event: '361', data: { code: 0, data } },
        { event: '152', data: { code: 20000000, message: 'ok' } },
      ])
    );
    const response = await previewPodcast(sampleNlpTexts);
    expect(response.success).toBe(true);
    expect(atob((response as { audio: string }).audio)).toBe(big + big);
  });

  it('no speech API Key → podcast.noTtsConfig, and no request', async () => {
    store.local = {};
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockClear();
    expect(await previewPodcast(sampleNlpTexts)).toEqual({ success: false, errorKey: 'podcast.noTtsConfig' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a refused voice comes back with the same localized key the port gets', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      okResponse([
        {
          event: '153',
          data: { code: 55000000, message: 'resource ID is mismatched with speaker related resource', reqid: 'r2' },
        },
      ])
    );
    expect(await previewPodcast([{ speaker: 'multi_male_x_v3_uranus_bigtts', text: '你好' }])).toEqual({
      success: false,
      error: '55000000: resource ID is mismatched with speaker related resource (reqid r2)',
      errorKey: 'podcast.voiceUnavailable',
    });
  });

  it('a stream that ends before the session finished is a failure — never a silent partial mp3', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(okResponse(HAPPY.slice(0, 4)));
    const response = await previewPodcast(sampleNlpTexts);
    expect(response.success).toBe(false);
    expect((response as { audio?: string }).audio).toBeUndefined();
    expect((response as { error?: string }).error).toMatch(/ended before it finished/);
  });

  it('a non-200 response is a failure naming the status', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: false, status: 503, text: () => Promise.resolve('maintenance') } as unknown as Response);
    expect(await previewPodcast(sampleNlpTexts)).toEqual({ success: false, error: 'Podcast API HTTP 503: maintenance' });
  });

  it('drops what the API would refuse — no speaker, no text, not even an object — and caps the text', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(okResponse(HAPPY));
    await previewPodcast([
      { speaker: A, text: 'x'.repeat(400) },
      { speaker: '', text: 'no speaker' },
      { speaker: B, text: '' },
      'junk',
      null,
      { speaker: ' ', text: 'blank speaker' },
    ]);
    expect((lastBody().nlp_texts as unknown[]).length).toBe(1);
    expect((lastBody().nlp_texts as { speaker: string; text: string }[])[0]).toEqual({ speaker: A, text: 'x'.repeat(300) });
  });

  it('nothing left to synthesize → no request', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockClear();
    expect(await previewPodcast(undefined)).toEqual({ success: false, error: 'Podcast preview: nothing to synthesize' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a session that ends without any audio is a failure, not an empty mp3', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      okResponse([
        { event: '150', data: { code: 0 } },
        { event: '152', data: { code: 20000000, message: 'ok' } },
      ])
    );
    expect(await previewPodcast(sampleNlpTexts)).toEqual({ success: false, error: 'Podcast preview: no audio came back' });
  });
});
