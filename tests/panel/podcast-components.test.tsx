import { vi, describe, it, expect, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

const { store, seekToRoundMock, skipByMock, activateTabMock } = vi.hoisted(() => {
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
      connect: vi.fn(() => ({
        name: 'ai-chat',
        postMessage: vi.fn(),
        onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
        onDisconnect: { addListener: vi.fn(), removeListener: vi.fn() },
        disconnect: vi.fn(),
      })),
      sendMessage: vi.fn(() => Promise.resolve({ success: true })),
      onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
      openOptionsPage: vi.fn(),
    },
    windows: { getCurrent: vi.fn(() => Promise.resolve({ id: 1 })) },
  };
  (globalThis as Record<string, unknown>).chrome = chrome;
  return {
    store,
    seekToRoundMock: vi.fn(),
    skipByMock: vi.fn(),
    activateTabMock: vi.fn(() => Promise.resolve(true)),
  };
});

// The seek primitives have nothing to act on without a real audio element —
// what the components test is that the right one is called.
vi.mock('@/panel/lib/podcast-controller', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/panel/lib/podcast-controller')>()),
  seekToRound: seekToRoundMock,
  skipBy: skipByMock,
}));

vi.mock('@/platform/tabs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/platform/tabs')>()),
  activateTab: activateTabMock,
}));

import { PodcastCard } from '@/panel/components/panels/PodcastCard';
import { PodcastMiniPlayer } from '@/panel/components/panels/PodcastMiniPlayer';
import type { WebResult } from '@/shared/types';
import { usePodcastStore, type NowPlaying, type NlpRound, type RoundTiming } from '@/panel/stores/podcast-store';
import { useTabsStore } from '@/panel/stores/tabs-store';

const rounds = (n: number): NlpRound[] =>
  Array.from({ length: n }, (_, i) => ({
    speaker: i % 2 === 0 ? 'zh_male_dayixiansheng_v2_saturn_bigtts' : 'zh_female_mizaitongxue_v2_saturn_bigtts',
    text: `第${i + 1}句`,
    speakerLabel: i % 2 === 0 ? 'A' : 'B',
  }));

/** n rounds of 10 s each. */
const timings = (n: number): RoundTiming[] =>
  Array.from({ length: n }, (_, i) => ({ startTime: i * 10, endTime: (i + 1) * 10 }));

function seedSession(overrides: Partial<NowPlaying> = {}) {
  usePodcastStore.getState().setNowPlaying({
    originTabId: 42,
    originTabTitle: 'Origin tab',
    title: '测试播客',
    script: rounds(2),
    status: 'playing',
    ...overrides,
  });
}

/** The mirror as the controller writes it for a buffered, finished programme. */
function seedPlaying(currentTime = 5, duration = 60, playing = true) {
  usePodcastStore.getState().setHasAudio(true);
  usePodcastStore.getState().setPlayback({ playing, currentTime, duration, bufferedEnd: duration });
}

async function resetAll() {
  store.session = {};
  store.sync = {};
  store.local = {};
  seekToRoundMock.mockClear();
  skipByMock.mockClear();
  activateTabMock.mockClear();
  usePodcastStore.getState().clearNowPlaying();
  usePodcastStore.getState().resetPlayback();
  usePodcastStore.getState().setRate(1);
  await useTabsStore.getState().init();
}

