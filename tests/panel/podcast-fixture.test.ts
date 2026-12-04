/**
 * Podcast fixture replay — the REAL controller against the RECORDED wire
 * traffic in tests/fixtures/podcast (its README says what is live and what
 * is a stand-in): the script the model wrote for the passage, the mp3 event
 * stream, the title / emoji answer.
 *
 * What the synthetic scripts in podcast-controller.test.ts cannot show: a real
 * model answer's shape (a `thinking` run before the JSON, 131 small `chunk`s)
 * through the real parse, and the real byte path of a whole stream — every
 * recorded chunk, in order, into the SourceBuffer, nothing lost — and the
 * download built from it.
 *
 * Re-record: scripts/record-podcast-fixture.py.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { vi, describe, it, expect, beforeEach } from 'vitest';

const { stopAllTTSMock, downloadFileMock, store, ports } = vi.hoisted(() => {
  const store = { sync: {}, session: {}, local: {} };
  function createStorageArea(storeKey: string) {
    return {
      get(keys: unknown, cb?: (r: unknown) => void) {
        const result: Record<string, unknown> = {};
        const keyList = Array.isArray(keys) ? keys : [keys];
        keyList.forEach(k => { if (store[storeKey][k as string] !== undefined) result[k as string] = store[storeKey][k as string]; });
        if (cb) { cb(result); return; }
        return Promise.resolve(result);
      },
      set(items: Record<string, unknown>, cb?: () => void) {
        Object.entries(items).forEach(([k, v]) => { store[storeKey][k] = v; });
        if (cb) { cb(); return; }
        return Promise.resolve();
      },
      remove(keys: unknown, cb?: () => void) {
        (Array.isArray(keys) ? keys : [keys]).forEach(k => delete store[storeKey][k as string]);
        if (cb) { cb(); return; }
        return Promise.resolve();
      },
    };
  }
  const ports: {
    name: string;
    postMessage: ReturnType<typeof vi.fn>;
    emit: (msg: unknown) => void;
    fireDisconnect: () => void;
  }[] = [];
  const connect = vi.fn((info?: { name?: string }) => {
    const name = info?.name ?? '';
    const messageListeners: ((m: unknown) => void)[] = [];
    const disconnectListeners: (() => void)[] = [];
    const postMessage = vi.fn();
    ports.push({
      name,
      postMessage,
      emit: msg => messageListeners.forEach(cb => cb(msg)),
      fireDisconnect: () => disconnectListeners.forEach(cb => cb()),
    });
    return {
      name,
      postMessage,
      disconnect: vi.fn(),
      onMessage: { addListener: (cb: (m: unknown) => void) => { messageListeners.push(cb); }, removeListener: vi.fn() },
      onDisconnect: { addListener: (cb: () => void) => { disconnectListeners.push(cb); }, removeListener: vi.fn() },
    } as unknown as chrome.runtime.Port;
  });
  (globalThis as Record<string, unknown>).chrome = {
    storage: {
      sync: createStorageArea('sync'),
      session: createStorageArea('session'),
      local: createStorageArea('local'),
      onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    tabs: {
      query: vi.fn(() => Promise.resolve([{ id: 42 }])),
      sendMessage: vi.fn(() => Promise.resolve({ success: true })),
      onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
      onUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
      onActivated: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    runtime: { connect, sendMessage: vi.fn(() => Promise.resolve({ success: true })), onMessage: { addListener: vi.fn(), removeListener: vi.fn() } },
    windows: { getCurrent: vi.fn(() => Promise.resolve({ id: 1 })) },
  };
  return { store, ports, stopAllTTSMock: vi.fn(), downloadFileMock: vi.fn() };
});

vi.mock('@/panel/lib/tts-controller', () => ({ stopAllTTS: stopAllTTSMock }));
vi.mock('@/shared/download', async importOriginal => ({
  ...(await importOriginal<typeof import('@/shared/download')>()),
  downloadFile: downloadFileMock,
}));

import { downloadPodcastAudio, startPodcast, stopPodcast } from '@/panel/lib/podcast-controller';
import { usePodcastStore } from '@/panel/stores/podcast-store';
import { useTabsStore } from '@/panel/stores/tabs-store';

// --- the fixture ---------------------------------------------------------------

interface Recorded { t: number; msg: { type: string; content?: string; [k: string]: unknown } }
interface ChunkEvent { t: number; type: 'audio_chunk'; offset: number; length: number }
interface NlpText { speaker: string; text: string }

const FIX = join(__dirname, '../fixtures/podcast');
const scriptRec = JSON.parse(readFileSync(join(FIX, 'script.json'), 'utf8')) as { request: { text: string }; messages: Recorded[] };
const metaRec = JSON.parse(readFileSync(join(FIX, 'meta.json'), 'utf8')) as { messages: Recorded[] };
const audioRec = JSON.parse(readFileSync(join(FIX, 'audio.json'), 'utf8')) as {
  bytes: number;
  events: Array<Recorded | ChunkEvent>;
  request: { type: 'generate'; nlpTexts: NlpText[]; audioConfig: unknown };
};
const mp3 = readFileSync(join(FIX, 'stream.mp3'));
const metaJson = JSON.parse(metaRec.messages.filter(m => m.msg.type === 'chunk').map(m => m.msg.content ?? '').join('')) as {
  title: string; description: string; emoji: string;
};
const chunkEvents = audioRec.events.filter((e): e is ChunkEvent => 'type' in e);
const roundEnds = audioRec.events.flatMap(e => ('msg' in e && e.msg.type === 'round_end') ? [{ startTime: Number(e.msg.startTime), endTime: Number(e.msg.endTime) }] : []);

// --- MSE / audio element fakes (as in podcast-controller.test.ts) ----------------

class FakeSourceBuffer {
  received: ArrayBuffer[] = [];
  updating = false;
  buffered = { length: 1, end: () => 100 };
  private listeners: Record<string, (() => void)[]> = {};
  addEventListener(ev: string, cb: () => void) { (this.listeners[ev] ??= []).push(cb); }
  appendBuffer(chunk: ArrayBuffer) { this.updating = true; this.received.push(chunk); }
  fire(ev: string) { this.updating = false; (this.listeners[ev] ?? []).forEach(cb => cb()); }
}

class FakeMediaSource {
  static instances: FakeMediaSource[] = [];
  readyState = 'open';
  sourceBuffers: FakeSourceBuffer[] = [];
  ended = false;
  private listeners: Record<string, (() => void)[]> = {};
  constructor() {
    FakeMediaSource.instances.push(this);
    void Promise.resolve().then(() => this.fire('sourceopen'));
  }
  addSourceBuffer() { const sb = new FakeSourceBuffer(); this.sourceBuffers.push(sb); return sb; }
  endOfStream() { this.ended = true; }
  addEventListener(ev: string, cb: () => void) { (this.listeners[ev] ??= []).push(cb); }
  fire(ev: string) { (this.listeners[ev] ?? []).forEach(cb => cb()); }
}

class FakeAudio {
  paused = true;
  ended = false;
  currentTime = 0;
  duration = NaN;
  playbackRate = 1;
  src = '';
  private listeners: Record<string, (() => void)[]> = {};
  addEventListener(ev: string, cb: () => void) { (this.listeners[ev] ??= []).push(cb); }
  fire(ev: string) {
    if (ev === 'play') this.paused = false;
    if (ev === 'pause') this.paused = true;
    (this.listeners[ev] ?? []).forEach(cb => cb());
  }
  play() { return Promise.resolve().then(() => { if (!this.ended) this.fire('play'); }); }
  pause() { if (!this.paused) this.fire('pause'); }
}

const portNamed = (name: string) => [...ports].reverse().find(p => p.name === name);

describe('podcast-controller — recorded fixture replay', () => {
  beforeEach(async () => {
    store.session = {}; store.sync = {}; store.local = {};
    ports.length = 0;
    FakeMediaSource.instances = [];
    vi.stubGlobal('MediaSource', FakeMediaSource);
    vi.stubGlobal('Audio', FakeAudio);
    (URL as unknown as Record<string, unknown>).createObjectURL = () => 'blob:podcast-fixture';
    downloadFileMock.mockClear();
    stopPodcast();
    usePodcastStore.getState().clearNowPlaying();
    usePodcastStore.getState().resetPlayback();
    await useTabsStore.getState().init();
    // The page the recording was made from.
    useTabsStore.getState().setPageContent(scriptRec.request.text);
    useTabsStore.getState().setSelectedText('');
  });

  it('the fixture describes its own stream', () => {
    expect(chunkEvents.reduce((n, e) => n + e.length, 0)).toBe(audioRec.bytes);
    expect(audioRec.bytes).toBe(mp3.length);
    // One continuous file: each chunk starts where the previous one ended.
    let at = 0;
    for (const e of chunkEvents) {
      expect(e.offset).toBe(at);
      at += e.length;
    }
  });

  it('script → audio → metadata: every recorded byte reaches the SourceBuffer in order; the download carries them all', async () => {
    expect(scriptRec.messages.filter(m => m.msg.type === 'thinking').length).toBeGreaterThan(0); // a real answer thinks first
    const p = startPodcast();
    await vi.waitFor(() => expect(portNamed('podcast-llm')).toBeTruthy());
    for (const m of scriptRec.messages) portNamed('podcast-llm')!.emit(m.msg);
    await p;

    await vi.waitFor(() => expect(portNamed('podcast-audio')).toBeTruthy());
    // The recorded audio request is what the controller asks for: the same
    // voices for the same lines (its own A/B → voice mapping), the same config.
    const audioPort = portNamed('podcast-audio')!;
    expect(audioPort.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'generate',
      nlpTexts: audioRec.request.nlpTexts,
      audioConfig: audioRec.request.audioConfig,
    }));

    // The stream as it was recorded, then one append completion per chunk.
    for (const e of audioRec.events) {
      if ('type' in e && e.type === 'audio_chunk') {
        audioPort.emit({ type: 'audio_chunk', data: mp3.subarray(e.offset, e.offset + e.length).toString('base64') });
      } else if ('msg' in e) {
        audioPort.emit(e.msg);
      }
    }
    const ms = FakeMediaSource.instances[FakeMediaSource.instances.length - 1]!;
    // (the buffer appears on `sourceopen`, a tick later)
    await vi.waitFor(() => expect(ms.sourceBuffers[0]?.received).toHaveLength(1));
    const sb = ms.sourceBuffers[0]!;
    for (let i = 0; i < chunkEvents.length; i++) sb.fire('updateend');

    // Nothing lost, nothing reordered: the buffer IS the recorded mp3.
    expect(sb.received).toHaveLength(chunkEvents.length);
    expect(Buffer.concat(sb.received.map(b => Buffer.from(b))).equals(mp3)).toBe(true);
    // The round timings are the recorded ones.
    expect(usePodcastStore.getState().roundTimings).toEqual(roundEnds);
    expect(usePodcastStore.getState().nowPlaying).toMatchObject({ status: 'playing', originTabId: 42 });
    expect(usePodcastStore.getState().hasAudio).toBe(true);
    // `done` was in the burst — the stream ends once every append is in.
    await vi.waitFor(() => expect(ms.ended).toBe(true));

    // The metadata answer names the episode and picks its cover.
    const meta = portNamed('ai-chat')!;
    for (const m of metaRec.messages) meta.emit(m.msg);
    await vi.waitFor(() => expect(usePodcastStore.getState().nowPlaying?.title).toBe(metaJson.title));
    expect(usePodcastStore.getState().nowPlaying).toMatchObject({ description: metaJson.description, emoji: metaJson.emoji });

    // The download is the same bytes, as one file named after the episode.
    downloadPodcastAudio();
    expect(downloadFileMock).toHaveBeenCalledTimes(1);
    const [blob, filename, type] = downloadFileMock.mock.calls[0] as [Blob, string, string];
    expect(type).toBe('audio/mpeg');
    expect(blob.size).toBe(mp3.length);
    expect(filename).toMatch(new RegExp(`^${metaJson.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-\\d{4}-\\d{2}-\\d{2}\\.mp3$`));
  });
});
