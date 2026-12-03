/**
 * Podcast section — the podcast API still authenticates the old-console way
 * (App ID + Access Token), so it keeps its own credentials apart from TTS's
 * API Key; plus its resource id and the direct-mode toggle (F13).
 */
import { t } from '@/shared/i18n.js';
import { useSettingsStore } from '../settings-store';
import { SectionCard } from '../components/SectionCard';
import { TextField } from '../components/TextField';
import { ToggleRow } from '../components/ToggleRow';

export function PodcastSection() {
  useSettingsStore(s => s.lang);
  const ttsAppId = useSettingsStore(s => s.ttsAppId);
  const ttsAccessKey = useSettingsStore(s => s.ttsAccessKey);
  const podcastResourceId = useSettingsStore(s => s.podcastResourceId);
  const podcastDirect = useSettingsStore(s => s.podcastDirect);
  const setText = useSettingsStore(s => s.setText);
  const blurText = useSettingsStore(s => s.blurText);
  const setToggle = useSettingsStore(s => s.setToggle);

  return (
    <SectionCard title={t('settings.podcast')}>
      <TextField
        label={t('settings.podcast.appId')}
        value={ttsAppId}
        onChange={v => setText('ttsAppId', v)}
        onBlur={() => blurText('ttsAppId')}
        placeholder={t('settings.podcast.appId.ph')}
        hint={t('settings.podcast.appId.hint')}
        savedKey="ttsAppId"
      />
      <TextField
        label={t('settings.podcast.accessKey')}
        value={ttsAccessKey}
        onChange={v => setText('ttsAccessKey', v)}
        onBlur={() => blurText('ttsAccessKey')}
        placeholder={t('settings.podcast.accessKey.ph')}
        password
        savedKey="ttsAccessKey"
      />
      <TextField
        label={t('settings.podcast.resourceId')}
        value={podcastResourceId}
        onChange={v => setText('podcastResourceId', v)}
        onBlur={() => blurText('podcastResourceId')}
        placeholder={t('settings.podcast.resourceId.ph')}
        hint={t('settings.podcast.resourceId.hint')}
        savedKey="podcastResourceId"
      />
      <ToggleRow
        label={t('settings.podcast.direct')}
        checked={podcastDirect}
        onChange={v => setToggle('podcastDirect', v)}
        hint={t('settings.podcast.direct.hint')}
      />
    </SectionCard>
  );
}
