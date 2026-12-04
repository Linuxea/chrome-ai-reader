/**
 * Podcast section — the podcast's resource id only. It authenticates with the
 * same speech API Key as read-aloud (the TtsSection card above) and is called
 * over plain HTTP from the worker, so there is nothing else to configure: no
 * local proxy to run, no direct-mode switch.
 */
import { t } from '@/shared/i18n.js';
import { useSettingsStore } from '../settings-store';
import { SectionCard } from '../components/SectionCard';
import { TextField } from '../components/TextField';

export function PodcastSection() {
  useSettingsStore((s) => s.lang);
  const podcastResourceId = useSettingsStore((s) => s.podcastResourceId);
  const setText = useSettingsStore((s) => s.setText);
  const blurText = useSettingsStore((s) => s.blurText);

  return (
    <SectionCard title={t('settings.podcast')}>
      <TextField
        label={t('settings.podcast.resourceId')}
        value={podcastResourceId}
        onChange={(v) => setText('podcastResourceId', v)}
        onBlur={() => blurText('podcastResourceId')}
        placeholder={t('settings.podcast.resourceId.ph')}
        hint={t('settings.podcast.resourceId.hint')}
        savedKey="podcastResourceId"
      />
    </SectionCard>
  );
}