describe('PodcastCard', () => {
  beforeEach(resetAll);

  it('renders nothing without an active session', () => {
    const { container } = render(<PodcastCard />);
    expect(container).toBeEmptyDOMElement();
  });

  it('while the script is written: the player head is already there, inert, with the status line', () => {
    seedSession({ title: '', script: [], status: 'generating_script' });
    const { container } = render(<PodcastCard />);
    expect(screen.getByRole('region', { name: '播客' })).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('正在生成对话脚本...');
    // One height in every state: the transport exists from the first moment…
    expect(screen.getByRole('button', { name: '播放' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '后退 15 秒' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '倍速' })).toBeDisabled();
    // …with an indeterminate bar where the progress will be.
    expect(container.querySelector('.podcast-track-busy')).toBeTruthy();
    expect(screen.getByText('0:00')).toBeTruthy();
    expect(screen.getByText('Origin tab')).toBeTruthy(); // the page title stands in until the episode is named
  });

  it('shows the player with play/pause, the times and the speakers while playing', () => {
    seedSession({ originTabTitle: '深度报道' });
    seedPlaying(5, 60);
    render(<PodcastCard />);
    expect(screen.getByRole('button', { name: '暂停' })).toBeTruthy();
    expect(screen.getByText('0:05')).toBeTruthy();
    expect(screen.getByText('-0:55')).toBeTruthy();
    // The meta line names both roles; the spoken line repeats the speaker's.
    expect(screen.getAllByText('主持人').length).toBeGreaterThan(0);
    expect(screen.getAllByText('嘉宾').length).toBeGreaterThan(0);
    expect(screen.getByText(/来自《深度报道》/)).toBeTruthy();
    expect(screen.getByRole('button', { name: '下载音频' })).toBeTruthy();
    const slider = screen.getByRole('slider', { name: '播放进度' });
    expect(slider.getAttribute('aria-valuemax')).toBe('60');
    expect(slider.getAttribute('aria-valuenow')).toBe('5');
  });

  it('a finished programme offers replay; one TTS stopped mid-way resumes instead', () => {
    seedSession({ status: 'done' });
    seedPlaying(60, 60, false);
    const { unmount } = render(<PodcastCard />);
    expect(screen.getByRole('button', { name: '重新播放' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '下载音频' })).toBeTruthy();
    unmount();

    seedSession({ status: 'done' });
    seedPlaying(20, 60, false);
    render(<PodcastCard />);
    expect(screen.getByRole('button', { name: '播放' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '重新播放' })).toBeNull();
  });

  it('error status shows the message and a retry button', () => {
    seedSession({ status: 'error', statusText: '合成失败', script: [] });
    const { container } = render(<PodcastCard />);
    expect(screen.getByRole('alert').textContent).toContain('合成失败');
    expect(screen.getByRole('button', { name: '重试' })).toBeTruthy();
    // Nothing arrived: there is nothing to control.
    expect(container.querySelector('[role="slider"]')).toBeNull();
  });

  it('an error after some audio arrived keeps the transport', () => {
    seedSession({ status: 'error', statusText: '合成失败' });
    seedPlaying(12, 60);
    render(<PodcastCard />);
    expect(screen.getByRole('alert').textContent).toContain('合成失败');
    expect(screen.getByRole('button', { name: '暂停' })).toBeTruthy();
    expect(screen.getByText('0:12')).toBeTruthy();
  });

  it('collapsed: only the spoken line; expanded: every round, the active one marked', () => {
    seedSession({ script: rounds(6) });
    seedPlaying(5, 60);
    usePodcastStore.getState().setRoundTimings(timings(6));
    render(<PodcastCard />);
    expect(screen.getByText('第1句')).toBeTruthy();
    expect(screen.queryByText('第6句')).toBeNull();
    const toggle = screen.getByRole('button', { name: '逐字稿 · 6 句' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(toggle);
    expect(screen.getByText('第6句')).toBeTruthy();
    expect(screen.getByText('第1句').closest('.podcast-row')?.getAttribute('aria-current')).toBe('true');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.getAttribute('title')).toBe('收起逐字稿');

    fireEvent.click(toggle);
    expect(screen.queryByText('第6句')).toBeNull();
  });

  it('while the model is searching the web, the status line says so instead of "generating script"', () => {
    seedSession({ title: '', script: [], status: 'generating_script', searching: true });
    render(<PodcastCard />);
    expect(screen.getByRole('status').textContent).toContain('正在联网搜索…');
  });

  it('an episode that searched shows its search trace under the expanded dialogue, and only there', () => {
    const source = { url: 'https://a.test/', title: 'A' };
    const web: WebResult = {
      steps: [
        {
          id: 'c1',
          kind: 'search',
          status: 'completed',
          action: { type: 'search', queries: ['q'] },
          sources: [source],
        },
      ],
      sources: [source],
      citations: [],
      searches: 1,
      pages: 0,
    };
    seedSession({ script: rounds(2), status: 'done', web });
    seedPlaying(5, 20, false);
    usePodcastStore.getState().setRoundTimings(timings(2));
    render(<PodcastCard />);

    // collapsed: the line being spoken, no trace
    expect(screen.getByText('第1句')).toBeTruthy();
    expect(screen.queryByText(/已联网搜索/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '逐字稿 · 2 句' }));
    expect(screen.getByText('已联网搜索 · 1 次搜索')).toBeTruthy();
    // the trace is not a round: it cannot be clicked to seek
    expect(screen.getByText('已联网搜索 · 1 次搜索').closest('button')).toBeNull();
  });

  it('clicking a round whose audio is buffered plays it from there; later rounds are inert', () => {
    seedSession({ script: rounds(6) });
    seedPlaying(5, 60);
    usePodcastStore.getState().setRoundTimings(timings(6));
    usePodcastStore.getState().setPlayback({ bufferedEnd: 25 }); // rounds 1–3 are in
    render(<PodcastCard />);
    fireEvent.click(screen.getByRole('button', { name: '逐字稿 · 6 句' }));

    const later = screen.getByText('第5句').closest('button')!;
    expect(later).toBeDisabled();
    fireEvent.click(later);
    expect(seekToRoundMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('第3句').closest('button')!);
    expect(seekToRoundMock).toHaveBeenCalledTimes(1);
    expect(seekToRoundMock).toHaveBeenCalledWith(2);
  });

  it('the rate button steps through the ladder and flags a non-default speed', () => {
    seedSession();
    seedPlaying();
    render(<PodcastCard />);
    const rate = () => screen.getByRole('button', { name: '倍速' });
    expect(rate().textContent).toBe('1×');
    expect(rate().className).not.toContain('is-fast');
    fireEvent.click(rate());
    expect(rate().textContent).toBe('1.25×');
    expect(rate().className).toContain('is-fast');
    fireEvent.click(rate());
    expect(usePodcastStore.getState().rate).toBe(1.5);
  });

  it('the skip buttons and the keyboard seek by time', () => {
    seedSession();
    seedPlaying();
    render(<PodcastCard />);
    fireEvent.click(screen.getByRole('button', { name: '后退 15 秒' }));
    expect(skipByMock).toHaveBeenLastCalledWith(-15);
    fireEvent.click(screen.getByRole('button', { name: '前进 15 秒' }));
    expect(skipByMock).toHaveBeenLastCalledWith(15);
    fireEvent.keyDown(screen.getByRole('slider', { name: '播放进度' }), { key: 'ArrowRight' });
    expect(skipByMock).toHaveBeenLastCalledWith(5);
  });

  it('while the audio is still being synthesized the status counts the rounds and the bar already moves', () => {
    seedSession({ script: rounds(4) });
    usePodcastStore.getState().setHasAudio(true);
    usePodcastStore.getState().setRoundTimings(timings(1)); // one 10 s round done
    // No duration yet (the stream is open); 12 s in, 14 s buffered.
    usePodcastStore.getState().setPlayback({ playing: true, currentTime: 12, bufferedEnd: 14 });
    const { container } = render(<PodcastCard />);
    expect(screen.getByRole('status').textContent).toContain('正在合成音频 1/4 段…');
    // Extent = 10 s × 4 rounds = 40 s → the playhead sits at 30 %.
    const slider = screen.getByRole('slider', { name: '播放进度' });
    expect(slider.getAttribute('aria-valuemax')).toBe('40');
    expect(container.querySelector<HTMLElement>('.podcast-progress-fill')!.style.width).toBe('30%');
    expect(screen.getByText('-0:28')).toBeTruthy();
    // The head is the same: audio is there to control.
    expect(screen.getByRole('button', { name: '暂停' })).toBeTruthy();
  });

  it('the selection the programme was made from is quoted on the card', () => {
    seedSession({ sourcePreview: '用户选中的一段文字' });
    seedPlaying();
    render(<PodcastCard />);
    expect(screen.getByText('用户选中的一段文字')).toBeTruthy();
  });

  it('renders nothing on a NON-origin tab (background playback)', async () => {
    seedSession();
    await useTabsStore.getState().switchToTab(7);
    const { container } = render(<PodcastCard />);
    expect(container).toBeEmptyDOMElement();
  });

  it('close button clears the session (full stop)', async () => {
    seedSession();
    render(<PodcastCard />);
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    await vi.waitFor(() => expect(usePodcastStore.getState().nowPlaying).toBeNull());
  });
});

