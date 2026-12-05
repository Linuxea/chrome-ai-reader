/**
 * Phase-2 sections — RTL coverage: appearance (theme/language live
 * switch), TTS fields + cache, composer-tools ordering, quick-command
 * CRUD validation, usage table, and the import round trip.
 */
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { createChromeMock } from '../helpers/chrome-mock.js';

const { chrome, store } = createChromeMock();
vi.stubGlobal('chrome', chrome);

const { downloadFile } = vi.hoisted(() => ({ downloadFile: vi.fn() }));
vi.mock('@/shared/download', () => ({ downloadFile }));

const { estimateTtsCacheBytesMock, clearTtsCacheMock } = vi.hoisted(() => ({
  estimateTtsCacheBytesMock: vi.fn(),
  clearTtsCacheMock: vi.fn(),
}));
vi.mock('@/shared/tts-cache', () => ({
  estimateTtsCacheBytes: estimateTtsCacheBytesMock,
  clearTtsCache: clearTtsCacheMock,
}));

import { setLanguage, t } from '@/shared/i18n.js';
import { SYNC_MAX_ITEM_BYTES, syncItemBytes } from '@/platform/settings';
import { PODCAST_PREVIEW_SAMPLES } from '@/shared/podcast-voices';
import { useSettingsStore } from '@/options/settings-store';
import { AppearanceSection } from '@/options/sections/AppearanceSection';
import { TtsSection } from '@/options/sections/TtsSection';
import { PodcastSection } from '@/options/sections/PodcastSection';
import { SuggestSection } from '@/options/sections/SuggestSection';
import { ComposerToolsSection } from '@/options/sections/ComposerToolsSection';
import { QuickCommandsSection } from '@/options/sections/QuickCommandsSection';
import { UsageSection } from '@/options/sections/UsageSection';
import { DataSection } from '@/options/sections/DataSection';

const clearStorage = () => {
  for (const area of ['sync', 'local', 'session'] as const) {
    for (const k of Object.keys(store[area])) delete store[area][k];
  }
};

beforeEach(() => {
  clearStorage();
  useSettingsStore.setState(useSettingsStore.getInitialState(), true);
  setLanguage('zh');
  vi.mocked(chrome.runtime.sendMessage).mockReset();
  vi.mocked(chrome.runtime.sendMessage).mockResolvedValue({ success: true, models: ['m1'] } as never);
  downloadFile.mockClear();
  document.documentElement.removeAttribute('data-theme-name');
});

describe('AppearanceSection', () => {
  it('selects a theme card: writes storage + applies the html attribute', async () => {
    render(<AppearanceSection />);
    fireEvent.click(screen.getByText(t('settings.theme.ocean')));

    await waitFor(() => expect(store.sync.themeName).toBe('ocean'));
    expect(document.documentElement.getAttribute('data-theme-name')).toBe('ocean');
    expect(useSettingsStore.getState().themeName).toBe('ocean');
  });

  it('switching the UI language persists it and re-renders the labels', async () => {
    render(<AppearanceSection />);
    const zhTitle = t('settings.language');
    expect(screen.getByText(zhTitle, { exact: false })).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(t('settings.language'), { exact: false }), {
      target: { value: 'en' },
    });

    await waitFor(() => expect(store.sync.language).toBe('en'));
    // the store's lang bump re-renders the section → English labels
    await waitFor(() => expect(screen.queryByText(zhTitle, { exact: false })).not.toBeInTheDocument());
    expect(useSettingsStore.getState().lang).toBe('en');
    setLanguage('zh'); // restore for other tests in this file
  });
});

