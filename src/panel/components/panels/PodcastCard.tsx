/**
 * Podcast card — the podcast surface on the ORIGIN tab, as a programme
 * player: one player head (cover, title, transport, progress) that is the
 * SAME in every state — so the card no longer jumps between "generating",
 * "playing" and "done" — and the transcript under it (PodcastTranscript).
 *
 * Rendered purely from podcast-store: returning to the origin tab re-renders
 * it from `nowPlaying`, and switching away keeps the audio playing (other
 * tabs show the mini-player). Returns null when there is no session or the
 * active tab is not the origin tab. Mounted above the composer.
 */
import { useRef, useState } from 'react';
import type { JSX, PointerEvent as ReactPointerEvent } from 'react';
import { motion } from 'motion/react';
import { AlertCircle, Download, Loader2, Pause, Play, RotateCcw, RotateCw, X } from 'lucide-react';
import { t } from '@/shared/i18n.js';
import { formatDuration } from '@/shared/format';
import { usePodcastStore, type NowPlaying } from '@/panel/stores/podcast-store';
import { useTabsStore } from '@/panel/stores/tabs-store';
import {
  cyclePodcastRate,
  downloadPodcastAudio,
  handlePlayPause,
  mainAction,
  playbackExtent,
  retryPodcast,
  roundIndexAt,
  seekToRound,
  seekToTime,
  skipBy,
  stopPodcast,
  replayPodcast,
} from '@/panel/lib/podcast-controller';
import { PodcastCover, type CoverState } from './PodcastCover';
import { PodcastTranscript } from './PodcastTranscript';

/** A −15 s / +15 s button: the rotate icon, with the number inside its arc. */
function SkipButton({
  forward,
  disabled,
  onClick,
}: {
  forward: boolean;
  disabled: boolean;
  onClick: () => void;
}): JSX.Element {
  const Icon = forward ? RotateCw : RotateCcw;
  const label = forward ? t('podcast.forward15') : t('podcast.back15');
  return (
    <button
      type="button"
      className="podcast-ghost-btn relative"
      disabled={disabled}
      title={label}
      aria-label={label}
      onClick={onClick}
    >
      <Icon size={19} strokeWidth={1.9} />
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-1/2 mt-px text-center text-[8px] font-bold leading-none"
      >
        15
      </span>
    </button>
  );
}

export function PodcastCard(): JSX.Element | null {
  const np = usePodcastStore((s) => s.nowPlaying);
  const activeTabId = useTabsStore((s) => s.activeTabId);
  if (!np || np.originTabId !== activeTabId) return null;
  return <PodcastCardBody key={np.originTabId} np={np} />;
}

