/**
 * Podcast section — the two voices a podcast speaks with. It authenticates
 * with the same speech API Key as read-aloud (the TtsSection card above) and
 * is called over plain HTTP from the worker with the vendor's fixed resource
 * id (background/sw-podcast.ts), so there is nothing else to configure: no
 * credentials of its own, no local proxy to run, no direct-mode switch.
 *
 * The voices are picked from shared/podcast-voice-catalog.ts — the ids the
 * podcast endpoint was measured to accept — under a search box that narrows
 * both pickers (a tool, never a setting: nothing of it is stored). A voice
 * the list lacks (a cloned one) goes in as a custom id. A voice picked for
 * one role cannot be picked for the other (resolvePodcastVoices would undo
 * it anyway). The preview synthesizes the selected sample with the pair as
 * it stands: the one check of a voice that means anything.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { t } from '@/shared/i18n.js';
import {
  DEFAULT_PODCAST_PREVIEW_SAMPLE,
  PODCAST_DEFAULT_VOICES,
  PODCAST_PREVIEW_SAMPLES,
  PODCAST_VOICE_PRESETS,
  resolvePodcastVoices,
  type PodcastVoicePair,
} from '@/shared/podcast-voices';
import {
  PODCAST_VOICE_CATALOG,
  PODCAST_VOICE_GROUP_ORDER,
  findPodcastVoice,
  type PodcastVoice,
} from '@/shared/podcast-voice-catalog';
import { useSettingsStore, type PodcastVoiceKey } from '../settings-store';
import { SectionCard } from '../components/SectionCard';
import { SearchField } from '../components/SearchField';
import { SelectField } from '../components/SelectField';
import { TextField } from '../components/TextField';
import { createPreviewPlayer, previewLines, requestPodcastPreview, type PreviewPlayer } from '../lib/podcast-preview';

type Role = 'host' | 'guest';
const ROLES: readonly Role[] = ['host', 'guest'];

/** The pickers' "Custom voice ID…" entry — not a voice, a mode. */
const CUSTOM = '__custom__';

const KEY_OF: Readonly<Record<Role, PodcastVoiceKey>> = {
  host: 'podcastHostVoice',
  guest: 'podcastGuestVoice',
};
const LABEL_KEY: Readonly<Record<Role, string>> = {
  host: 'settings.podcast.hostVoice',
  guest: 'settings.podcast.guestVoice',
};
/** Titles of the ready-made pairs, in PODCAST_VOICE_PRESETS order. */
const PRESET_LABEL_KEYS: readonly string[] = ['settings.podcast.preset.default', 'settings.podcast.preset.liufei'];

/** A stored id that is set but not in the catalogue. */
const isCustomId = (id: string): boolean => id.trim() !== '' && !findPodcastVoice(id);

function voiceLabel(voice: PodcastVoice): string {
  const gender = t(voice.gender === 'female' ? 'settings.podcast.voice.female' : 'settings.podcast.voice.male');
  const isDefault = voice.id === PODCAST_DEFAULT_VOICES.host || voice.id === PODCAST_DEFAULT_VOICES.guest;
  return `${voice.name} · ${gender}${isDefault ? ` · ${t('settings.podcast.voice.default')}` : ''}`;
}