describe('PodcastMiniPlayer', () => {
  beforeEach(resetAll);

  it('renders nothing without a session and on the origin tab', () => {
    const { container } = render(<PodcastMiniPlayer />);
    expect(container).toBeEmptyDOMElement();

    seedSession();
    const { container: originContainer } = render(<PodcastMiniPlayer />);
    expect(originContainer).toBeEmptyDOMElement(); // the card covers the origin tab
  });

  it('appears on other tabs with the session title and a close button', async () => {
    seedSession();
    seedPlaying(5, 60);
    await useTabsStore.getState().switchToTab(7);
    render(<PodcastMiniPlayer />);
    expect(screen.getByRole('region', { name: '播客' })).toBeTruthy();
    expect(screen.getByText('测试播客')).toBeTruthy();
    expect(screen.getByText('-0:55')).toBeTruthy(); // the time left
    expect(screen.getByRole('button', { name: '暂停' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '关闭' })).toBeTruthy();
  });

  it('its title area goes back to the source tab', async () => {
    seedSession();
    await useTabsStore.getState().switchToTab(7);
    render(<PodcastMiniPlayer />);
    fireEvent.click(screen.getByTitle('回到源标签页'));
    expect(activateTabMock).toHaveBeenCalledWith(42);
  });

  it('a finished programme offers replay in the mini-player too', async () => {
    seedSession({ status: 'done' });
    seedPlaying(60, 60, false);
    await useTabsStore.getState().switchToTab(7);
    render(<PodcastMiniPlayer />);
    expect(screen.getByRole('button', { name: '重新播放' })).toBeTruthy();
  });

  it('shows the generating state while there is no audio yet', async () => {
    seedSession({ title: '', script: [], status: 'generating_audio' });
    await useTabsStore.getState().switchToTab(7);
    render(<PodcastMiniPlayer />);
    expect(screen.getByText('正在生成播客…')).toBeTruthy(); // podcast.miniGenerating
    expect(screen.getByRole('button', { name: '正在生成播客…' })).toHaveAttribute('aria-disabled', 'true');
    expect(document.querySelector('.podcast-mini-busy')).toBeTruthy(); // an equaliser, not an empty disc
  });

  it('survives further tab switches (window-global)', async () => {
    seedSession();
    await useTabsStore.getState().switchToTab(7);
    const { unmount } = render(<PodcastMiniPlayer />);
    await useTabsStore.getState().switchToTab(9);
    // Re-render cycle: unmount + mount again (as a tab switch re-renders the panel)
    unmount();
    render(<PodcastMiniPlayer />);
    expect(screen.getByText('测试播客')).toBeTruthy();
    expect(usePodcastStore.getState().nowPlaying?.originTabId).toBe(42);
  });
});