describe('TtsSection', () => {
  it('persists the API Key on blur (empty → remove), as a secret in local storage', async () => {
    store.local.speechApiKey = 'old-key';
    render(<TtsSection />);

    const apiKey = screen.getByLabelText(t('settings.tts.apiKey'), { exact: false });
    fireEvent.change(apiKey, { target: { value: 'key-1' } });
    fireEvent.blur(apiKey);
    await waitFor(() => expect(store.local.speechApiKey).toBe('key-1'));
    expect(store.sync.speechApiKey).toBeUndefined();

    fireEvent.change(apiKey, { target: { value: '' } });
    fireEvent.blur(apiKey);
    await waitFor(() => expect(store.local.speechApiKey).toBeUndefined());
  });

  it('persists the voice id, and shows the default voice as the placeholder', async () => {
    render(<TtsSection />);

    const voice = screen.getByLabelText(t('settings.tts.voice'), { exact: false });
    expect(voice).toHaveAttribute('placeholder', 'ICL_uranus_female_zh_wumeikeren_tob_v3');
    fireEvent.change(voice, { target: { value: 'my_voice' } });
    fireEvent.blur(voice);
    await waitFor(() => expect(store.sync.ttsVoice).toBe('my_voice'));
  });

  it('toggles write immediately', async () => {
    render(<TtsSection />);
    const row = screen.getByText(t('settings.tts.autoPlay')).closest('.toggle-row')!;
    fireEvent.click(row.querySelector('input[type="checkbox"]')!);
    await waitFor(() => expect(store.sync.ttsAutoPlay).toBe(true));
  });

  it('shows the cache size and clears the cache', async () => {
    estimateTtsCacheBytesMock.mockResolvedValue(1024 * 1024);
    clearTtsCacheMock.mockResolvedValue(undefined);

    render(<TtsSection />);
    await waitFor(() => expect(screen.getByText('1.0 MB')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: t('settings.tts.cache.clear') }));
    await waitFor(() =>
      expect(useSettingsStore.getState().status?.type).toBe('success'),
    );
    expect(clearTtsCacheMock).toHaveBeenCalled();
  });
});

