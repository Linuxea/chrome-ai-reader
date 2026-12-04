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
  it('has only the resource id: the podcast shares the speech API Key and needs no proxy settings', async () => {
    render(<PodcastSection />);

    const resourceId = screen.getByLabelText(t('settings.podcast.resourceId'), { exact: false });
    fireEvent.change(resourceId, { target: { value: 'volc.service_type.custom' } });
    fireEvent.blur(resourceId);
    await waitFor(() => expect(store.sync.podcastResourceId).toBe('volc.service_type.custom'));

    // nothing else to configure: no credentials of its own, no direct-mode switch
    expect(document.querySelectorAll('input')).toHaveLength(1);
    expect(screen.queryByText(/App ID/)).toBeNull();
    expect(screen.queryByText(/Access Token/)).toBeNull();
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
