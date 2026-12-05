import { vi, describe, it, expect, beforeEach } from 'vitest';

const { stopAllTTSMock } = vi.hoisted(() => ({ stopAllTTSMock: vi.fn() }));
vi.mock('@/panel/lib/tts-controller', () => ({ stopAllTTS: stopAllTTSMock }));

const { store, ports } = vi.hoisted(() => {
  const store = { sync: {}, session: {}, local: {} };
  function createStorageArea(storeKey: string) {
    return {
      get(keys: unknown, cb?: (r: unknown) => void) {
        const result: Record<string, unknown> = {};
        const keyList = Array.isArray(keys) ? keys : [keys];
        keyList.forEach((k) => {
          if (store[storeKey][k as string] !== undefined) result[k as string] = store[storeKey][k as string];
        });
        if (cb) {
          cb(result);
          return;
        }
        return Promise.resolve(result);
      },
      set(items: Record<string, unknown>, cb?: () => void) {
        Object.entries(items).forEach(([k, v]) => {
          store[storeKey][k] = v;
        });
        if (cb) {
          cb();
          return;
        }
        return Promise.resolve();
      },
      remove(keys: unknown, cb?: () => void) {
        (Array.isArray(keys) ? keys : [keys]).forEach((k) => delete store[storeKey][k as string]);
        if (cb) {
          cb();
          return;
        }
        return Promise.resolve();
      },
    };
  }

  // Programmable port registry: every chrome.runtime.connect lands here and
  // tests push wire messages through `emit` / `fireDisconnect`.
  const ports: {
    name: string;
    postMessage: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    emit: (msg: unknown) => void;
    fireDisconnect: () => void;
  }[] = [];

  const connect = vi.fn((info?: { name?: string }) => {
    const name = info?.name ?? '';
    const postMessage = vi.fn();
    const disconnect = vi.fn();
    const messageListeners: ((m: unknown) => void)[] = [];
    const disconnectListeners: (() => void)[] = [];
    ports.push({
      name,
      postMessage,
      disconnect,
      emit: (msg) => messageListeners.forEach((cb) => cb(msg)),
      fireDisconnect: () => disconnectListeners.forEach((cb) => cb()),
    });
    return {
      name,
      postMessage,
      disconnect,
      onMessage: {
        addListener: (cb: (m: unknown) => void) => {
          messageListeners.push(cb);
        },
        removeListener: vi.fn(),
      },
      onDisconnect: {
        addListener: (cb: () => void) => {
          disconnectListeners.push(cb);
        },
        removeListener: vi.fn(),
      },
    } as unknown as chrome.runtime.Port;
  });

  const chrome = {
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
    runtime: {
      connect,
      sendMessage: vi.fn(() => Promise.resolve({ success: true })),
      onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
      openOptionsPage: vi.fn(),
    },
    windows: { getCurrent: vi.fn(() => Promise.resolve({ id: 1 })) },
  };
  (globalThis as Record<string, unknown>).chrome = chrome;
  return { store, ports };
});

import {
  startPodcast,
  stopPodcast,
  seekToTime,
  seekToRatio,
  seekToRound,
  skipBy,
  cyclePodcastRate,
  playbackExtent,
  mainAction,
  pickCoverEmoji,
  PODCAST_RATE_STEPS,
} from '@/panel/lib/podcast-controller';
import { stopPodcastForTTS, usePodcastStore } from '@/panel/stores/podcast-store';
import { useTabsStore } from '@/panel/stores/tabs-store';
import * as core from '@/panel/state';

// --- MSE / audio element fakes -------------------------------------------------

class FakeSourceBuffer {
  received: ArrayBuffer[] = [];
  updating = false;
  buffered = { length: 1, end: () => 100 };
  private listeners: Record<string, (() => void)[]> = {};
  addEventListener(ev: string, cb: () => void) {
    (this.listeners[ev] ??= []).push(cb);
  }
  appendBuffer(chunk: ArrayBuffer) {
    this.updating = true;
    this.received.push(chunk);
  }
  fire(ev: string) {
    this.updating = false;
    (this.listeners[ev] ?? []).forEach((cb) => cb());
  }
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
  addSourceBuffer() {
    const sb = new FakeSourceBuffer();
    this.sourceBuffers.push(sb);
    return sb;
  }
  endOfStream() {
    this.ended = true;
  }
  addEventListener(ev: string, cb: () => void) {
    (this.listeners[ev] ??= []).push(cb);
  }
  fire(ev: string) {
    (this.listeners[ev] ?? []).forEach((cb) => cb());
  }
}