describe('PodcastSection', () => {
  const HOST = 'zh_male_dayixiansheng_v2_saturn_bigtts'; // the default host
  const GUEST = 'zh_female_mizaitongxue_v2_saturn_bigtts'; // the default guest
  /** The pickers' "Custom voice ID…" entry. */
  const CUSTOM = '__custom__';
  const hostSelect = () => screen.getByLabelText(t('settings.podcast.hostVoice')) as HTMLSelectElement;
  const guestSelect = () => screen.getByLabelText(t('settings.podcast.guestVoice')) as HTMLSelectElement;
  const option = (select: HTMLSelectElement, id: string) =>
    select.querySelector(`option[value="${id}"]`) as HTMLOptionElement;
  const optionIds = (select: HTMLSelectElement) =>
    Array.from(select.querySelectorAll('option')).map((o) => (o as HTMLOptionElement).value);

  it('has no field of its own for credentials or endpoints: the speech API Key is the TTS card’s, the resource id is a constant', () => {
    render(<PodcastSection />);

    const labels = Array.from(document.querySelectorAll('.field-label')).map((el) => el.textContent ?? '');
    expect(labels.some((label) => /Resource ID|App ID|Access Token|API Key/.test(label)), labels.join(' | ')).toBe(false);
    // …and what it does have: the two pickers
    expect(hostSelect()).toBeInTheDocument();
    expect(guestSelect()).toBeInTheDocument();
  });

  it('shows the default pair selected and stores nothing until a voice is picked', () => {
    render(<PodcastSection />);

    expect(hostSelect().value).toBe(HOST);
    expect(guestSelect().value).toBe(GUEST);
    expect(store.sync.podcastHostVoice).toBeUndefined();
    expect(store.sync.podcastGuestVoice).toBeUndefined();
    // both defaults are in the list, marked as such, and listed by group
    expect(option(hostSelect(), HOST).textContent).toContain(t('settings.podcast.voice.default'));
    expect(hostSelect().querySelector('optgroup')!.label).toBe(t('settings.podcast.group.podcast'));
    // no custom-id field until it is asked for
    expect(screen.queryByLabelText(t('settings.podcast.voice.customId'), { exact: false })).toBeNull();
  });

  it('picking a voice writes it at once, the other role cannot pick the same one, the default removes the key', async () => {
    render(<PodcastSection />);
    const picked = 'zh_male_shenyeboke_uranus_bigtts';

    expect(option(hostSelect(), GUEST).disabled).toBe(true); // the guest has it
    fireEvent.change(hostSelect(), { target: { value: picked } });
    await waitFor(() => expect(store.sync.podcastHostVoice).toBe(picked));
    expect(hostSelect().value).toBe(picked);
    expect(option(guestSelect(), picked).disabled).toBe(true); // now the host has it
    expect(option(guestSelect(), GUEST).disabled).toBe(false);

    fireEvent.change(hostSelect(), { target: { value: HOST } }); // back to the default
    await waitFor(() => expect(store.sync.podcastHostVoice).toBeUndefined());
    expect(hostSelect().value).toBe(HOST);
  });

  it('a ready-made pair sets both roles at once', async () => {
    render(<PodcastSection />);

    fireEvent.click(screen.getByRole('button', { name: t('settings.podcast.preset.liufei') }));
    await waitFor(() => expect(store.sync.podcastHostVoice).toBe('zh_male_liufei_v2_saturn_bigtts'));
    expect(store.sync.podcastGuestVoice).toBe('zh_male_xiaolei_v2_saturn_bigtts');

    fireEvent.click(screen.getByRole('button', { name: t('settings.podcast.preset.default') }));
    await waitFor(() => expect(store.sync.podcastHostVoice).toBeUndefined());
    expect(store.sync.podcastGuestVoice).toBeUndefined();
  });

  it('the search box is a tool, not a setting: it narrows both lists by name or id, says how many match, and stores nothing', () => {
    render(<PodcastSection />);
    const search = screen.getByLabelText(t('settings.podcast.voice.search'));

    // a search affordance from the start: magnifier, no label line, and a hint that says what it does
    expect(document.querySelector('.field-search-icon')).toBeInTheDocument();
    expect(search).toHaveAttribute('placeholder', t('settings.podcast.voice.search.ph'));
    expect(screen.getByText(t('settings.podcast.voice.search.hint'))).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: t('settings.podcast.voice.search.clear') })).toBeNull();

    fireEvent.change(search, { target: { value: 'shenyeboke' } });
    expect(optionIds(hostSelect())).toEqual([HOST, 'zh_male_shenyeboke_uranus_bigtts', CUSTOM]);
    expect(optionIds(guestSelect())).toEqual([GUEST, 'zh_male_shenyeboke_uranus_bigtts', CUSTOM]);
    expect(screen.getByText(t('settings.podcast.voice.search.count', { n: 1 }))).toBeInTheDocument();

    fireEvent.change(search, { target: { value: '儒雅' } });
    expect(optionIds(hostSelect())).toEqual([HOST, 'zh_male_ruyaqingnian_uranus_bigtts', 'zh_male_ruyayichen_uranus_bigtts', CUSTOM]);
    expect(screen.getByText(t('settings.podcast.voice.search.count', { n: 2 }))).toBeInTheDocument();

    // nothing matches: the selected voice stays listed (the picker never shows blank) and the search says so
    fireEvent.change(search, { target: { value: 'zzz-no-such-voice' } });
    expect(optionIds(hostSelect())).toEqual([HOST, CUSTOM]);
    expect(screen.getByText(t('settings.podcast.voice.search.none'))).toBeInTheDocument();

    // the clear button restores everything
    fireEvent.click(screen.getByRole('button', { name: t('settings.podcast.voice.search.clear') }));
    expect(search).toHaveValue('');
    expect(optionIds(hostSelect())).toHaveLength(112);
    expect(screen.getByText(t('settings.podcast.voice.search.hint'))).toBeInTheDocument();

    // nothing of the search ever reached storage
    expect(store.sync).toEqual({});
  });

  it('"Custom voice ID…" opens a field: the pick is dropped at once, an id persists, empty closes it', async () => {
    render(<PodcastSection />);
    const customField = () =>
      screen.getByLabelText(`${t('settings.podcast.hostVoice')} · ${t('settings.podcast.voice.customId')}`) as HTMLInputElement;

    fireEvent.change(hostSelect(), { target: { value: 'zh_male_shenyeboke_uranus_bigtts' } });
    await waitFor(() => expect(store.sync.podcastHostVoice).toBe('zh_male_shenyeboke_uranus_bigtts'));

    fireEvent.change(hostSelect(), { target: { value: CUSTOM } });
    await waitFor(() => expect(store.sync.podcastHostVoice).toBeUndefined()); // on the default voice until an id is typed
    expect(hostSelect().value).toBe(CUSTOM);
    expect(customField().value).toBe('');
    expect(document.activeElement).toBe(customField());

    fireEvent.change(customField(), { target: { value: 'S_my_clone' } });
    fireEvent.blur(customField());
    await waitFor(() => expect(store.sync.podcastHostVoice).toBe('S_my_clone'));
    expect(hostSelect().value).toBe(CUSTOM); // a stored custom id keeps the picker on "custom"
    // the guest cannot pick it by id — it is not listed — and the preview is the only check
    expect(option(guestSelect(), 'S_my_clone')).toBeNull();

    fireEvent.change(customField(), { target: { value: '  ' } });
    fireEvent.blur(customField());
    await waitFor(() => expect(store.sync.podcastHostVoice).toBeUndefined());
    expect(hostSelect().value).toBe(HOST);
    expect(screen.queryByLabelText(t('settings.podcast.voice.customId'), { exact: false })).toBeNull();
  });

  it('the preview asks the worker for the selected sample with the pair as it stands', async () => {
    render(<PodcastSection />);
    fireEvent.change(guestSelect(), { target: { value: 'zh_female_zhixingnv_uranus_bigtts' } });
    await waitFor(() => expect(store.sync.podcastGuestVoice).toBe('zh_female_zhixingnv_uranus_bigtts'));
    fireEvent.change(screen.getByLabelText(t('settings.podcast.preview.sample')), { target: { value: 'casual' } });

    // a voice the podcast refuses: the worker names the fix, the page shows it
    vi.mocked(chrome.runtime.sendMessage).mockResolvedValueOnce({ success: false, errorKey: 'podcast.voiceUnavailable' } as never);
    fireEvent.click(screen.getByRole('button', { name: t('settings.podcast.preview') }));

    await waitFor(() => expect(useSettingsStore.getState().status?.message).toBe(t('podcast.voiceUnavailable')));
    const casual = PODCAST_PREVIEW_SAMPLES.find((sample) => sample.id === 'casual')!;
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({
      action: 'previewPodcast',
      nlpTexts: [
        { speaker: HOST, text: casual.lines[0][1] },
        { speaker: 'zh_female_zhixingnv_uranus_bigtts', text: casual.lines[1][1] },
      ],
    });
    expect(useSettingsStore.getState().status?.type).toBe('error');
    // nothing was played, and the button is back to "preview"
    expect(screen.getByRole('button', { name: t('settings.podcast.preview') })).toBeInTheDocument();
  });

  it('a successful preview plays the mp3; the button stops it and releases the clip', async () => {
    const played: string[] = [];
    class FakeAudio {
      onended: (() => void) | null = null;
      paused = true;
      constructor(public src: string) {}
      play() { played.push(this.src); this.paused = false; return Promise.resolve(); }
      pause() { this.paused = true; }
    }
    // Swapped in by hand and put back: vi.unstubAllGlobals() would also drop
    // this file's chrome mock.
    const realAudio = globalThis.Audio;
    const createObjectURL = vi.fn(() => 'blob:preview');
    const revokeObjectURL = vi.fn();
    globalThis.Audio = FakeAudio as unknown as typeof Audio;
    (URL as unknown as Record<string, unknown>).createObjectURL = createObjectURL;
    (URL as unknown as Record<string, unknown>).revokeObjectURL = revokeObjectURL;
    try {
      render(<PodcastSection />);
      vi.mocked(chrome.runtime.sendMessage).mockResolvedValueOnce({ success: true, audio: btoa('mp3-bytes') } as never);

      fireEvent.click(screen.getByRole('button', { name: t('settings.podcast.preview') }));
      await waitFor(() =>
        expect(screen.getByRole('button', { name: t('settings.podcast.preview.stop') })).toBeInTheDocument()
      );
      expect(played).toEqual(['blob:preview']);
      expect(createObjectURL).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole('button', { name: t('settings.podcast.preview.stop') }));
      expect(screen.getByRole('button', { name: t('settings.podcast.preview') })).toBeInTheDocument();
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:preview');
    } finally {
      globalThis.Audio = realAudio;
      delete (URL as unknown as Record<string, unknown>).createObjectURL;
      delete (URL as unknown as Record<string, unknown>).revokeObjectURL;
    }
  });
});

