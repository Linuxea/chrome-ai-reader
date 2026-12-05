/**
 * Platform layer — the single typed entry point for user settings.
 *
 * Every setting has one declared home:
 *   - secrets (API keys / access keys) live in `chrome.storage.local` — they
 *     never ride Chrome Sync to other devices or Google's sync servers;
 *   - everything else lives in `chrome.storage.sync`.
 * Callers never pick an area: readSettings / writeSettings / removeSettings /
 * onSettingsChange route each key. Defaults live here too, instead of being
 * repeated at every call site.
 *
 * Secrets written by older versions sit in `sync`; `migrateSecretsToLocal()`
 * (run by the service worker at startup) moves them, and reads fall back to
 * `sync` until it has.
 *
 * `quickCommands` is the one key that moved the other way (`local` → `sync`,
 * so the commands follow the account). A copy an older version left in
 * `local` is moved by `migrateQuickCommandsToSync()` (SW startup too), and
 * reads fall back to it until then — and for as long as it could not be
 * moved: a list larger than sync's per-item limit (`SYNC_MAX_ITEM_BYTES`)
 * stays where it is until the user trims it on the options page. Every write
 * clears that copy, but only once `sync` has accepted the value.
 */

import { PODCAST_DEFAULT_VOICES } from '../shared/podcast-voices';

export interface Settings {
  // Chat provider
  provider: 'openai' | 'anthropic';
  apiKey: string;
  apiBase: string;
  modelName: string;
  systemPrompt: string;
  citations: boolean;
  /**
   * F15: web search on the chat mainline — DeepSeek's server-side
   * `deepseek_web_search` tool. ON by default: search is the norm, and
   * declaring the tool does not force a search (the model decides per
   * question). This is the opt-out.
   */
  webSearch: boolean;
  // UI
  language: string;
  darkMode: boolean;
  themeName: string;
  suggestQuestions: boolean;
  /**
   * Composer attachment tools shown DIRECTLY in the input bar; every tool
   * not listed here folds into the "+" overflow menu instead (never gone —
   * four one-click utilities stay reachable, the bar just gets calmer).
   */
  composerTools: ComposerToolId[];
  // Speech (the Volcengine speech console's NEW authentication — one key for everything)
  /**
   * The speech console's API Key (`X-Api-Key`) — a secret. Read-aloud (豆包语音合成 3.0)
   * and the podcast (豆包语音播客) both authenticate with it.
   */
  speechApiKey: string;
  /** 3.0 voice id for read-aloud; empty = `DEFAULT_TTS_VOICE` (shared/tts-params). */
  ttsVoice: string;
  ttsAutoPlay: boolean;
  /** TTS playback rate (one of TTS_SPEED_STEPS), persisted across sessions. */
  ttsSpeed: number;
  /**
   * The podcast's two voices — speaker A (the host) and B (the guest), as
   * `nlp_texts[].speaker`. Empty = that role's default
   * (`PODCAST_DEFAULT_VOICES`, shared/podcast-voices.ts); the options page
   * removes the key again when the default is picked.
   */
  podcastHostVoice: string;
  podcastGuestVoice: string;
  /**
   * The "/" quick commands. Unset = none (the options page removes the key
   * for an empty list). The whole list is ONE sync item, so it has to stay
   * under `SYNC_MAX_ITEM_BYTES` — check before writing.
   */
  quickCommands: QuickCommand[];
}

/** The composer's attachment tools, in toolbar order. */
export type ComposerToolId = 'capture' | 'captureFull' | 'upload' | 'tabs';

export const COMPOSER_TOOL_IDS: readonly ComposerToolId[] = ['capture', 'captureFull', 'upload', 'tabs'];

/** A quick command as stored. (The panel's own `QuickCommand` type also allows legacy `id` / `icon` fields.) */
export interface QuickCommand {
  name: string;
  prompt: string;
}

export type SettingKey = keyof Settings;

/** Keys stored in chrome.storage.local and never exported unless asked. */
export const SECRET_KEYS: readonly SettingKey[] = ['apiKey', 'speechApiKey'];

export const DEFAULT_API_BASE = 'https://api.deepseek.com';
export const DEFAULT_ANTHROPIC_API_BASE = 'https://api.anthropic.com';

/** Defaults applied on read. Keys absent here read as `undefined` when unset. */
export const SETTING_DEFAULTS: Partial<Settings> = {
  provider: 'openai',
  apiBase: DEFAULT_API_BASE,
  citations: true,
  webSearch: true,
  suggestQuestions: true,
  composerTools: [...COMPOSER_TOOL_IDS],
  ttsAutoPlay: false,
  ttsSpeed: 1,
  podcastHostVoice: PODCAST_DEFAULT_VOICES.host,
  podcastGuestVoice: PODCAST_DEFAULT_VOICES.guest,
};