class FakeAudio {
  static instances: FakeAudio[] = [];
  paused = true;
  ended = false;
  currentTime = 0;
  duration = NaN;
  playbackRate = 1;
  src = '';
  private listeners: Record<string, (() => void)[]> = {};
  constructor() {
    FakeAudio.instances.push(this);
  }
  addEventListener(ev: string, cb: () => void) {
    (this.listeners[ev] ??= []).push(cb);
  }
  fire(ev: string) {
    if (ev === 'play') this.paused = false;
    if (ev === 'pause') this.paused = true;
    if (ev === 'ended') this.ended = true;
    (this.listeners[ev] ?? []).forEach((cb) => cb());
  }
  play() {
    return Promise.resolve().then(() => {
      if (!this.ended) this.fire('play');
    });
  }
  pause() {
    if (!this.paused) this.fire('pause');
  }
}

const portNamed = (name: string) => [...ports].reverse().find((p) => p.name === name);
const portsNamed = (name: string) => ports.filter((p) => p.name === name);

const SCRIPT = '```json\n{"rounds":[{"speaker":"A","text":"开场白"},{"speaker":"B","text":"接话"}]}```';

/** Drive the click flow through script generation into the audio phase. */
async function driveToAudioPhase(): Promise<void> {
  // Only THIS session's ports: startPodcast reads the voice settings before
  // it opens the script port, so "the last port with that name" is still the
  // previous session's for a few ticks — a script emitted there is lost.
  const opened = ports.length;
  const sessionPort = (name: string) => ports.slice(opened).find((port) => port.name === name);
  const p = startPodcast();
  await vi.waitFor(() => expect(sessionPort('podcast-llm')).toBeTruthy());
  sessionPort('podcast-llm')!.emit({ type: 'chunk', content: SCRIPT });
  sessionPort('podcast-llm')!.emit({ type: 'done' });
  await p;
  await vi.waitFor(() => expect(sessionPort('podcast-audio')).toBeTruthy());
}

/** Drive further: first chunk appended and status 'playing'. */
async function driveToPlaying(): Promise<void> {
  await driveToAudioPhase();
  portNamed('podcast-audio')!.emit({ type: 'audio_chunk', data: btoa('chunk-one') });
  await vi.waitFor(() => expect(usePodcastStore.getState().nowPlaying?.status).toBe('playing'));
  const sb = FakeMediaSource.instances[FakeMediaSource.instances.length - 1]!.sourceBuffers[0]!;
  await vi.waitFor(() => expect(sb.received).toHaveLength(1));
  sb.fire('updateend'); // completes chunk one → autoplay kicks in
  await vi.waitFor(() => expect(usePodcastStore.getState().playing).toBe(true));
}