describe('SuggestSection', () => {
  it('toggles suggest questions', async () => {
    render(<SuggestSection />);
    const row = screen.getByText(t('settings.suggest.toggle')).closest('.toggle-row')!;
    fireEvent.click(row.querySelector('input[type="checkbox"]')!);
    await waitFor(() => expect(store.sync.suggestQuestions).toBe(false));
  });
});

describe('ComposerToolsSection', () => {
  it('defaults to all tools shown; unchecking keeps COMPOSER_TOOL_IDS order', async () => {
    render(<ComposerToolsSection />);

    const row = screen.getByText(t('sidebar.visionCaptureFull')).closest('.toggle-row')!;
    fireEvent.click(row.querySelector('input[type="checkbox"]')!); // uncheck captureFull

    await waitFor(() =>
      expect(useSettingsStore.getState().composerTools).toEqual(['capture', 'upload', 'tabs']),
    );
    await waitFor(() => expect(store.sync.composerTools).toEqual(['capture', 'upload', 'tabs']));

    // re-check: order follows the tool table, not click order
    fireEvent.click(row.querySelector('input[type="checkbox"]')!);
    await waitFor(() =>
      expect(useSettingsStore.getState().composerTools).toEqual([
        'capture', 'captureFull', 'upload', 'tabs',
      ]),
    );
  });

  it('allows emptying the bar completely (everything in the "+" menu)', async () => {
    render(<ComposerToolsSection />);
    for (const label of [
      t('sidebar.visionCapture'),
      t('sidebar.visionCaptureFull'),
      t('sidebar.uploadImage'),
      t('sidebar.attachTabs'),
    ]) {
      fireEvent.click(screen.getByText(label).closest('.toggle-row')!.querySelector('input')!);
    }
    await waitFor(() => expect(store.sync.composerTools).toEqual([]));
  });
});

