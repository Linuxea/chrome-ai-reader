/**
 * Podcast mini-player — the window-global face of a podcast session while
 * the user is on a tab OTHER than the origin tab (playing in background or
 * still generating). Rendered OUTSIDE the chat area in the same slot as the
 * full card (above the composer — switching tabs swaps one for the other in
 * place); renders nothing on the origin tab and when there is no session.
 *
 * A pill: the cover tile, the episode title, the time left, play / replay
 * and close. Its title area goes back to the source tab.
 */
import type { JSX } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Pause, Play, RotateCcw, X } from 'lucide-react';
import { t } from '@/shared/i18n.js';
import { formatDuration } from '@/shared/format';
import { usePodcastStore } from '@/panel/stores/podcast-store';
import { useTabsStore } from '@/panel/stores/tabs-store';
import { activateTab } from '@/platform/tabs';
import {
  handlePlayPause,
  mainAction,
  playbackExtent,
  replayPodcast,
  stopPodcast,
} from '@/panel/lib/podcast-controller';
import { PodcastCover, type CoverState } from './PodcastCover';

export function PodcastMiniPlayer(): JSX.Element | null {
  const np = usePodcastStore((s) => s.nowPlaying);
  const playing = usePodcastStore((s) => s.playing);
  const currentTime = usePodcastStore((s) => s.currentTime);
  const duration = usePodcastStore((s) => s.duration);
  const bufferedEnd = usePodcastStore((s) => s.bufferedEnd);
  const roundTimings = usePodcastStore((s) => s.roundTimings);
  const hasAudio = usePodcastStore((s) => s.hasAudio);
  const activeTabId = useTabsStore((s) => s.activeTabId);

  // No session at all → not even the (exit-animating) wrapper is needed.
  if (!np) return null;
  const visible = np.originTabId !== activeTabId;

  // Nothing to control until the first chunk of audio arrives.
  const pending = np.status === 'generating_script' || (np.status === 'generating_audio' && !hasAudio);
  const action = mainAction({ status: np.status, playing, currentTime, duration });
  const coverState: CoverState = pending ? 'generating' : playing ? 'playing' : 'idle';
  const extent = playbackExtent({ duration, bufferedEnd, roundTimings, scriptLength: np.script.length });
  const subtitle = pending
    ? t('podcast.miniGenerating')
    : hasAudio
      ? `-${formatDuration(Math.max(0, extent - currentTime))}`
      : '';
  const mainLabel = pending
    ? t('podcast.miniGenerating')
    : action === 'pause'
      ? t('podcast.pause')
      : action === 'replay'
        ? t('podcast.replay')
        : t('podcast.play');

  return (
    <AnimatePresence initial={false}>
      {visible && (
        <motion.div
          key="podcast-mini"
          className="podcast-ui mx-3 mb-2 flex h-12 shrink-0 items-center gap-2.5 rounded-full border border-border bg-card py-1.5 pl-1.5 pr-1 shadow-sm"
          role="region"
          aria-label={t('podcast.cardTitle')}
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: 8 }}
          transition={{ duration: 0.18 }}
        >
          <PodcastCover size={36} state={coverState} emoji={np.emoji} />
          <button
            type="button"
            className="min-w-0 flex-1 cursor-pointer rounded-full border-0 bg-none px-1 py-0.5 text-left"
            title={t('podcast.miniBack')}
            onClick={() => void activateTab(np.originTabId)}
          >
            <div className="truncate text-xs font-semibold leading-snug text-foreground">
              {np.title || np.originTabTitle || t('podcast.cardTitle')}
            </div>
            {subtitle && <div className="truncate text-[11px] leading-snug text-muted-foreground">{subtitle}</div>}
          </button>
          <button
            type="button"
            className={`podcast-main-btn podcast-sm${pending ? ' is-pending' : ''}`}
            disabled={pending}
            aria-disabled={pending}
            title={mainLabel}
            aria-label={mainLabel}
            onClick={() => {
              if (pending) return;
              if (action === 'replay') replayPodcast();
              else handlePlayPause();
            }}
          >
            {pending ? (
              <span className="podcast-eq podcast-mini-busy" aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
            ) : action === 'pause' ? (
              <Pause size={12} fill="currentColor" />
            ) : action === 'replay' ? (
              <RotateCcw size={12} />
            ) : (
              <Play size={12} fill="currentColor" className="ml-px" />
            )}
          </button>
          <button
            type="button"
            className="podcast-ghost-btn podcast-sm"
            title={t('podcast.close')}
            aria-label={t('podcast.close')}
            onClick={stopPodcast}
          >
            <X size={13} />
          </button>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