describe('podcast-controller — click flow', () => {
  beforeEach(async () => {
    store.session = {};
    store.sync = {};
    store.local = {};
    ports.length = 0;
    FakeMediaSource.instances = [];
    FakeAudio.instances = [];
    stopAllTTSMock.mockClear();
    vi.stubGlobal('MediaSource', FakeMediaSource);
    vi.stubGlobal('Audio', FakeAudio);
    (URL as unknown as Record<string, unknown>).createObjectURL = () => 'blob:podcast-test';
    stopPodcast(); // reset module singletons between tests
    usePodcastStore.getState().clearNowPlaying();
    usePodcastStore.getState().resetPlayback();
    await useTabsStore.getState().init();
    useTabsStore.getState().setPageContent('一篇足够长的文章内容，用来当播客素材。');
    useTabsStore.getState().setSelectedText('');
  });

  it('the configured voices speak: A is the host, B the guest, one voice for both is undone', async () => {
    const DEFAULT_HOST = 'zh_male_dayixiansheng_v2_saturn_bigtts';
    const DEFAULT_GUEST = 'zh_female_mizaitongxue_v2_saturn_bigtts';
    const speakersOf = () =>
      (portNamed('podcast-audio')!.postMessage.mock.calls[0]![0] as { nlpTexts: { speaker: string }[] }).nlpTexts.map(
        (line) => line.speaker
      );

    store.sync.podcastHostVoice = 'zh_male_liufei_v2_saturn_bigtts';
    store.sync.podcastGuestVoice = 'zh_male_xiaolei_v2_saturn_bigtts';
    await driveToAudioPhase();
    expect(speakersOf()).toEqual(['zh_male_liufei_v2_saturn_bigtts', 'zh_male_xiaolei_v2_saturn_bigtts']);

    // Nothing stored → the defaults.
    stopPodcast();
    store.sync = {};
    await driveToAudioPhase();
    expect(speakersOf()).toEqual([DEFAULT_HOST, DEFAULT_GUEST]);

    // The same id for both roles → the guest keeps her default (resolvePodcastVoices).
    stopPodcast();
    store.sync = {
      podcastHostVoice: 'zh_male_liufei_v2_saturn_bigtts',
      podcastGuestVoice: 'zh_male_liufei_v2_saturn_bigtts',
    };
    await driveToAudioPhase();
    expect(speakersOf()).toEqual(['zh_male_liufei_v2_saturn_bigtts', DEFAULT_GUEST]);

    // The transcript still knows who is who: the labels are the script's, not the voices'.
    expect(usePodcastStore.getState().nowPlaying?.script.map((round) => round.speakerLabel)).toEqual(['A', 'B']);
  });

  it('the script request carries the chat’s web-search switch, and nothing else changes', async () => {
    store.sync = { webSearch: false };
    await driveToAudioPhase();
    expect(portNamed('podcast-llm')!.postMessage.mock.calls[0]![0]).not.toHaveProperty('webSearch');

    stopPodcast();
    store.sync = { webSearch: true };
    await driveToAudioPhase();
    const request = portNamed('podcast-llm')!.postMessage.mock.calls[0]![0] as Record<string, unknown>;
    expect(request).toMatchObject({ type: 'generate', webSearch: true });
    expect(Object.keys(request).sort()).toEqual(['prompt', 'text', 'type', 'webSearch']); // the prompt itself is untouched
  });

  it('while the model searches, the card says so — and the search trace is kept for the transcript', async () => {
    store.sync = { webSearch: true };
    const opened = ports.length;
    const p = startPodcast();
    const llm = () => ports.slice(opened).find((port) => port.name === 'podcast-llm')!;
    await vi.waitFor(() => expect(llm()).toBeTruthy());
    const searching = () => usePodcastStore.getState().nowPlaying?.searching;
    expect(searching()).toBeUndefined();

    const started = {
      type: 'call_started',
      step: 0,
      call: { id: 'c1', index: 0, kind: 'deep_search', action: { type: 'search', queries: ['瑞利散射 最新研究'] } },
    };
    llm().emit({ type: 'search_event', event: started });
    expect(usePodcastStore.getState().nowPlaying).toMatchObject({ status: 'generating_script', searching: true });

    llm().emit({ type: 'thinking', content: '想一想' }); // reasoning is not the answer: still searching
    expect(searching()).toBe(true);
    llm().emit({ type: 'chunk', content: SCRIPT });
    expect(searching()).toBe(false); // the script is being written

    llm().emit({ type: 'search_event', event: { ...started, step: 1 } }); // the model looks again mid-answer
    expect(searching()).toBe(true);

    const web = { steps: [], sources: [{ url: 'https://a.test/', title: 'A' }], citations: [], searches: 1, pages: 0 };
    llm().emit({ type: 'done', web });
    await p;
    expect(usePodcastStore.getState().nowPlaying).toMatchObject({ status: 'generating_audio', searching: false, web });
  });

  it('a stream that ends without searching leaves no trace behind', async () => {
    store.sync = { webSearch: true };
    await driveToAudioPhase(); // script `done` arrives without `web`
    const np = usePodcastStore.getState().nowPlaying!;
    expect(np.web).toBeUndefined();
    expect(np.searching).toBeFalsy();
  });

  it('script → parse → audio: full happy path, ordered bytes, flag lifecycle', async () => {
    const p = startPodcast();
    await vi.waitFor(() => expect(portNamed('podcast-llm')).toBeTruthy());

    // Starting a podcast claims the audio resource from TTS.
    expect(stopAllTTSMock).toHaveBeenCalled();
    // The request carries the zh podcast system prompt + page text.
    expect(portNamed('podcast-llm')!.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'generate',
        text: '一篇足够长的文章内容，用来当播客素材。',
      })
    );

    expect(usePodcastStore.getState().nowPlaying).toMatchObject({
      originTabId: 42,
      status: 'generating_script',
      sourcePreview: '',
    });

    portNamed('podcast-llm')!.emit({ type: 'chunk', content: SCRIPT });
    portNamed('podcast-llm')!.emit({ type: 'done' });
    await p;
    await vi.waitFor(() => expect(portNamed('podcast-audio')).toBeTruthy());

    const np = usePodcastStore.getState().nowPlaying;
    expect(np).toMatchObject({ status: 'generating_audio' });
    expect(np?.script.map((r) => r.speakerLabel)).toEqual(['A', 'B']);
    expect(core.getStateForTab(42)?.isPodcastGenerating).toBe(true);

    // Audio phase: chunks in order into the MSE source buffer.
    const audioPort = portNamed('podcast-audio')!;
    expect(audioPort.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'generate',
        audioConfig: { format: 'mp3', sample_rate: 24000, speech_rate: 0 },
      })
    );

    audioPort.emit({ type: 'audio_chunk', data: btoa('chunk-one') });
    await vi.waitFor(() => expect(usePodcastStore.getState().nowPlaying?.status).toBe('playing'));
    expect(usePodcastStore.getState().hasAudio).toBe(true);

    const sb = FakeMediaSource.instances[FakeMediaSource.instances.length - 1]!.sourceBuffers[0]!;
    await vi.waitFor(() => expect(sb.received).toHaveLength(1));
    audioPort.emit({ type: 'audio_chunk', data: btoa('chunk-two') });
    sb.fire('updateend'); // chunk one completes → chunk two appends in order
    await vi.waitFor(() => expect(sb.received).toHaveLength(2));
    expect(new TextDecoder().decode(new Uint8Array(sb.received[0]!))).toBe('chunk-one');
    expect(new TextDecoder().decode(new Uint8Array(sb.received[1]!))).toBe('chunk-two');

    // Round timings accumulate (explicit times when the wire carries them).
    audioPort.emit({ type: 'round_end', audioDuration: 4 });
    audioPort.emit({ type: 'round_end', audioDuration: 5, startTime: 4, endTime: 9 });
    expect(usePodcastStore.getState().roundTimings).toEqual([
      { startTime: 0, endTime: 4 },
      { startTime: 4, endTime: 9 },
    ]);

    // Synthesis done → the origin tab's flag frees up while audio still plays.
    audioPort.emit({ type: 'done' });
    expect(core.getStateForTab(42)?.isPodcastGenerating).toBe(false);
    expect(usePodcastStore.getState().nowPlaying?.status).toBe('playing');

    // 'ended' flips the session to done.
    FakeAudio.instances[FakeAudio.instances.length - 1]!.fire('ended');
    expect(usePodcastStore.getState().nowPlaying?.status).toBe('done');
    expect(usePodcastStore.getState().playing).toBe(false);

    // Metadata port writes title + description into the session.
    const meta = portNamed('ai-chat')!;
    meta.emit({ type: 'chunk', content: '{"title":"节目名","description":"一期节目"}' });
    meta.emit({ type: 'done' });
    await vi.waitFor(() => expect(usePodcastStore.getState().nowPlaying?.title).toBe('节目名'));
    expect(usePodcastStore.getState().nowPlaying?.description).toBe('一期节目');
  });

  it('uses the selection as source material when present', async () => {
    useTabsStore.getState().setSelectedText('用户选中的一段文字，足够生成播客。');
    const p = startPodcast();
    await vi.waitFor(() => expect(portNamed('podcast-llm')).toBeTruthy());
    expect(portNamed('podcast-llm')!.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        text: '用户选中的一段文字，足够生成播客。',
      })
    );
    expect(usePodcastStore.getState().nowPlaying?.sourcePreview).toContain('用户选中的一段文字');
    portNamed('podcast-llm')!.emit({ type: 'done' }); // empty script → parse error path
    await p;
    expect(usePodcastStore.getState().nowPlaying?.status).toBe('error');
  });

  it('bails with a toast (no ports) when there is no material', async () => {
    // Whitespace-only content: the pageContent cache stays hit, the flow
    // reaches the no-content guard without touching extraction.
    useTabsStore.getState().setPageContent('   ');
    await startPodcast();
    expect(ports.filter((p) => p.name === 'podcast-llm')).toHaveLength(0);
    expect(usePodcastStore.getState().nowPlaying).toBeNull();
    expect(core.getStateForTab(42)?.isPodcastGenerating).toBe(false);
  });

  it('LLM wire error surfaces as error status and resets the flag', async () => {
    const p = startPodcast();
    await vi.waitFor(() => expect(portNamed('podcast-llm')).toBeTruthy());
    portNamed('podcast-llm')!.emit({ type: 'error', error: 'boom' });
    await p;
    expect(usePodcastStore.getState().nowPlaying).toMatchObject({ status: 'error', statusText: 'boom' });
    expect(core.getStateForTab(42)?.isPodcastGenerating).toBe(false);
  });

  it('script port dying mid-stream salvages a parseable partial script', async () => {
    const p = startPodcast();
    await vi.waitFor(() => expect(portNamed('podcast-llm')).toBeTruthy());
    portNamed('podcast-llm')!.emit({ type: 'chunk', content: SCRIPT });
    portNamed('podcast-llm')!.fireDisconnect();
    await p;
    await vi.waitFor(() => expect(portNamed('podcast-audio')).toBeTruthy());
    expect(usePodcastStore.getState().nowPlaying?.status).toBe('generating_audio');
    expect(usePodcastStore.getState().nowPlaying?.script).toHaveLength(2);
  });

  it('a second startPodcast while generating is ignored', async () => {
    const p1 = startPodcast();
    const p2 = startPodcast(); // guard: the flag is already up
    await vi.waitFor(() => expect(portNamed('podcast-llm')).toBeTruthy());
    portNamed('podcast-llm')!.emit({ type: 'done' }); // empty script → error path
    await p1;
    await p2;
    expect(portsNamed('podcast-llm')).toHaveLength(1);
  });

  it('ends the stream only once every chunk is in the buffer (done arrives while chunks are still queued)', async () => {
    await driveToAudioPhase();
    const audioPort = portNamed('podcast-audio')!;
    audioPort.emit({ type: 'audio_chunk', data: btoa('chunk-one') });
    await vi.waitFor(() => expect(usePodcastStore.getState().nowPlaying?.status).toBe('playing'));
    const ms = FakeMediaSource.instances[FakeMediaSource.instances.length - 1]!;
    const sb = ms.sourceBuffers[0]!;
    await vi.waitFor(() => expect(sb.received).toHaveLength(1)); // chunk one in flight

    // A burst queued behind that append, `done` right after the last one —
    // the way the worker relays a network read.
    for (let i = 0; i < 80; i++) audioPort.emit({ type: 'audio_chunk', data: btoa(`burst-${i}`) });
    audioPort.emit({ type: 'done' });

    expect(core.getStateForTab(42)?.isPodcastGenerating).toBe(false); // synthesis is over…
    expect(ms.ended).toBe(false); // …but ending under a full queue never works

    for (let i = 0; i < 81; i++) sb.fire('updateend'); // one per append
    await vi.waitFor(() => expect(ms.ended).toBe(true));
    expect(sb.received).toHaveLength(81); // nothing was dropped
    expect(new TextDecoder().decode(new Uint8Array(sb.received[80]!))).toBe('burst-79');
  });

  it('the worker dying mid-synthesis ends the stream with the chunks that arrived', async () => {
    await driveToAudioPhase();
    const audioPort = portNamed('podcast-audio')!;
    audioPort.emit({ type: 'audio_chunk', data: btoa('chunk-one') });
    await vi.waitFor(() => expect(usePodcastStore.getState().nowPlaying?.status).toBe('playing'));
    const ms = FakeMediaSource.instances[FakeMediaSource.instances.length - 1]!;
    const sb = ms.sourceBuffers[0]!;
    await vi.waitFor(() => expect(sb.received).toHaveLength(1));
    audioPort.emit({ type: 'audio_chunk', data: btoa('chunk-two') });

    // The status is already "playing" (first chunk) while synthesis is not over.
    audioPort.fireDisconnect();
    expect(core.getStateForTab(42)?.isPodcastGenerating).toBe(false);
    expect(usePodcastStore.getState().nowPlaying?.status).toBe('playing');
    expect(ms.ended).toBe(false); // chunk two is still queued

    sb.fire('updateend'); // chunk one completes → chunk two goes out
    expect(sb.received).toHaveLength(2);
    expect(ms.ended).toBe(false);
    sb.fire('updateend'); // chunk two completes → idle → the stream ends
    await vi.waitFor(() => expect(ms.ended).toBe(true));
  });

  it('a worker disconnect after `done` changes nothing', async () => {
    await driveToPlaying(); // one chunk, appended, stream idle
    const ms = FakeMediaSource.instances[FakeMediaSource.instances.length - 1]!;
    portNamed('podcast-audio')!.emit({ type: 'done' });
    await vi.waitFor(() => expect(ms.ended).toBe(true));

    portNamed('podcast-audio')!.fireDisconnect(); // the worker was unloaded later
    expect(usePodcastStore.getState().nowPlaying?.status).toBe('playing');
    expect(usePodcastStore.getState().hasAudio).toBe(true);
    expect(core.getStateForTab(42)?.isPodcastGenerating).toBe(false);
  });
});

