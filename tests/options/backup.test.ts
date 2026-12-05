/**
 * lib/backup — the export/import decisions, frozen as tests. Each rule
 * here came from a real bug or a deliberate redaction choice.
 */
import { vi, describe, it, expect } from 'vitest';
import { createChromeMock } from '../helpers/chrome-mock.js';

const { chrome } = createChromeMock();
vi.stubGlobal('chrome', chrome);

import {
  BACKUP_FIELDS,
  buildExportData,
  CHECKBOX_DEFAULTS,
  importedFormState,
  isBackupFile,
  planImport,
} from '@/options/lib/backup';

describe('buildExportData', () => {
  it('redacts secrets by default, includes them when opted in', () => {
    const stored = { apiKey: 'sk-live', speechApiKey: 'speech-key', apiBase: 'https://x' };
    const redacted = buildExportData(stored, undefined, false);
    expect(redacted.apiKey).toBeUndefined();
    expect(redacted.speechApiKey).toBeUndefined(); // read-aloud AND the podcast go through this one
    expect(redacted.apiBase).toBe('https://x');

    const full = buildExportData(stored, undefined, true);
    expect(full.apiKey).toBe('sk-live');
    expect(full.speechApiKey).toBe('speech-key');
  });

  it('carries checkboxes only when stored, text only when truthy', () => {
    const data = buildExportData(
      { webSearch: false, citations: true, ttsAutoPlay: true, modelName: '', systemPrompt: 'p' },
      undefined,
      false,
    );
    expect(data.webSearch).toBe(false); // false still exports — it is set
    expect(data.citations).toBe(true);
    expect(data.ttsAutoPlay).toBe(true);
    expect(data.modelName).toBeUndefined(); // empty text is skipped
    expect(data.systemPrompt).toBe('p');
  });

  it('carries quick commands only when non-empty, plus a version', () => {
    expect(buildExportData({}, undefined, false)).toEqual({ version: 1 });
    expect(buildExportData({}, [], false).quickCommands).toBeUndefined();
    expect(
      buildExportData({}, [{ name: 'a', prompt: 'p' }], false).quickCommands,
    ).toEqual([{ name: 'a', prompt: 'p' }]);
  });

  it('covers exactly the settings set (one speech API Key for read-aloud and the podcast)', () => {
    expect(BACKUP_FIELDS).toEqual([
      'provider', 'apiKey', 'apiBase', 'modelName', 'systemPrompt',
      'speechApiKey', 'ttsVoice',
      'podcastHostVoice', 'podcastGuestVoice',
      'suggestQuestions', 'ttsAutoPlay', 'citations', 'webSearch',
      'themeName', 'language', 'composerTools',
    ]);
    // retired keys travel no more: the 2.0 TTS ones, the old console's
    // App ID / Access Token, the podcast direct-mode switch, and the podcast
    // resource id (a constant since 2026-12-05)
    for (const retired of ['ttsResourceId', 'ttsSpeaker', 'ttsAppId', 'ttsAccessKey', 'podcastDirect', 'podcastResourceId']) {
      expect(BACKUP_FIELDS).not.toContain(retired);
    }
  });
});

describe('planImport', () => {
  it('never clears keys a redacted backup lacks — secrets stay', () => {
    const plan = planImport({ version: 1, webSearch: false });
    expect(plan.toRemove).not.toContain('apiKey');
    expect(plan.toRemove).not.toContain('speechApiKey');
    // …but non-secret text keys the backup lacks ARE cleared
    expect(plan.toRemove).toContain('apiBase');
    expect(plan.toRemove).toContain('provider');
  });

  it('an old backup cannot resurrect retired keys (the old console credentials, the direct-mode switch)', () => {
    const plan = planImport({ version: 1, ttsAppId: 'a', ttsAccessKey: 'k', podcastDirect: true, ttsSpeaker: 's' });
    expect(plan.values).toEqual({});
    expect(plan.composerTools).toBeNull();
  });

  it('removes checkbox keys the backup lacks (they fall back to defaults)', () => {
    const plan = planImport({ version: 1, webSearch: true });
    expect(plan.toRemove).not.toContain('webSearch');
    expect(plan.toRemove).toContain('citations');

    const state = importedFormState(plan);
    expect(state.webSearch).toBe(true);
    expect(state.citations).toBe(CHECKBOX_DEFAULTS.citations);
  });

  it('filters composerTools against the tool table and keeps order rules to the panel', () => {
    const plan = planImport({ version: 1, composerTools: ['upload', 'bogus', 'tabs'] });
    expect(plan.composerTools).toEqual(['upload', 'tabs']);
    expect(plan.values.composerTools).toEqual(['upload', 'tabs']);

    // absent key → untouched (null)
    expect(planImport({ version: 1 }).composerTools).toBeNull();
  });

  it('replaces quick commands wholesale; explicit empty clears them', () => {
    expect(planImport({ version: 1, quickCommands: [{ name: 'a', prompt: 'p' }] }).commands).toEqual([
      { name: 'a', prompt: 'p' },
    ]);
    expect(planImport({ version: 1, quickCommands: [] }).commands).toEqual([]);
    expect(planImport({ version: 1 }).commands).toBeUndefined();
  });

  it('applies theme/language when present, leaves them when absent', () => {
    const withPrefs = planImport({ version: 1, themeName: 'ocean', language: 'en' });
    expect(withPrefs.values.themeName).toBe('ocean');
    expect(withPrefs.values.language).toBe('en');
    expect(withPrefs.toRemove).not.toContain('themeName');
    expect(withPrefs.toRemove).not.toContain('language');

    const without = planImport({ version: 1 });
    expect(without.values.themeName).toBeUndefined();
    expect(without.toRemove).not.toContain('themeName');
  });

  it('validates the file shape', () => {
    expect(isBackupFile({ version: 1 })).toBe(true);
    expect(isBackupFile({ nope: true })).toBe(false);
    expect(isBackupFile(null)).toBe(false);
    expect(isBackupFile('str')).toBe(false);
  });
});
