/**
 * Podcast voices — the catalogue the options page lists, the resolver both
 * the panel and the options page run, the ready-made pairs and the audition
 * samples.
 *
 * The catalogue is not read off a doc: every id in it was synthesized by the
 * podcast endpoint (scripts/probe-podcast-voices.mjs --catalog), and
 * fixtures/podcast/voice-catalog.json is that run. These tests keep the two
 * together — an id added by hand fails here until it has been seen accepted —
 * and pin the facts the resolver relies on.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, afterEach, vi } from 'vitest';

// i18n.js registers a storage listener at module load: chrome has to exist first.
vi.hoisted(() => {
  (globalThis as Record<string, unknown>).chrome = {
    storage: {
      sync: { get: (_keys: unknown, cb?: (data: object) => void) => cb?.({}), set: vi.fn() },
      onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
    },
  };
});

import { getCurrentLang, setLanguage, t } from '@/shared/i18n.js';
import { PODCAST_VOICE_CATALOG, PODCAST_VOICE_GROUP_ORDER, findPodcastVoice } from '@/shared/podcast-voice-catalog';
import {
  DEFAULT_PODCAST_PREVIEW_SAMPLE,
  PODCAST_DEFAULT_VOICES,
  PODCAST_PREVIEW_SAMPLES,
  PODCAST_VOICE_PRESETS,
  isDefaultPodcastPair,
  resolvePodcastVoices,
} from '@/shared/podcast-voices';

/** The live run that vouches for the catalogue — see fixtures/podcast/README.md. */
const VERIFIED = JSON.parse(readFileSync(join(__dirname, '../fixtures/podcast/voice-catalog.json'), 'utf8')) as {
  captured: string;
  accepted: string[];
  rejected: Record<string, string>;
  substituted: Record<string, string>;
};

const ids = PODCAST_VOICE_CATALOG.map((voice) => voice.id);
const HOST = PODCAST_DEFAULT_VOICES.host;
const GUEST = PODCAST_DEFAULT_VOICES.guest;

afterEach(() => setLanguage('zh'));

describe('resolvePodcastVoices', () => {
  it('blanks mean the defaults; a custom id passes through, trimmed', () => {
    expect(resolvePodcastVoices(undefined, undefined)).toEqual({ host: HOST, guest: GUEST });
    expect(resolvePodcastVoices('', '  ')).toEqual({ host: HOST, guest: GUEST });
    expect(resolvePodcastVoices(' S_host ', '\tzh_female_c7c_uranus_bigtts\n')).toEqual({
      host: 'S_host',
      guest: 'zh_female_c7c_uranus_bigtts',
    });
    // only one role set: the other keeps its default
    expect(resolvePodcastVoices('zh_male_liufei_v2_saturn_bigtts')).toEqual({
      host: 'zh_male_liufei_v2_saturn_bigtts',
      guest: GUEST,
    });
  });

  it('two hosts never share a voice — the guest falls back, and swaps when the host IS her default', () => {
    expect(resolvePodcastVoices('zh_male_liufei_v2_saturn_bigtts', 'zh_male_liufei_v2_saturn_bigtts')).toEqual({
      host: 'zh_male_liufei_v2_saturn_bigtts',
      guest: GUEST,
    });
    // the host took the guest's default voice: she takes his
    expect(resolvePodcastVoices(GUEST, GUEST)).toEqual({ host: GUEST, guest: HOST });
    expect(resolvePodcastVoices(`  ${GUEST}  `, GUEST)).toEqual({ host: GUEST, guest: HOST });
    // two identical CUSTOM ids are undone the same way
    expect(resolvePodcastVoices('S_same', 'S_same')).toEqual({ host: 'S_same', guest: GUEST });
  });

  it('the result is always two distinct, non-empty ids', () => {
    const values = [undefined, '', ' ', HOST, GUEST, 'S_x', 'zh_male_liufei_v2_saturn_bigtts'];
    for (const host of values) {
      for (const guest of values) {
        const pair = resolvePodcastVoices(host, guest);
        expect(pair.host).not.toBe('');
        expect(pair.guest).not.toBe('');
        expect(pair.host).not.toBe(pair.guest);
      }
    }
  });

  it('isDefaultPodcastPair', () => {
    expect(isDefaultPodcastPair(resolvePodcastVoices('', ''))).toBe(true);
    expect(isDefaultPodcastPair(resolvePodcastVoices('zh_male_liufei_v2_saturn_bigtts', GUEST))).toBe(false);
  });
});