describe('podcast-controller — player primitives', () => {
  beforeEach(async () => {
    store.session = {};
    store.sync = {};
    store.local = {};
    ports.length = 0;
    FakeMediaSource.instances = [];
    FakeAudio.instances = [];
    stopAllTTSMock.mockClear();
    vi.stubGlobal('MediaSource', FakeMediaSource);
    vi.stubGlobal('Audio', FakeAudio);
    (URL as unknown as Record<string, unknown>).createObjectURL = () => 'blob:podcast-test';
    stopPodcast();
    usePodcastStore.getState().clearNowPlaying();
    usePodcastStore.getState().resetPlayback();
    usePodcastStore.getState().setRate(1);
    await useTabsStore.getState().init();
    useTabsStore.getState().setPageContent('一篇足够长的文章内容，用来当播客素材。');
    useTabsStore.getState().setSelectedText('');
  });

  const lastAudio = () => FakeAudio.instances[FakeAudio.instances.length - 1]!;

  it('seeking works while the stream is open (no duration) and clamps to the buffered range', async () => {
    await driveToPlaying();
    const el = lastAudio();
    expect(el.duration).toBeNaN(); // the open stream has no total

    seekToTime(30);
    expect(el.currentTime).toBe(30);
    expect(usePodcastStore.getState().currentTime).toBe(30);
    seekToTime(500);
    expect(el.currentTime).toBe(100); // FakeSourceBuffer's buffered end
    seekToTime(-5);
    expect(el.currentTime).toBe(0);

    // The bar's drag: while the stream is open the ratio maps onto what is
    // buffered. (This used to return early for the whole synthesis.)
    seekToRatio(0.5);
    expect(el.currentTime).toBe(50);
  });

  it('seeking off the end of a finished programme returns the status to "playing"', async () => {
    await driveToPlaying();
    const el = lastAudio();
    el.fire('ended');
    expect(usePodcastStore.getState().nowPlaying?.status).toBe('done');
    seekToTime(20);
    expect(usePodcastStore.getState().nowPlaying?.status).toBe('playing');
  });

  it('seekToRound starts that round and plays it, even from pause', async () => {
    await driveToPlaying();
    const audioPort = portNamed('podcast-audio')!;
    audioPort.emit({ type: 'round_end', audioDuration: 4 });
    audioPort.emit({ type: 'round_end', audioDuration: 5, startTime: 4, endTime: 9 });
    const el = lastAudio();
    el.pause();
    expect(usePodcastStore.getState().playing).toBe(false);

    seekToRound(1);
    expect(el.currentTime).toBe(4);
    await vi.waitFor(() => expect(usePodcastStore.getState().playing).toBe(true));
    seekToRound(7); // no such round: nothing happens
    expect(el.currentTime).toBe(4);
  });

  it('skipBy clamps at both ends', async () => {
    await driveToPlaying();
    seekToTime(10);
    skipBy(15);
    expect(lastAudio().currentTime).toBe(25);
    skipBy(-100);
    expect(lastAudio().currentTime).toBe(0);
    skipBy(1e9);
    expect(lastAudio().currentTime).toBe(100);
  });

  it('the rate steps on the element, and a new session inherits it', async () => {
    await driveToPlaying();
    const el = lastAudio();
    expect(PODCAST_RATE_STEPS).toEqual([1, 1.25, 1.5, 2]);
    expect(cyclePodcastRate()).toBe(1.25);
    expect(el.playbackRate).toBe(1.25);
    cyclePodcastRate();
    expect(cyclePodcastRate()).toBe(2);
    expect(cyclePodcastRate()).toBe(1); // cycles
    cyclePodcastRate();
    cyclePodcastRate(); // 1.5 — the listener's choice

    stopPodcast();
    expect(usePodcastStore.getState().rate).toBe(1.5); // survives the teardown…
    await driveToPlaying();
    expect(lastAudio().playbackRate).toBe(1.5); // …and reaches the next element
  });

  it('the buffered end is mirrored after every append', async () => {
    await driveToPlaying();
    expect(usePodcastStore.getState().bufferedEnd).toBe(100);
    stopPodcast();
    expect(usePodcastStore.getState().bufferedEnd).toBe(0);
  });

  it('an audio error after some audio arrived ends that half stream and stays an error when it plays out', async () => {
    await driveToPlaying();
    const ms = FakeMediaSource.instances[FakeMediaSource.instances.length - 1]!;
    portNamed('podcast-audio')!.emit({ type: 'error', error: '合成失败' });
    expect(usePodcastStore.getState().nowPlaying).toMatchObject({ status: 'error', statusText: '合成失败' });
    expect(usePodcastStore.getState().hasAudio).toBe(true); // the controls stay
    await vi.waitFor(() => expect(ms.ended).toBe(true)); // …and the half programme is a complete file

    lastAudio().fire('ended');
    expect(usePodcastStore.getState().nowPlaying?.status).toBe('error'); // not "done"
  });

  it('metadata may carry a cover emoji', async () => {
    await driveToAudioPhase();
    const meta = portNamed('ai-chat')!;
    meta.emit({ type: 'chunk', content: '{"title":"节目名","emoji":"🎧 很搭"}' });
    meta.emit({ type: 'done' });
    await vi.waitFor(() => expect(usePodcastStore.getState().nowPlaying?.emoji).toBe('🎧'));
  });
});

