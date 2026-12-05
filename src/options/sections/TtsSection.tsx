/**
 * TTS section — 豆包语音合成 3.0: the API Key, the voice, the autoplay toggle
 * and the segment audio cache (IndexedDB, shared with the panel's player and
 * downloads). The podcast shares that API Key (PodcastSection: the two host
 * voices — which are NOT these 3.0 voices, the podcast endpoint refuses them).
 */
import { useCallback, useEffect, useState } from 'react';
import { t } from '@/shared/i18n.js';
import { formatBytes } from '@/shared/format';
import { clearTtsCache, estimateTtsCacheBytes } from '@/shared/tts-cache';
import { DEFAULT_TTS_VOICE } from '@/shared/tts-params';
import { useSettingsStore } from '../settings-store';
import { SectionCard } from '../components/SectionCard';
import { TextField } from '../components/TextField';
import { ToggleRow } from '../components/ToggleRow';

export function TtsSection() {
  useSettingsStore((s) => s.lang);
  const speechApiKey = useSettingsStore((s) => s.speechApiKey);
  const ttsVoice = useSettingsStore((s) => s.ttsVoice);
  const ttsAutoPlay = useSettingsStore((s) => s.ttsAutoPlay);
  const setText = useSettingsStore((s) => s.setText);
  const blurText = useSettingsStore((s) => s.blurText);
  const setToggle = useSettingsStore((s) => s.setToggle);

  const [cacheSize, setCacheSize] = useState<string>('–');
  const [clearing, setClearing] = useState(false);

  const refreshCacheSize = useCallback(async () => {
    try {
      setCacheSize(formatBytes(await estimateTtsCacheBytes()));
    } catch {
      setCacheSize('–');
    }
  }, []);

  useEffect(() => {
    void refreshCacheSize();
  }, [refreshCacheSize]);

  const onClearCache = async () => {
    setClearing(true);
    try {
      await clearTtsCache();
      await refreshCacheSize();
      useSettingsStore.getState().pushStatus(t('status.ttsCacheCleared'), 'success');
    } catch {
      useSettingsStore.getState().pushStatus(t('status.ttsCacheCleared'), 'error');
    } finally {
      setClearing(false);
    }
  };

  return (
    <SectionCard title={t('settings.tts')}>
      <TextField
        label={t('settings.tts.apiKey')}
        value={speechApiKey}
        onChange={(v) => setText('speechApiKey', v)}
        onBlur={() => blurText('speechApiKey')}
        placeholder={t('settings.tts.apiKey.ph')}
        hint={t('settings.tts.apiKey.hint')}
        password
        savedKey="speechApiKey"
      />
      <TextField
        label={t('settings.tts.voice')}
        value={ttsVoice}
        onChange={(v) => setText('ttsVoice', v)}
        onBlur={() => blurText('ttsVoice')}
        placeholder={DEFAULT_TTS_VOICE}
        hint={<span dangerouslySetInnerHTML={{ __html: t('settings.tts.voice.hint') }} />}
        savedKey="ttsVoice"
      />

      <ToggleRow
        label={t('settings.tts.autoPlay')}
        checked={ttsAutoPlay}
        onChange={(v) => setToggle('ttsAutoPlay', v)}
      />

      <div className="form-group">
        <label className="field-label">
          <span>{t('settings.tts.cache')}</span>
        </label>
        <p className="field-hint">{cacheSize}</p>
        <div>
          <button type="button" className="refresh-btn" onClick={() => void onClearCache()} disabled={clearing}>
            {t('settings.tts.cache.clear')}
          </button>
        </div>
        <p className="field-hint">{t('settings.tts.cache.hint')}</p>
      </div>
    </SectionCard>
  );
}
