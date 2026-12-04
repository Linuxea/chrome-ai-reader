/**
 * Tests for platform/settings.ts — area routing (secrets → local,
 * quickCommands → sync with a legacy local copy), defaults, the startup
 * migrations, and change subscription.
 */
import { vi, describe, it, expect, beforeEach } from 'vitest';

const store: Record<'sync' | 'local', Record<string, unknown>> = { sync: {}, local: {} };
const listeners = new Set<(changes: Record<string, { newValue?: unknown }>, area: string) => void>();

function area(name: 'sync' | 'local') {
  return {
    get: vi.fn(async (keys: string[]) => {
      const out: Record<string, unknown> = {};
      for (const k of keys) if (store[name][k] !== undefined) out[k] = store[name][k];
      return out;
    }),
    set: vi.fn(async (items: Record<string, unknown>) => {
      Object.assign(store[name], items);
      const changes = Object.fromEntries(Object.entries(items).map(([k, v]) => [k, { newValue: v }]));
      listeners.forEach((l) => l(changes, name));
    }),
    remove: vi.fn(async (keys: string[] | string) => {
      for (const k of Array.isArray(keys) ? keys : [keys]) delete store[name][k];
    }),
  };
}

vi.stubGlobal('chrome', {
  storage: {
    sync: area('sync'),
    local: area('local'),
    onChanged: { addListener: (l: never) => listeners.add(l), removeListener: (l: never) => listeners.delete(l) },
  },
});

import {
  readSettings, readStoredSettings, writeSettings, removeSettings, migrateSecretsToLocal, onSettingsChange, DEFAULT_API_BASE,
  migrateQuickCommandsToSync, syncItemBytes, SYNC_MAX_ITEM_BYTES,
} from '../../src/platform/settings';

beforeEach(() => {
  store.sync = {};
  store.local = {};
  listeners.clear();
});