describe('QuickCommandsSection', () => {
  it('starts empty, creates a valid command, blocks invalid ones', async () => {
    render(<QuickCommandsSection />);
    expect(screen.getByText(t('settings.commands.empty'))).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: t('settings.commands.add') }));
    const name = screen.getByPlaceholderText(t('settings.commands.name.ph'));
    const prompt = screen.getByPlaceholderText(t('settings.commands.prompt.ph'));

    // invalid: name with a space
    fireEvent.change(name, { target: { value: 'sum marize' } });
    fireEvent.change(prompt, { target: { value: 'Summarize the page' } });
    fireEvent.click(screen.getByRole('button', { name: t('settings.commands.save') }));
    expect(useSettingsStore.getState().status?.message).toBe(t('status.commandInvalid'));

    // valid
    fireEvent.change(name, { target: { value: 'summary' } });
    fireEvent.click(screen.getByRole('button', { name: t('settings.commands.save') }));
    await waitFor(() => expect(store.sync.quickCommands).toEqual([
      { name: 'summary', prompt: 'Summarize the page' },
    ]));
    expect(screen.getByText('/summary')).toBeInTheDocument();
  });

  it('blocks duplicate names and deletes commands', async () => {
    store.sync.quickCommands = [{ name: 'a', prompt: 'p1' }];
    render(<QuickCommandsSection />);
    expect(await screen.findByText('/a')).toBeInTheDocument(); // the list is read asynchronously

    fireEvent.click(screen.getByRole('button', { name: t('settings.commands.add') }));
    fireEvent.change(screen.getByPlaceholderText(t('settings.commands.name.ph')), {
      target: { value: 'a' },
    });
    fireEvent.change(screen.getByPlaceholderText(t('settings.commands.prompt.ph')), {
      target: { value: 'p2' },
    });
    fireEvent.click(screen.getByRole('button', { name: t('settings.commands.save') }));
    expect(useSettingsStore.getState().status?.message).toBe(t('status.commandDuplicate'));

    fireEvent.click(screen.getByRole('button', { name: t('settings.commands.delete') }));
    expect(await screen.findByText(t('settings.commands.empty'))).toBeInTheDocument();
    expect(store.sync.quickCommands).toBeUndefined();
  });

  it('edits an existing command', async () => {
    store.sync.quickCommands = [{ name: 'a', prompt: 'p1' }];
    render(<QuickCommandsSection />);
    expect(await screen.findByText('/a')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: t('settings.commands.edit') }));
    fireEvent.change(screen.getByPlaceholderText(t('settings.commands.prompt.ph')), {
      target: { value: 'updated' },
    });
    fireEvent.click(screen.getByRole('button', { name: t('settings.commands.save') }));

    await waitFor(() =>
      expect(store.sync.quickCommands).toEqual([{ name: 'a', prompt: 'updated' }]),
    );
  });

  it('follows external rewrites of the list (import path)', async () => {
    render(<QuickCommandsSection />);
    expect(screen.getByText(t('settings.commands.empty'))).toBeInTheDocument();

    chrome.storage.sync.set({
      quickCommands: [{ name: 'imported', prompt: 'p' }],
    });

    await waitFor(() => expect(screen.getByText('/imported')).toBeInTheDocument());
  });

  it("refuses a list over sync's per-item limit and writes nothing", async () => {
    render(<QuickCommandsSection />);
    fireEvent.click(screen.getByRole('button', { name: t('settings.commands.add') }));
    fireEvent.change(screen.getByPlaceholderText(t('settings.commands.name.ph')), {
      target: { value: 'big' },
    });
    const prompt = 'x'.repeat(9000);
    fireEvent.change(screen.getByPlaceholderText(t('settings.commands.prompt.ph')), {
      target: { value: prompt },
    });
    fireEvent.click(screen.getByRole('button', { name: t('settings.commands.save') }));

    expect(useSettingsStore.getState().status).toMatchObject({
      type: 'error',
      message: t('status.commandTooLarge', {
        bytes: syncItemBytes('quickCommands', [{ name: 'big', prompt }]),
        max: SYNC_MAX_ITEM_BYTES,
      }),
    });
    expect(store.sync.quickCommands).toBeUndefined();
    // the editor stays open — the draft is not lost
    expect(screen.getByPlaceholderText(t('settings.commands.prompt.ph'))).toHaveValue(prompt);
  });

  it('lists a legacy local copy that could not be moved, says so, and retires it once the list fits', async () => {
    const big = [{ name: 'big', prompt: 'x'.repeat(9000) }];
    store.local.quickCommands = big;
    render(<QuickCommandsSection />);

    expect(await screen.findByText('/big')).toBeInTheDocument();
    expect(
      screen.getByText(
        t('settings.commands.tooLargeHint', {
          bytes: syncItemBytes('quickCommands', big),
          max: SYNC_MAX_ITEM_BYTES,
        }),
      ),
    ).toBeInTheDocument();

    // trimming it under the limit saves to sync and clears the old copy
    fireEvent.click(screen.getByRole('button', { name: t('settings.commands.edit') }));
    fireEvent.change(screen.getByPlaceholderText(t('settings.commands.prompt.ph')), {
      target: { value: 'short' },
    });
    fireEvent.click(screen.getByRole('button', { name: t('settings.commands.save') }));

    await waitFor(() => expect(store.sync.quickCommands).toEqual([{ name: 'big', prompt: 'short' }]));
    await waitFor(() => expect(store.local.quickCommands).toBeUndefined());
    expect(screen.queryByText(/还没有同步/)).toBeNull();
  });
});