describe('the ready-made pairs', () => {
  it('start with the default one, and use catalogue voices, two distinct ones each', () => {
    expect(PODCAST_VOICE_PRESETS[0]).toEqual({ host: HOST, guest: GUEST });
    expect(PODCAST_VOICE_PRESETS.length).toBeGreaterThan(1);
    for (const preset of PODCAST_VOICE_PRESETS) {
      expect(preset.host).not.toBe(preset.guest);
      expect(ids).toContain(preset.host);
      expect(ids).toContain(preset.guest);
    }
  });
});

describe('the catalogue', () => {
  it('unique ids, each a 2.0 voice with its gender in the id — no 3.0 id (the ones tried were refused)', () => {
    expect(new Set(ids).size).toBe(ids.length);
    for (const voice of PODCAST_VOICE_CATALOG) {
      expect(voice.id).toMatch(/^(zh_[a-z]+_|ICL_uranus_zh_)/);
      expect(voice.id).not.toMatch(/_v3(_|$)/); // a 3.0 id: the three tried were refused
      expect(voice.id).not.toMatch(/^multi_/);
      expect(voice.id).toMatch(/_female_|_male_/); // where the gender comes from
      expect(voice.gender).toBe(voice.id.includes('_female_') ? 'female' : 'male');
      expect(voice.name.trim()).not.toBe('');
      expect(voice.name).not.toMatch(/ 2\.0$/); // the suffix is dropped for display
      expect(PODCAST_VOICE_GROUP_ORDER).toContain(voice.group);
    }
  });

  it('lists the default voices, and has something in every group it shows', () => {
    expect(ids).toContain(HOST);
    expect(ids).toContain(GUEST);
    for (const group of PODCAST_VOICE_GROUP_ORDER) {
      expect(
        PODCAST_VOICE_CATALOG.some((voice) => voice.group === group),
        group
      ).toBe(true);
    }
  });

  it('is the list that was measured: every id accepted, none rejected or substituted', () => {
    expect(Number.isNaN(Date.parse(VERIFIED.captured))).toBe(false);
    expect(VERIFIED.accepted.length).toBeGreaterThan(0);
    for (const id of ids) {
      expect(VERIFIED.accepted, `${id} was never seen accepted — run the probe's --catalog`).toContain(id);
      expect(VERIFIED.rejected[id], `${id} was refused by the podcast endpoint`).toBeUndefined();
      expect(VERIFIED.substituted[id], `${id} came back as another voice`).toBeUndefined();
    }
    // and the record is about THIS list: nothing stale in it
    for (const id of VERIFIED.accepted) expect(ids, `${id} is no longer in the catalogue`).toContain(id);
    expect(VERIFIED.accepted.filter((id, i, all) => all.indexOf(id) !== i)).toEqual([]);
  });

  it('findPodcastVoice: by id, trimmed; a custom or blank id is nobody', () => {
    const voice = PODCAST_VOICE_CATALOG[5]!;
    expect(findPodcastVoice(voice.id)).toBe(voice);
    expect(findPodcastVoice(`  ${voice.id}  `)).toBe(voice);
    expect(findPodcastVoice('S_not_listed')).toBeUndefined();
    expect(findPodcastVoice('')).toBeUndefined();
    expect(findPodcastVoice(undefined)).toBeUndefined();
  });
});

describe('the audition samples', () => {
  it('a few distinct samples, each a short dialogue of both roles', () => {
    const sampleIds = PODCAST_PREVIEW_SAMPLES.map((sample) => sample.id);
    expect(sampleIds.length).toBeGreaterThanOrEqual(3);
    expect(new Set(sampleIds).size).toBe(sampleIds.length);
    for (const sample of PODCAST_PREVIEW_SAMPLES) {
      const roles = sample.lines.map(([role]) => role);
      expect(roles).toContain('A');
      expect(roles).toContain('B');
      for (const [role, text] of sample.lines) {
        expect(['A', 'B']).toContain(role);
        expect(text.trim()).not.toBe('');
        expect(text.length, `${sample.id}: the API takes 300 characters per round`).toBeLessThanOrEqual(300);
      }
      expect(sample.lines.reduce((sum, [, text]) => sum + text.length, 0)).toBeLessThan(200); // a click is cheap
    }
    expect(PODCAST_PREVIEW_SAMPLES).toContain(DEFAULT_PODCAST_PREVIEW_SAMPLE);
  });

  it('every group and sample has its title in both UI languages', () => {
    for (const lang of ['zh', 'en']) {
      setLanguage(lang);
      expect(getCurrentLang()).toBe(lang);
      const keys = [
        ...PODCAST_VOICE_GROUP_ORDER.map((group) => `settings.podcast.group.${group}`),
        ...PODCAST_PREVIEW_SAMPLES.map((sample) => `settings.podcast.sample.${sample.id}`),
        'podcast.voiceUnavailable',
      ];
      for (const key of keys) expect(t(key), `${lang}: ${key}`).not.toBe(key);
    }
  });
});
