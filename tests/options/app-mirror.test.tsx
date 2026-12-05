/**
 * options App — the storage mirror: a setting changed elsewhere (another
 * options tab, the panel) lands in the form state, and is never written back.
 *
 * The case that brought this file: a text key REMOVED elsewhere arrives as
 * `undefined`. A field that holds `undefined` turns its input uncontrolled
 * and throws on the next `.trim()` — the podcast's "Custom voice ID…" entry
 * removes the role's key the moment it is chosen, and the page crashed right
 * there in a real browser (the sections' own tests render no App, so only
 * this mirror could show it).
 */
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { act, render, waitFor } from '@testing-library/react';
import { createChromeMock } from '../helpers/chrome-mock.js';

const { chrome, store } = createChromeMock();
vi.stubGlobal('chrome', chrome);

vi.mock('@/shared/download', () => ({ downloadFile: vi.fn() }));
vi.mock('@/shared/tts-cache', () => ({ estimateTtsCacheBytes: vi.fn(), clearTtsCache: vi.fn() }));

import App from '@/options/App';
import { useSettingsStore } from '@/options/settings-store';
import { setLanguage } from '@/shared/i18n.js';

const mounted = () => render(<App />);

beforeEach(() => {
  for (const area of ['sync', 'local', 'session'] as const) {
    for (const k of Object.keys(store[area])) delete store[area][k];
  }
  useSettingsStore.setState(useSettingsStore.getInitialState(), true);
  setLanguage('zh');
  vi.mocked(chrome.runtime.sendMessage).mockReset();
  vi.mocked(chrome.runtime.sendMessage).mockResolvedValue({ success: true, models: [] } as never);
  document.documentElement.removeAttribute('data-theme-name');
});

describe('options App — the storage mirror', () => {
  it('lands a change made elsewhere in the form, and does not write it back', async () => {
    mounted();
    await waitFor(() => expect(useSettingsStore.getState().loaded).toBe(true));

    // The async form of act: with a SYNCHRONOUS act() here, the next
    // render() in the file commits nothing (React 19's act queue).
    await act(async () => {
      chrome.storage.sync.set({ modelName: 'changed-elsewhere' });
    });

    await waitFor(() => expect(useSettingsStore.getState().modelName).toBe('changed-elsewhere'));
    // one storage event: the mirror itself wrote nothing
    expect(Object.keys(store.sync).filter((k) => k === 'modelName')).toHaveLength(1);
  });

  it('a text key REMOVED elsewhere becomes an empty string — never undefined', async () => {
    store.sync.podcastGuestVoice = 'zh_female_zhixingnv_uranus_bigtts';
    store.local.apiKey = 'sk-live';
    mounted();
    await waitFor(() =>
      expect(useSettingsStore.getState().podcastGuestVoice).toBe('zh_female_zhixingnv_uranus_bigtts')
    );

    // another options tab picks the default voice (the key goes), and clears the API Key
    await act(async () => {
      chrome.storage.sync.remove('podcastGuestVoice');
      chrome.storage.local.remove('apiKey');
    });

    await waitFor(() => expect(useSettingsStore.getState().podcastGuestVoice).toBe(''));
    await waitFor(() => expect(useSettingsStore.getState().apiKey).toBe(''));
    expect(typeof useSettingsStore.getState().podcastGuestVoice).toBe('string');
    expect(typeof useSettingsStore.getState().apiKey).toBe('string');
  });
});