describe('UsageSection', () => {
  it('renders per-model rows and the total', async () => {
    const { USAGE_KEY, dayKey } = await import('@/shared/usage-stats');
    const today = dayKey();
    store.local[USAGE_KEY] = {
      [today]: {
        'model-a': { requests: 2, inputTokens: 10, outputTokens: 5 },
        'model-b': { requests: 1, inputTokens: 4, outputTokens: 6 },
      },
    };
    render(<UsageSection />);

    await waitFor(() => expect(screen.getByText('model-a')).toBeInTheDocument());
    expect(screen.getByText('model-b')).toBeInTheDocument();
    expect(screen.getByText(t('settings.usage.total'))).toBeInTheDocument();
  });

  it('shows the empty state and clears statistics after confirm', async () => {
    const { USAGE_KEY, dayKey } = await import('@/shared/usage-stats');
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<UsageSection />);

    await waitFor(() => expect(screen.getByText(t('settings.usage.empty'))).toBeInTheDocument());
    store.local[USAGE_KEY] = {
      [dayKey()]: { m: { requests: 1, inputTokens: 1, outputTokens: 1 } },
    };
    fireEvent.change(screen.getByDisplayValue(t('settings.usage.week')), { target: { value: '7' } });

    fireEvent.click(screen.getByRole('button', { name: t('settings.usage.clear') }));
    await waitFor(() => expect(store.local[USAGE_KEY]).toBeUndefined());
    expect(confirmSpy).toHaveBeenCalled();
    confirmSpy.mockRestore();
  });
});