describe('platform/settings', () => {
  it('writes secrets to local (and clears them from sync), other settings to sync', async () => {
    store.sync.apiKey = 'old';
    await writeSettings({ apiKey: 'sk-new', modelName: 'm', speechApiKey: 'tts' });
    expect(store.local).toEqual({ apiKey: 'sk-new', speechApiKey: 'tts' });
    expect(store.sync).toEqual({ modelName: 'm' });
  });

  it('reads secrets from local, falling back to sync for not-yet-migrated values', async () => {
    store.local.apiKey = 'sk-local';
    store.sync.speechApiKey = 'tts-legacy';
    const s = await readSettings(['apiKey', 'speechApiKey']);
    expect(s).toEqual({ apiKey: 'sk-local', speechApiKey: 'tts-legacy' });
  });

  it('applies defaults on read, but readStoredSettings shows only what is stored', async () => {
    store.sync.apiBase = '';
    expect((await readSettings(['apiBase', 'suggestQuestions'])).apiBase).toBe(DEFAULT_API_BASE);
    expect(await readSettings(['suggestQuestions'])).toEqual({ suggestQuestions: true });
    expect(await readStoredSettings(['apiBase', 'modelName'])).toEqual({ apiBase: '' });
  });

  it('migrateSecretsToLocal moves legacy secrets and never overwrites a newer local value', async () => {
    store.sync = { apiKey: 'sync-key', speechApiKey: 'sync-tts', modelName: 'm' };
    store.local = { speechApiKey: 'local-tts' };
    await migrateSecretsToLocal();
    expect(store.local).toEqual({ apiKey: 'sync-key', speechApiKey: 'local-tts' });
    expect(store.sync).toEqual({ modelName: 'm' });
    await migrateSecretsToLocal(); // idempotent
    expect(store.local.apiKey).toBe('sync-key');
  });

  it('removeSettings clears keys from both areas', async () => {
    store.sync = { apiKey: 'a', modelName: 'm' };
    store.local = { apiKey: 'b' };
    await removeSettings(['apiKey', 'modelName']);
    expect(store.sync).toEqual({});
    expect(store.local).toEqual({});
  });

  it('onSettingsChange reports changes from each key\'s home area only', async () => {
    const cb = vi.fn();
    const off = onSettingsChange(['apiKey', 'modelName'], cb);
    await writeSettings({ apiKey: 'k' });
    expect(cb).toHaveBeenLastCalledWith({ apiKey: 'k' });
    await chrome.storage.sync.set({ apiKey: 'stale' }); // not apiKey's home
    expect(cb).toHaveBeenCalledTimes(1);
    off();
    await writeSettings({ modelName: 'x' });
    expect(cb).toHaveBeenCalledTimes(1);
  });

  // --- quickCommands: moved local → sync so the commands follow the account ---

  it('quickCommands live in sync; a write clears the legacy local copy', async () => {
    store.local = { quickCommands: [{ name: 'old', prompt: 'p' }] };
    await writeSettings({ quickCommands: [{ name: 'a', prompt: 'p' }] });
    expect(store.sync.quickCommands).toEqual([{ name: 'a', prompt: 'p' }]);
    expect(store.local).toEqual({});
  });

  it('reads fall back to the legacy local copy only while sync has nothing', async () => {
    const legacy = [{ name: 'legacy', prompt: 'p' }];
    store.local = { quickCommands: legacy };
    expect((await readSettings(['quickCommands'])).quickCommands).toEqual(legacy);
    expect((await readStoredSettings(['quickCommands'])).quickCommands).toEqual(legacy);

    store.sync.quickCommands = [{ name: 'synced', prompt: 'p' }];
    expect((await readSettings(['quickCommands'])).quickCommands).toEqual([{ name: 'synced', prompt: 'p' }]);
  });

  it('a write sync refuses leaves the legacy copy alone', async () => {
    store.local = { quickCommands: [{ name: 'legacy', prompt: 'p' }] };
    vi.mocked(chrome.storage.sync.set).mockRejectedValueOnce(new Error('quota'));
    await expect(writeSettings({ quickCommands: [{ name: 'a', prompt: 'p' }] })).rejects.toThrow('quota');
    expect(store.local.quickCommands).toEqual([{ name: 'legacy', prompt: 'p' }]);
  });

  it('migrateQuickCommandsToSync moves a legacy list, prefers a value already in sync, keeps one sync refuses', async () => {
    store.local = { quickCommands: [{ name: 'a', prompt: 'p' }] };
    await migrateQuickCommandsToSync();
    expect(store.sync.quickCommands).toEqual([{ name: 'a', prompt: 'p' }]);
    expect(store.local).toEqual({});

    // arrived from another device meanwhile: the local copy is stale
    store.sync.quickCommands = [{ name: 'synced', prompt: 'p' }];
    store.local.quickCommands = [{ name: 'stale', prompt: 'p' }];
    await migrateQuickCommandsToSync();
    expect(store.sync.quickCommands).toEqual([{ name: 'synced', prompt: 'p' }]);
    expect(store.local).toEqual({});

    // too large for sync: it stays in local, and reads still find it
    const big = [{ name: 'big', prompt: 'x'.repeat(9000) }];
    store.sync = {};
    store.local = { quickCommands: big };
    vi.mocked(chrome.storage.sync.set).mockRejectedValueOnce(new Error('quota'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await migrateQuickCommandsToSync();
    warn.mockRestore();
    expect(store.sync).toEqual({});
    expect(store.local).toEqual({ quickCommands: big });
    expect((await readSettings(['quickCommands'])).quickCommands).toEqual(big);
  });

  it('removeSettings also clears the legacy local copy of quickCommands', async () => {
    store.sync = { quickCommands: [{ name: 'a', prompt: 'p' }], modelName: 'm' };
    store.local = { quickCommands: [{ name: 'legacy', prompt: 'p' }] };
    await removeSettings(['quickCommands']);
    expect(store.sync).toEqual({ modelName: 'm' });
    expect(store.local).toEqual({});
  });

  it('onSettingsChange reports quickCommands from sync only — the local cleanup after a write is not a change', async () => {
    const cb = vi.fn();
    store.local = { quickCommands: [{ name: 'legacy', prompt: 'p' }] };
    const off = onSettingsChange(['quickCommands'], cb);
    await writeSettings({ quickCommands: [{ name: 'a', prompt: 'p' }] });
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenLastCalledWith({ quickCommands: [{ name: 'a', prompt: 'p' }] });
    // Chrome also fires for the local removal; it is not the key's home
    listeners.forEach((l) => l({ quickCommands: { newValue: undefined } }, 'local'));
    expect(cb).toHaveBeenCalledTimes(1);
    off();
  });

  it('syncItemBytes measures what sync counts: the value\'s JSON plus the key, in UTF-8 bytes', () => {
    expect(syncItemBytes('k', { a: 1 })).toBe('k'.length + '{"a":1}'.length);
    expect(syncItemBytes('', '中')).toBe(5); // two quotes + a three-byte character
    expect(syncItemBytes('k', undefined)).toBe(1);
    expect(SYNC_MAX_ITEM_BYTES).toBe(8192);
  });
});