describe('podcast-controller — pure player helpers', () => {
  it('playbackExtent: the real total once the stream ended, an estimate before', () => {
    expect(playbackExtent({ duration: 400, bufferedEnd: 100, roundTimings: [], scriptLength: 13 })).toBe(400);
    // Nothing buffered, nothing synthesized: no basis for an estimate.
    expect(playbackExtent({ duration: 0, bufferedEnd: 0, roundTimings: [], scriptLength: 13 })).toBe(0);
    // First round still in flight: its partial length stands in for the mean.
    expect(playbackExtent({ duration: 0, bufferedEnd: 8, roundTimings: [], scriptLength: 13 })).toBe(104);
    // Two rounds of 30s → 30 × 13, above what is buffered.
    const timings = [
      { startTime: 0, endTime: 30 },
      { startTime: 30, endTime: 60 },
    ];
    expect(playbackExtent({ duration: 0, bufferedEnd: 61, roundTimings: timings, scriptLength: 13 })).toBe(390);
    // …but never below the buffer (a long round followed by short ones).
    expect(playbackExtent({ duration: 0, bufferedEnd: 500, roundTimings: timings, scriptLength: 4 })).toBe(500);
  });

  it('mainAction: pause while playing, replay only at the very end of a done programme', () => {
    expect(mainAction({ status: 'playing', playing: true, currentTime: 5, duration: 100 })).toBe('pause');
    expect(mainAction({ status: 'playing', playing: false, currentTime: 5, duration: 100 })).toBe('play');
    expect(mainAction({ status: 'done', playing: false, currentTime: 100, duration: 100 })).toBe('replay');
    expect(mainAction({ status: 'done', playing: false, currentTime: 99.5, duration: 100 })).toBe('replay');
    // TTS stopped it mid-way: that was a pause, not the end.
    expect(mainAction({ status: 'done', playing: false, currentTime: 40, duration: 100 })).toBe('play');
    expect(mainAction({ status: 'error', playing: false, currentTime: 0, duration: 0 })).toBe('play');
  });

  it('pickCoverEmoji: the first pictograph grapheme only', () => {
    expect(pickCoverEmoji('🎧')).toBe('🎧');
    expect(pickCoverEmoji('  🎧 很合适 ')).toBe('🎧');
    expect(pickCoverEmoji('👩‍🚀 太空')).toBe('👩‍🚀'); // one grapheme (ZWJ sequence)
    expect(pickCoverEmoji('headphones')).toBeUndefined();
    expect(pickCoverEmoji('123')).toBeUndefined();
    expect(pickCoverEmoji('#tag')).toBeUndefined();
    expect(pickCoverEmoji('')).toBeUndefined();
    expect(pickCoverEmoji(undefined)).toBeUndefined();
    expect(pickCoverEmoji({ emoji: '🎧' })).toBeUndefined();
  });
});