describe('DataSection', () => {
  it('exports the current settings (secrets redacted by default)', async () => {
    store.sync.apiBase = 'https://x';
    store.local.apiKey = 'sk-live';
    render(<DataSection />);

    fireEvent.click(screen.getByRole('button', { name: t('settings.data.export') }));
    await waitFor(() => expect(downloadFile).toHaveBeenCalled());

    const payload = JSON.parse(downloadFile.mock.calls[0][0] as string);
    expect(payload.version).toBe(1);
    expect(payload.apiBase).toBe('https://x');
    expect(payload.apiKey).toBeUndefined(); // redacted
  });

  it('imports a backup: applies values, replaces commands, keeps absent secrets', async () => {
    store.local.apiKey = 'sk-keep';
    store.sync.apiBase = 'https://old';
    store.sync.quickCommandsBackup = undefined;
    store.local.quickCommands = [{ name: 'legacy', prompt: 'p' }];
    render(<DataSection />);

    const file = new File(
      [
        JSON.stringify({
          version: 1,
          apiKey: 'sk-new',
          webSearch: false,
          quickCommands: [{ name: 'sum', prompt: 'Summarize' }],
        }),
      ],
      'backup.json',
      { type: 'application/json' },
    );
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => expect(useSettingsStore.getState().status?.type).toBe('success'));
    expect(store.local.apiKey).toBe('sk-new');
    expect(store.sync.apiBase).toBeUndefined(); // absent non-secret → removed
    expect(store.sync.webSearch).toBe(false);
    expect(store.sync.quickCommands).toEqual([{ name: 'sum', prompt: 'Summarize' }]);
    expect(store.local.quickCommands).toBeUndefined(); // the legacy copy went with the write
    // the visible form follows storage
    expect(useSettingsStore.getState().webSearch).toBe(false);
    expect(useSettingsStore.getState().apiKey).toBe('sk-new');
  });

  it('exports quick commands with the settings', async () => {
    store.sync.quickCommands = [{ name: 'sum', prompt: 'Summarize' }];
    render(<DataSection />);

    fireEvent.click(screen.getByRole('button', { name: t('settings.data.export') }));
    await waitFor(() => expect(downloadFile).toHaveBeenCalled());

    expect(JSON.parse(downloadFile.mock.calls[0][0] as string).quickCommands).toEqual([
      { name: 'sum', prompt: 'Summarize' },
    ]);
  });

  it("refuses a backup whose quick commands are over sync's limit, before writing anything", async () => {
    store.sync.apiBase = 'https://old';
    render(<DataSection />);

    const prompt = 'x'.repeat(9000);
    const file = new File(
      [
        JSON.stringify({
          version: 1,
          apiBase: 'https://new',
          quickCommands: [{ name: 'big', prompt }],
        }),
      ],
      'backup.json',
      { type: 'application/json' },
    );
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => expect(useSettingsStore.getState().status?.type).toBe('error'));
    expect(useSettingsStore.getState().status?.message).toBe(
      t('status.commandTooLarge', {
        bytes: syncItemBytes('quickCommands', [{ name: 'big', prompt }]),
        max: SYNC_MAX_ITEM_BYTES,
      }),
    );
    expect(store.sync.apiBase).toBe('https://old'); // nothing was applied
    expect(store.sync.quickCommands).toBeUndefined();
  });

  it('rejects files without a version marker', async () => {
    render(<DataSection />);
    const file = new File([JSON.stringify({ apiKey: 'x' })], 'bad.json', {
      type: 'application/json',
    });
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() =>
      expect(useSettingsStore.getState().status?.message).toBe(t('status.invalidFile')),
    );
  });
});