export const isSecret = (key: string): boolean => (SECRET_KEYS as readonly string[]).includes(key);

/**
 * Keys that lived in `storage.local` before they moved to `sync` (see the
 * module comment). Reads fall back to the old copy while `sync` has nothing;
 * a write clears the copy — only after `sync` accepted the value.
 */
const LEGACY_LOCAL_KEYS: readonly SettingKey[] = ['quickCommands'];

const isLegacyLocal = (key: string): boolean => (LEGACY_LOCAL_KEYS as readonly string[]).includes(key);

/** The keys (of `keys`) that may hold a copy in `storage.local`: secrets, and keys that used to live there. */
const localKeysOf = (keys: readonly string[]): string[] => keys.filter((k) => isSecret(k) || isLegacyLocal(k));

/**
 * `chrome.storage.sync`'s per-item limit (`QUOTA_BYTES_PER_ITEM`). A larger
 * item makes `sync.set` reject.
 */
export const SYNC_MAX_ITEM_BYTES = 8192;

/**
 * The bytes a key/value pair takes up in `chrome.storage.sync`, measured the
 * way Chrome does: the value's JSON plus the key, in UTF-8 bytes. Check it
 * BEFORE a write whose size the user controls, so they can be told to cut
 * something down instead of seeing Chrome's raw quota error.
 *
 * Matches Chrome's own boundary exactly (measured 2026-12-04 on a real Chrome
 * for Testing: 8192 by this count is accepted, 8193 refused — for string,
 * list and CJK values, keys of 1, 7 and 13 bytes).
 */
export function syncItemBytes(key: string, value: unknown): number {
  return new TextEncoder().encode(key + (JSON.stringify(value) ?? '')).length;
}

/** Empty strings count as unset (the options page stores trimmed input). */
const isSet = (v: unknown): boolean => v !== undefined && v !== null && v !== '';

/**
 * Each key's raw stored value: from its home area, or from the area an older
 * version used — a secret not yet migrated is still in `sync`, an unmoved
 * `quickCommands` copy still in `local`.
 */
async function readRaw<K extends SettingKey>(keys: readonly K[]): Promise<Record<K, unknown>> {
  const localKeys = localKeysOf(keys);
  const [local, sync] = await Promise.all([
    localKeys.length ? chrome.storage.local.get(localKeys) : Promise.resolve({} as Record<string, unknown>),
    chrome.storage.sync.get([...keys]),
  ]);
  const out = {} as Record<K, unknown>;
  for (const k of keys) {
    out[k] = isSecret(k) ? (isSet(local[k]) ? local[k] : sync[k]) : sync[k] !== undefined ? sync[k] : local[k];
  }
  return out;
}

/** Read settings. Missing values fall back to SETTING_DEFAULTS. */
export async function readSettings<K extends SettingKey>(keys: readonly K[]): Promise<Partial<Pick<Settings, K>>> {
  const raw = await readRaw(keys);
  const out = {} as Record<K, unknown>;
  for (const k of keys) out[k] = isSet(raw[k]) ? raw[k] : SETTING_DEFAULTS[k];
  return out as Partial<Pick<Settings, K>>;
}

/** Read settings without applying defaults (the options form shows only what the user set). */
export async function readStoredSettings<K extends SettingKey>(
  keys: readonly K[]
): Promise<Partial<Pick<Settings, K>>> {
  const raw = await readRaw(keys);
  const out = {} as Record<K, unknown>;
  for (const k of keys) if (raw[k] !== undefined) out[k] = raw[k];
  return out as Partial<Pick<Settings, K>>;
}

/**
 * Write settings, each to its home area. Secrets are also cleared from
 * `sync`, and a key that used to live in `local` is cleared there — only
 * once `sync` holds the value, so a refused write (a quick-command list over
 * the per-item limit) cannot lose the old copy.
 */
export async function writeSettings(values: Partial<Settings>): Promise<void> {
  const secret: Record<string, unknown> = {};
  const plain: Record<string, unknown> = {};
  const legacy: string[] = [];
  for (const [k, v] of Object.entries(values)) {
    if (isSecret(k)) secret[k] = v;
    else {
      plain[k] = v;
      if (isLegacyLocal(k)) legacy.push(k);
    }
  }
  const ops: Promise<void>[] = [];
  if (Object.keys(plain).length) {
    ops.push(
      chrome.storage.sync.set(plain).then(async () => {
        if (legacy.length) await chrome.storage.local.remove(legacy);
      })
    );
  }
  if (Object.keys(secret).length) {
    ops.push(chrome.storage.local.set(secret));
    ops.push(chrome.storage.sync.remove(Object.keys(secret)));
  }
  await Promise.all(ops);
}

/** Remove settings from wherever they may be stored (the home area, or the area an older version used). */
export async function removeSettings(keys: readonly string[]): Promise<void> {
  if (!keys.length) return;
  const local = localKeysOf(keys);
  await Promise.all([
    chrome.storage.sync.remove([...keys]),
    local.length ? chrome.storage.local.remove(local) : Promise.resolve(),
  ]);
}