describe('podcast-controller — TTS mutual exclusion', () => {
  beforeEach(async () => {
    store.session = {};
    store.sync = {};
    store.local = {};
    ports.length = 0;
    FakeMediaSource.instances = [];
    FakeAudio.instances = [];
    stopAllTTSMock.mockClear();
    vi.stubGlobal('MediaSource', FakeMediaSource);
    vi.stubGlobal('Audio', FakeAudio);
    (URL as unknown as Record<string, unknown>).createObjectURL = () => 'blob:podcast-test';
    stopPodcast();
    usePodcastStore.getState().clearNowPlaying();
    usePodcastStore.getState().resetPlayback();
    await useTabsStore.getState().init();
    useTabsStore.getState().setPageContent('一篇足够长的文章内容，用来当播客素材。');
    useTabsStore.getState().setSelectedText('');
  });

  it('stop signal while GENERATING cancels the entire session', async () => {
    const p = startPodcast();
    await vi.waitFor(() => expect(portNamed('podcast-llm')).toBeTruthy());
    stopPodcastForTTS();
    await p; // resolves through the cancellation path, not the port
    expect(usePodcastStore.getState().nowPlaying).toBeNull();
    expect(core.getStateForTab(42)?.isPodcastGenerating).toBe(false);
    expect(portNamed('podcast-llm')!.disconnect).toHaveBeenCalled();
  });

  it('stop signal while PLAYING stops like it ended — buffers kept for replay/download', async () => {
    await driveToPlaying();
    stopPodcastForTTS();
    const s = usePodcastStore.getState();
    expect(s.nowPlaying?.status).toBe('done');
    expect(s.playing).toBe(false);
    expect(s.hasAudio).toBe(true); // replay + download remain available
    expect(s.nowPlaying).not.toBeNull(); // the session itself survives
  });

  it('stopPodcast() tears everything down (card close)', async () => {
    await driveToPlaying();
    stopPodcast();
    const s = usePodcastStore.getState();
    expect(s.nowPlaying).toBeNull();
    expect(s.playing).toBe(false);
    expect(s.hasAudio).toBe(false);
    expect(core.getStateForTab(42)?.isPodcastGenerating).toBe(false);
    expect(portNamed('podcast-audio')!.disconnect).toHaveBeenCalled();
  });
});