export function PodcastSection() {
  useSettingsStore((s) => s.lang);
  const hostVoice = useSettingsStore((s) => s.podcastHostVoice);
  const guestVoice = useSettingsStore((s) => s.podcastGuestVoice);
  const setText = useSettingsStore((s) => s.setText);
  const blurText = useSettingsStore((s) => s.blurText);
  const setPodcastVoice = useSettingsStore((s) => s.setPodcastVoice);

  const [filter, setFilter] = useState('');
  /** The roles whose custom-id field is open (their picker sits on "Custom…"). */
  const [editingCustom, setEditingCustom] = useState<Partial<Record<Role, boolean>>>({});
  const [sampleId, setSampleId] = useState(DEFAULT_PODCAST_PREVIEW_SAMPLE.id);
  const [preview, setPreview] = useState<'idle' | 'loading' | 'playing'>('idle');
  const player = useRef<PreviewPlayer | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      player.current?.stop(); // leaving the page silences the clip
    };
  }, []);

  const stored: Readonly<Record<Role, string>> = { host: hostVoice, guest: guestVoice };
  /** What each role actually speaks with: the stored id, or the default for a blank one. */
  const current: Readonly<Record<Role, string>> = {
    host: stored.host.trim() || PODCAST_DEFAULT_VOICES.host,
    guest: stored.guest.trim() || PODCAST_DEFAULT_VOICES.guest,
  };
  const other: Readonly<Record<Role, Role>> = { host: 'guest', guest: 'host' };

  const selectValue = (role: Role): string =>
    editingCustom[role] || isCustomId(stored[role]) ? CUSTOM : current[role];

  const pick = (role: Role, value: string): void => {
    const key = KEY_OF[role];
    if (value === CUSTOM) {
      // "Custom…" drops the pick at once: the role is on its default voice
      // until an id is typed into the field that opens now.
      setEditingCustom((e) => ({ ...e, [role]: true }));
      if (stored[role]) {
        setText(key, '');
        blurText(key);
      }
      return;
    }
    setEditingCustom((e) => ({ ...e, [role]: false }));
    setPodcastVoice(key, value);
  };

  /** Leaving the custom field empty closes it — the picker shows the default voice again. */
  const blurCustom = (role: Role): void => {
    const key = KEY_OF[role];
    blurText(key);
    if (!useSettingsStore.getState()[key].trim()) {
      setEditingCustom((e) => ({ ...e, [role]: false }));
    }
  };

  const needle = filter.trim().toLowerCase();
  const matches = (voice: PodcastVoice): boolean =>
    needle === '' || voice.id.toLowerCase().includes(needle) || voice.name.toLowerCase().includes(needle);
  const matchCount = PODCAST_VOICE_CATALOG.filter(matches).length;
  /** The search box says what it is doing — a bare box above two pickers reads as a setting. */
  const searchHint =
    needle === ''
      ? t('settings.podcast.voice.search.hint')
      : matchCount > 0
        ? t('settings.podcast.voice.search.count', { n: matchCount })
        : t('settings.podcast.voice.search.none');

  const voiceOptions = (role: Role): ReactNode =>
    PODCAST_VOICE_GROUP_ORDER.map((group) => {
      // The selected voice stays listed under a filter, or the picker would show nothing.
      const voices = PODCAST_VOICE_CATALOG.filter(
        (voice) => voice.group === group && (matches(voice) || voice.id === current[role])
      );
      if (voices.length === 0) return null;
      return (
        <optgroup key={group} label={t(`settings.podcast.group.${group}`)}>
          {voices.map((voice) => (
            <option
              key={voice.id}
              value={voice.id}
              disabled={voice.id === current[other[role]] && voice.id !== current[role]}
            >
              {voiceLabel(voice)}
            </option>
          ))}
        </optgroup>
      );
    });

  const applyPreset = (preset: PodcastVoicePair): void => {
    setEditingCustom({});
    setPodcastVoice('podcastHostVoice', preset.host);
    setPodcastVoice('podcastGuestVoice', preset.guest);
  };

  const stopPreview = (): void => {
    player.current?.stop();
    setPreview('idle');
  };

  const togglePreview = async (): Promise<void> => {
    if (preview === 'playing') {
      stopPreview();
      return;
    }
    const sample = PODCAST_PREVIEW_SAMPLES.find((s) => s.id === sampleId) ?? DEFAULT_PODCAST_PREVIEW_SAMPLE;
    setPreview('loading');
    const result = await requestPodcastPreview(previewLines(sample, resolvePodcastVoices(hostVoice, guestVoice)));
    if (!mounted.current) return;
    if (!result.ok) {
      setPreview('idle');
      useSettingsStore.getState().pushStatus(result.message, 'error');
      return;
    }
    player.current ??= createPreviewPlayer();
    setPreview('playing');
    player.current.play(result.bytes, () => {
      if (mounted.current) setPreview('idle');
    });
  };

  return (
    <SectionCard title={t('settings.podcast')}>
      <div className="form-group">
        <label className="field-label">
          <span>{t('settings.podcast.preset')}</span>
        </label>
        <div className="podcast-presets">
          {PODCAST_VOICE_PRESETS.map((preset, i) => (
            <button
              key={PRESET_LABEL_KEYS[i] ?? i}
              type="button"
              className={`refresh-btn${current.host === preset.host && current.guest === preset.guest ? ' primary' : ''}`}
              onClick={() => applyPreset(preset)}
            >
              {t(PRESET_LABEL_KEYS[i] ?? '')}
            </button>
          ))}
        </div>
      </div>

      <SearchField
        ariaLabel={t('settings.podcast.voice.search')}
        clearLabel={t('settings.podcast.voice.search.clear')}
        placeholder={t('settings.podcast.voice.search.ph')}
        value={filter}
        onChange={setFilter}
        hint={searchHint}
      />

      <div className="podcast-voices">
        {ROLES.map((role) => {
          const key = KEY_OF[role];
          return (
            <div key={role} className="podcast-voice-role">
              <SelectField
                id={key}
                label={t(LABEL_KEY[role])}
                value={selectValue(role)}
                onChange={(v) => pick(role, v)}
              >
                {voiceOptions(role)}
                <option value={CUSTOM}>{t('settings.podcast.voice.custom')}</option>
              </SelectField>
              {(editingCustom[role] || isCustomId(stored[role])) && (
                <TextField
                  label={`${t(LABEL_KEY[role])} · ${t('settings.podcast.voice.customId')}`}
                  value={stored[role]}
                  onChange={(v) => setText(key, v)}
                  onBlur={() => blurCustom(role)}
                  placeholder={t('settings.podcast.voice.customId.ph')}
                  hint={t('settings.podcast.voice.customId.hint')}
                  savedKey={key}
                  autoFocus
                />
              )}
            </div>
          );
        })}
      </div>
      <p className="field-hint">{t('settings.podcast.voices.hint')}</p>

      <div className="form-group">
        <label className="field-label" htmlFor="podcast-preview-sample">
          <span>{t('settings.podcast.preview.sample')}</span>
        </label>
        <div className="podcast-preview-row">
          <select
            id="podcast-preview-sample"
            className="field-input"
            value={sampleId}
            onChange={(e) => setSampleId(e.target.value)}
          >
            {PODCAST_PREVIEW_SAMPLES.map((sample) => (
              <option key={sample.id} value={sample.id}>
                {t(`settings.podcast.sample.${sample.id}`)}
              </option>
            ))}
          </select>
          <button
            type="button"
            className={`refresh-btn${preview === 'idle' ? ' primary' : ''}`}
            onClick={() => void togglePreview()}
            disabled={preview === 'loading'}
          >
            {preview === 'loading'
              ? t('settings.podcast.preview.synthesizing')
              : preview === 'playing'
                ? t('settings.podcast.preview.stop')
                : t('settings.podcast.preview')}
          </button>
        </div>
        <p className="field-hint">{t('settings.podcast.preview.hint')}</p>
      </div>
    </SectionCard>
  );
}