/**
 * Settings retired with their features: the related-reading (知识关联) keys
 * and legacy `pageRecords` blob, `fastModelName` (light work now runs on the
 * main model), and `agentMode` (the F11 agent tool loop was removed,
 * 2026-11). `ttsResourceId` / `ttsSpeaker` went with the TTS 2.0 pipeline:
 * 3.0 takes neither (the model is `TTS_MODEL_ID`, the voice is `ttsVoice`),
 * and a stored 2.0 speaker id would be rejected by the 3.0 endpoints.
 * `ttsAppId` / `ttsAccessKey` (the old console's App ID + Access Token, which
 * only the podcast still used) and `podcastDirect` (the F13 direct-mode
 * switch) went when the podcast moved to the HTTP SSE endpoint: everything
 * speech-related now authenticates with the one `speechApiKey`. Cleared from
 * both storage areas by the service worker at startup so nothing lingers —
 * `ttsAccessKey` was a secret, and a stale one must not sit in `local`.
 * `podcastResourceId` went on 2026-12-05: the vendor fixes that value for
 * the podcast endpoint, so it is a constant now
 * (`PODCAST_RESOURCE_ID` in background/sw-podcast.ts), not a setting.
 */
const REMOVED_SETTING_KEYS = [
  'embeddingEnabled',
  'embeddingApiKey',
  'embeddingApiBase',
  'embeddingModel',
  'embeddingThreshold',
  'embeddingMaxPages',
  'pageRecords',
  'fastModelName',
  'agentMode',
  'ttsResourceId',
  'ttsSpeaker',
  'ttsAppId',
  'ttsAccessKey',
  'podcastDirect',
  'podcastResourceId',
];

/** One-time cleanup for retired settings (idempotent; runs at SW startup). */
export async function cleanupRemovedSettings(): Promise<void> {
  await Promise.all([
    chrome.storage.sync.remove(REMOVED_SETTING_KEYS),
    chrome.storage.local.remove(REMOVED_SETTING_KEYS),
  ]);
}

/**
 * Move secrets saved by older versions from `sync` to `local`. A value already
 * in `local` wins (it is newer). Idempotent.
 */
export async function migrateSecretsToLocal(): Promise<void> {
  const keys = [...SECRET_KEYS];
  const [sync, local] = await Promise.all([chrome.storage.sync.get(keys), chrome.storage.local.get(keys)]);
  const move: Record<string, unknown> = {};
  const drop: string[] = [];
  for (const k of keys) {
    if (sync[k] === undefined) continue;
    if (!isSet(local[k])) move[k] = sync[k];
    drop.push(k);
  }
  if (Object.keys(move).length) await chrome.storage.local.set(move);
  if (drop.length) await chrome.storage.sync.remove(drop);
}

/**
 * Move a quick-command list saved by older versions from `local` to `sync`.
 * A value already in `sync` wins (this or another device put it there) and
 * the stale copy is dropped. A copy `sync` refuses — the list is over its
 * per-item limit — stays in `local` and is retried at the next startup;
 * reads keep finding it there. Idempotent.
 */
export async function migrateQuickCommandsToSync(): Promise<void> {
  const keys = [...LEGACY_LOCAL_KEYS];
  const [local, sync] = await Promise.all([chrome.storage.local.get(keys), chrome.storage.sync.get(keys)]);
  const drop: string[] = [];
  for (const k of keys) {
    if (!isSet(local[k])) continue;
    if (!isSet(sync[k])) {
      try {
        await chrome.storage.sync.set({ [k]: local[k] });
      } catch (e) {
        console.warn(`[settings] could not move "${k}" to sync (it stays in local):`, e);
        continue;
      }
    }
    drop.push(k);
  }
  if (drop.length) await chrome.storage.local.remove(drop);
}

/**
 * Subscribe to changes of any of `keys` (in their home area). The callback
 * gets only the changed keys' new values. Returns an unsubscribe function.
 */
export function onSettingsChange(keys: readonly SettingKey[], cb: (changed: Partial<Settings>) => void): () => void {
  const listener = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    const changed: Record<string, unknown> = {};
    let any = false;
    for (const k of keys) {
      if (!(k in changes)) continue;
      const home = isSecret(k) ? 'local' : 'sync';
      // A copy cleared from the OTHER area (a secret dropped from sync by the
      // migration, a quick-command list dropped from local by a write) is not
      // a user change.
      if (area !== home) continue;
      changed[k] = changes[k].newValue;
      any = true;
    }
    if (any) cb(changed as Partial<Settings>);
  };
  chrome.storage.onChanged.addListener(listener);
  return () => chrome.storage.onChanged.removeListener(listener);
}