function PodcastCardBody({ np }: { np: NowPlaying }): JSX.Element {
  const playing = usePodcastStore((s) => s.playing);
  const currentTime = usePodcastStore((s) => s.currentTime);
  const duration = usePodcastStore((s) => s.duration);
  const bufferedEnd = usePodcastStore((s) => s.bufferedEnd);
  const roundTimings = usePodcastStore((s) => s.roundTimings);
  const hasAudio = usePodcastStore((s) => s.hasAudio);
  const rate = usePodcastStore((s) => s.rate);
  const [expanded, setExpanded] = useState(false);
  const barRef = useRef<HTMLDivElement | null>(null);

  const scriptPhase = np.status === 'generating_script';
  const audioPending = np.status === 'generating_audio' && !hasAudio;
  // The status turns "playing" with the FIRST chunk; the synthesis itself is
  // only over when the stream ends (a finite duration) — until then, rounds
  // keep arriving.
  const synthesizing = hasAudio && duration <= 0 && roundTimings.length < np.script.length;
  const busy = scriptPhase || audioPending || synthesizing;
  // Audio to control? (status "playing" implies the element exists.)
  const showPlayer = hasAudio || np.status === 'playing';
  // The transport is laid out from the first moment on — disabled and with
  // an indeterminate bar — so that the head keeps one height in every state.
  const showTransport = showPlayer || scriptPhase || audioPending;
  const failed = np.status === 'error';

  const activeRound = roundIndexAt(currentTime, roundTimings);
  const extent = playbackExtent({ duration, bufferedEnd, roundTimings, scriptLength: np.script.length });
  const played = extent > 0 ? Math.min(1, Math.max(0, currentTime / extent)) : 0;
  const buffered = extent > 0 ? Math.min(1, bufferedEnd / extent) : 0;
  const action = mainAction({ status: np.status, playing, currentTime, duration });
  const remaining = Math.max(0, extent - currentTime);
  const title = np.title || np.originTabTitle || t('podcast.cardTitle');
  const coverState: CoverState = scriptPhase || audioPending ? 'generating' : playing ? 'playing' : 'idle';
  // While the script's model call is searching the web (F15), that is the
  // news — "generating script" would hide the slowest part of the wait.
  const statusText = scriptPhase
    ? np.searching
      ? t('web.searching')
      : t('podcast.generatingScript')
    : np.script.length > 0
      ? t('podcast.synthesizing', { done: String(roundTimings.length), total: String(np.script.length) })
      : t('podcast.generatingAudio');

  const seekFromPointer = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const bar = barRef.current;
    if (!bar || !showPlayer) return;
    const rect = bar.getBoundingClientRect();
    if (rect.width <= 0) return;
    seekToTime(((e.clientX - rect.left) / rect.width) * extent);
  };

  const mainLabel =
    action === 'pause' ? t('podcast.pause') : action === 'replay' ? t('podcast.replay') : t('podcast.play');
  const speedLabel = t('podcast.speed');

  return (
    <motion.section
      className="podcast-card podcast-ui mx-3 mb-2 flex max-h-[60%] min-h-0 shrink basis-auto flex-col overflow-hidden rounded-xl border border-border bg-card text-sm"
      role="region"
      aria-label={t('podcast.cardTitle')}
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.2 }}
    >
      {/* --- player head: identical in every state --- */}
      <div className="podcast-head shrink-0 px-3 pb-2 pt-3">
        <div className="flex items-center gap-3">
          <PodcastCover size={48} state={coverState} emoji={np.emoji} />
          <div className="min-w-0 flex-1">
            {/* The page title stands in until the metadata call names the episode. */}
            <h3
              className="truncate text-[14px] font-semibold leading-snug text-foreground"
              title={np.description || undefined}
            >
              {title}
            </h3>
            <p className="mt-0.5 flex min-w-0 items-center gap-1 truncate text-xs text-muted-foreground">
              <span className="podcast-dot podcast-speaker-a" />
              <span className="shrink-0">{t('podcast.host')}</span>
              <span className="shrink-0 opacity-60">×</span>
              <span className="podcast-dot podcast-speaker-b" />
              <span className="shrink-0">{t('podcast.guest')}</span>
              {np.originTabTitle && (
                <span className="min-w-0 truncate">· {t('podcast.fromPage', { title: np.originTabTitle })}</span>
              )}
            </p>
          </div>
          <button
            type="button"
            className="podcast-ghost-btn -mr-1.5"
            title={t('podcast.close')}
            aria-label={t('podcast.close')}
            onClick={stopPodcast}
          >
            <X size={15} />
          </button>
        </div>

        {showTransport && (
          <>
            <div className="mt-2 grid grid-cols-[1fr_auto_1fr] items-center">
              <span />
              <div className="flex items-center gap-3">
                <SkipButton forward={false} disabled={!showPlayer} onClick={() => skipBy(-15)} />
                <button
                  type="button"
                  className="podcast-main-btn"
                  disabled={!showPlayer}
                  title={mainLabel}
                  aria-label={mainLabel}
                  onClick={() => {
                    if (action === 'replay') replayPodcast();
                    else handlePlayPause();
                  }}
                >
                  {action === 'pause' ? (
                    <Pause size={16} fill="currentColor" />
                  ) : action === 'replay' ? (
                    <RotateCcw size={16} />
                  ) : (
                    <Play size={16} fill="currentColor" className="ml-0.5" />
                  )}
                </button>
                <SkipButton forward disabled={!showPlayer} onClick={() => skipBy(15)} />
              </div>
              <div className="flex items-center justify-self-end">
                <button
                  type="button"
                  className={`podcast-rate-btn${rate !== 1 ? ' is-fast' : ''}`}
                  disabled={!showPlayer}
                  title={speedLabel}
                  aria-label={speedLabel}
                  onClick={cyclePodcastRate}
                >
                  {rate}×
                </button>
                {hasAudio && (
                  <button
                    type="button"
                    className="podcast-ghost-btn"
                    title={t('podcast.download')}
                    aria-label={t('podcast.download')}
                    onClick={downloadPodcastAudio}
                  >
                    <Download size={15} />
                  </button>
                )}
              </div>
            </div>

            <div
              ref={barRef}
              role="slider"
              tabIndex={showPlayer ? 0 : -1}
              aria-label={t('podcast.progress')}
              aria-valuemin={0}
              aria-valuemax={Math.round(extent)}
              aria-valuenow={Math.round(currentTime)}
              aria-valuetext={showPlayer ? formatDuration(currentTime) : undefined}
              className="podcast-progress relative mt-1 h-4 w-full select-none"
              onPointerDown={(e) => {
                e.currentTarget.setPointerCapture(e.pointerId);
                seekFromPointer(e);
              }}
              onPointerMove={(e) => {
                if (e.buttons > 0) seekFromPointer(e);
              }}
              onKeyDown={(e) => {
                if (e.key === 'ArrowLeft') {
                  e.preventDefault();
                  skipBy(-5);
                } else if (e.key === 'ArrowRight') {
                  e.preventDefault();
                  skipBy(5);
                }
              }}
            >
              <div className="absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-border" />
              {showPlayer ? (
                <>
                  {buffered > played && (
                    <div
                      className="podcast-progress-buffered absolute left-0 top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-primary/25"
                      style={{ width: `${buffered * 100}%` }}
                    />
                  )}
                  <div
                    className="podcast-progress-fill absolute left-0 top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-primary"
                    style={{ width: `${played * 100}%` }}
                  />
                  <div className="podcast-progress-thumb" style={{ left: `${played * 100}%` }} />
                </>
              ) : (
                <div className="podcast-track-busy" />
              )}
            </div>
            <div className="flex items-center justify-between text-[11px] tabular-nums text-muted-foreground">
              <span>{showPlayer ? formatDuration(currentTime) : '0:00'}</span>
              <span>{showPlayer ? `-${formatDuration(remaining)}` : ''}</span>
            </div>
          </>
        )}
      </div>

      {/* --- failure: said in place, with the way out --- */}
      {failed && (
        <div
          role="alert"
          className="mx-3 mb-2 flex shrink-0 items-start gap-2 rounded-lg border border-(--error-border) bg-(--error-bg) px-2.5 py-2 text-xs text-(--error-text)"
        >
          <AlertCircle size={14} className="mt-px shrink-0" />
          <span className="min-w-0 flex-1 break-words">{np.statusText || t('podcast.error')}</span>
          <button
            type="button"
            className="shrink-0 rounded-md border border-current px-2 py-0.5 font-medium transition-colors hover:bg-(--error-text) hover:text-(--card-bg)"
            onClick={() => void retryPodcast()}
          >
            {t('podcast.retry')}
          </button>
        </div>
      )}

      {/* --- the programme itself --- */}
      {(np.script.length > 0 || scriptPhase) && (
        <PodcastTranscript
          script={np.script}
          activeRound={activeRound}
          roundTimings={roundTimings}
          bufferedEnd={bufferedEnd}
          currentTime={currentTime}
          playing={playing}
          drafting={scriptPhase}
          expanded={expanded}
          onToggle={() => setExpanded((v) => !v)}
          onSeek={seekToRound}
          sourcePreview={np.sourcePreview}
          web={np.web}
        />
      )}

      {busy && (
        <div
          role="status"
          className="flex shrink-0 items-center gap-2 border-t border-border/70 px-3 py-1.5 text-xs text-muted-foreground"
        >
          <Loader2 size={13} className="shrink-0 animate-spin text-primary" />
          <span className="truncate">{statusText}</span>
        </div>
      )}
    </motion.section>
  );
}
