/**
 * options/lib/podcast-preview — the options page's "listen to this pair":
 * the lines it sends for a sample, the one-shot message to the worker, and
 * the single audio element that plays what comes back.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createChromeMock } from '../helpers/chrome-mock.js';

const { chrome } = createChromeMock();
vi.stubGlobal('chrome', chrome);

import { setLanguage, t } from '@/shared/i18n.js';
import { PODCAST_DEFAULT_VOICES, PODCAST_PREVIEW_SAMPLES } from '@/shared/podcast-voices';
import { createPreviewPlayer, previewLines, requestPodcastPreview } from '@/options/lib/podcast-preview';

const HOST = PODCAST_DEFAULT_VOICES.host;
const GUEST = PODCAST_DEFAULT_VOICES.guest;

beforeEach(() => {
  setLanguage('zh');
  vi.mocked(chrome.runtime.sendMessage).mockReset();
});

afterEach(() => {
  setLanguage('zh');
});

describe('previewLines', () => {
  it('A lines are the host’s, B lines the guest’s — the labels never reach the API', () => {
    const science = PODCAST_PREVIEW_SAMPLES.find((sample) => sample.id === 'science')!;
    const lines = previewLines(science, { host: HOST, guest: GUEST });
    expect(lines.map((line) => line.speaker)).toEqual([HOST, GUEST, HOST]);
    expect(lines.map((line) => line.text)).toEqual(science.lines.map(([, text]) => text));
  });
});

describe('requestPodcastPreview', () => {
  const lines = [{ speaker: HOST, text: '你好' }];

  it('asks the worker once and decodes the mp3 it answers with', async () => {
    vi.mocked(chrome.runtime.sendMessage).mockResolvedValue({ success: true, audio: btoa('\u0000\u00ffmp3') } as never);

    const result = await requestPodcastPreview(lines);

    expect(chrome.runtime.sendMessage).toHaveBeenCalledTimes(1);
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({ action: 'previewPodcast', nlpTexts: lines });
    expect(result).toEqual({ ok: true, bytes: new Uint8Array([0, 255, 109, 112, 51]) });
  });

  it('a failure the worker names by key is shown localized', async () => {
    vi.mocked(chrome.runtime.sendMessage).mockResolvedValue({
      success: false,
      error: '55000000: resource ID is mismatched with speaker related resource',
      errorKey: 'podcast.voiceUnavailable',
    } as never);

    const result = await requestPodcastPreview(lines);

    expect(result).toEqual({ ok: false, message: t('podcast.voiceUnavailable') });
    setLanguage('en');
    expect(await requestPodcastPreview(lines)).toEqual({ ok: false, message: t('podcast.voiceUnavailable') });
  });

  it('a failure with only a raw message shows that message; nothing at all shows the generic one', async () => {
    vi.mocked(chrome.runtime.sendMessage).mockResolvedValueOnce({ success: false, error: 'boom' } as never);
    expect(await requestPodcastPreview(lines)).toEqual({ ok: false, message: 'boom' });

    vi.mocked(chrome.runtime.sendMessage).mockResolvedValueOnce({ success: false } as never);
    expect(await requestPodcastPreview(lines)).toEqual({ ok: false, message: t('podcast.audioError') });

    vi.mocked(chrome.runtime.sendMessage).mockResolvedValueOnce(undefined as never);
    expect(await requestPodcastPreview(lines)).toEqual({ ok: false, message: t('podcast.audioError') });
  });

  it('a dead worker (the message throws) is a message too — never an exception', async () => {
    vi.mocked(chrome.runtime.sendMessage).mockRejectedValueOnce(new Error('Could not establish connection') as never);
    expect(await requestPodcastPreview(lines)).toEqual({ ok: false, message: 'Could not establish connection' });
  });

  it('"success" without audio is not a success', async () => {
    vi.mocked(chrome.runtime.sendMessage).mockResolvedValueOnce({ success: true } as never);
    const result = await requestPodcastPreview(lines);
    expect(result.ok).toBe(false);
  });
});

describe('createPreviewPlayer', () => {
  /** One class per test: every clip it plays is pushed to `clips`. */
  let clips: FakeAudio[];
  class FakeAudio {
    onended: (() => void) | null = null;
    paused = true;
    constructor(public src: string) {}
    play() {
      this.paused = false;
      return Promise.resolve();
    }
    pause() {
      this.paused = true;
    }
    end() {
      this.onended?.();
    }
  }

  let createObjectURL: ReturnType<typeof vi.fn>;
  let revokeObjectURL: ReturnType<typeof vi.fn>;
  const realAudio = globalThis.Audio;
  const url = URL as unknown as Record<string, unknown>;
  const hadCreate = 'createObjectURL' in url;
  const hadRevoke = 'revokeObjectURL' in url;
  const prevCreate = url.createObjectURL;
  const prevRevoke = url.revokeObjectURL;

  beforeEach(() => {
    clips = [];
    globalThis.Audio = class extends FakeAudio {
      constructor(src: string) {
        super(src);
        clips.push(this);
      }
    } as unknown as typeof Audio;
    createObjectURL = vi.fn(() => 'blob:clip');
    revokeObjectURL = vi.fn();
    url.createObjectURL = createObjectURL;
    url.revokeObjectURL = revokeObjectURL;
  });

  afterEach(() => {
    globalThis.Audio = realAudio;
    if (hadCreate) url.createObjectURL = prevCreate;
    else delete url.createObjectURL;
    if (hadRevoke) url.revokeObjectURL = prevRevoke;
    else delete url.revokeObjectURL;
  });

  const bytes = () => new Uint8Array([1, 2, 3]);

  it('plays a clip from a fresh object URL; stop silences it and revokes the URL without reporting an end', () => {
    const player = createPreviewPlayer();
    const onEnd = vi.fn();

    player.play(bytes(), onEnd);

    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(clips).toHaveLength(1);
    expect(clips[0]!.src).toBe('blob:clip');
    expect(clips[0]!.paused).toBe(false);

    player.stop();
    expect(clips[0]!.paused).toBe(true);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:clip');
    expect(onEnd).not.toHaveBeenCalled(); // a stop is not "it ran out"
  });

  it('a clip that runs out reports it once and releases its URL', () => {
    const player = createPreviewPlayer();
    const onEnd = vi.fn();
    player.play(bytes(), onEnd);

    clips[0]!.end();
    clips[0]!.end(); // a stray second event is nothing new

    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
  });

  it('a new clip replaces the one playing: the old one is stopped, and never reports an end', () => {
    const player = createPreviewPlayer();
    const firstEnd = vi.fn();
    const secondEnd = vi.fn();
    player.play(bytes(), firstEnd);

    player.play(bytes(), secondEnd);

    expect(clips).toHaveLength(2);
    expect(clips[0]!.paused).toBe(true);
    expect(clips[1]!.paused).toBe(false);
    expect(revokeObjectURL).toHaveBeenCalledTimes(1); // the first clip's URL
    expect(firstEnd).not.toHaveBeenCalled();

    clips[0]!.end(); // its onended was cleared: nothing happens even if it fires
    expect(firstEnd).not.toHaveBeenCalled();
    clips[1]!.end();
    expect(secondEnd).toHaveBeenCalledTimes(1);
  });

  it('a clip the browser refuses to play reports an end instead of hanging on "playing"', async () => {
    globalThis.Audio = class extends FakeAudio {
      constructor(src: string) {
        super(src);
        clips.push(this);
      }
      play() {
        return Promise.reject(new DOMException('The play() request was interrupted', 'AbortError'));
      }
    } as unknown as typeof Audio;
    const player = createPreviewPlayer();
    const onEnd = vi.fn();

    player.play(bytes(), onEnd);
    await vi.waitFor(() => expect(onEnd).toHaveBeenCalledTimes(1));
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:clip');
  });
});
