/**
 * The transcript — the programme as a dialogue, synced to the audio.
 *
 * Collapsed (the default): just the line being spoken, large enough to read
 * at a glance. Expanded: every round as "avatar · role · line" — the active
 * round is highlighted and carries its own progress hairline, and a round
 * whose audio is already buffered can be clicked to play from there. The
 * list follows the active round unless the listener is scrolling it
 * themselves.
 */
import { useEffect, useRef } from 'react';
import type { CSSProperties, JSX } from 'react';
import { motion } from 'motion/react';
import { ChevronDown, Quote } from 'lucide-react';
import { t } from '@/shared/i18n.js';
import type { WebResult } from '@/shared/types';
import type { NlpRound, RoundTiming } from '@/panel/stores/podcast-store';
import { WebTraceView } from '@/panel/components/chat/WebTraceView';
import { SpeakerAvatar, speakerClass, speakerRole } from './PodcastSpeaker';

/** How long a manual scroll keeps the list from following the audio. */
const FOLLOW_PAUSE_MS = 5000;

export interface PodcastTranscriptProps {
  script: NlpRound[];
  /** Index of the round being spoken, -1 when none is yet. */
  activeRound: number;
  roundTimings: RoundTiming[];
  /** End of the buffered audio (seconds) — a round is clickable up to here. */
  bufferedEnd: number;
  currentTime: number;
  playing: boolean;
  /** The script is still being written: placeholder lines instead of rounds. */
  drafting: boolean;
  expanded: boolean;
  onToggle: () => void;
  onSeek: (index: number) => void;
  /** The selection the programme was made from, if any. */
  sourcePreview?: string;
  /** What the script's web search did (F15) — a trace under the dialogue, like an answer's. */
  web?: WebResult;
}

/**
 * One view replacing another. Only the entrance is animated: the node is
 * keyed, so the outgoing view unmounts at once (no blank gap while an exit
 * animation runs) and the new one rises in.
 */
const swap = {
  initial: { opacity: 0, y: 6 },
  animate: { opacity: 1, y: 0 },
  transition: { duration: 0.18 },
};

function CurrentLine({ round, speaking }: { round: NlpRound; speaking: boolean }): JSX.Element {
  return (
    <motion.div {...swap} className={`flex items-start gap-2.5 px-2 py-1 ${speakerClass(round.speakerLabel)}`}>
      <SpeakerAvatar label={round.speakerLabel} speaking={speaking} />
      <div className="min-w-0 flex-1">
        <span className="podcast-row-name">{speakerRole(round.speakerLabel)}</span>
        <p className="line-clamp-2 text-[13px] leading-relaxed text-foreground">{round.text}</p>
      </div>
    </motion.div>
  );
}

/** Placeholder while the script is still being written. */
function DraftLines(): JSX.Element {
  return (
    <motion.div {...swap} className="flex flex-col gap-2 px-2.5 py-1.5" aria-hidden="true">
      <div className="podcast-skeleton h-2.5 w-11" />
      <div className="podcast-skeleton h-3 w-full" />
      <div className="podcast-skeleton h-3 w-4/5" />
    </motion.div>
  );
}

type RoundListProps = Pick<
  PodcastTranscriptProps,
  'script' | 'activeRound' | 'roundTimings' | 'bufferedEnd' | 'currentTime' | 'playing' | 'onSeek' | 'web'
>;

function RoundList({
  script,
  activeRound,
  roundTimings,
  bufferedEnd,
  currentTime,
  playing,
  onSeek,
  web,
}: RoundListProps): JSX.Element {
  const activeRef = useRef<HTMLButtonElement | null>(null);
  /** Until when the list must not follow the audio (the listener scrolled). */
  const followPausedUntil = useRef(0);
  /** Scroll events caused by our own `scrollIntoView` are not the listener's. */
  const programmaticUntil = useRef(0);

  useEffect(() => {
    if (activeRound < 0 || Date.now() < followPausedUntil.current) return;
    const el = activeRef.current;
    if (!el?.scrollIntoView) return;
    programmaticUntil.current = Date.now() + 800;
    el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [activeRound]);

  return (
    <motion.div
      {...swap}
      className="podcast-transcript flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto"
      onScroll={() => {
        if (Date.now() >= programmaticUntil.current) followPausedUntil.current = Date.now() + FOLLOW_PAUSE_MS;
      }}
    >
      {script.map((round, idx) => {
        const timing = roundTimings[idx];
        const seekable = !!timing && timing.startTime <= bufferedEnd + 0.01;
        const active = idx === activeRound;
        const span = timing ? Math.max(0, timing.endTime - timing.startTime) : 0;
        const progress =
          active && timing && span > 0 ? Math.max(0, Math.min(1, (currentTime - timing.startTime) / span)) : 0;
        return (
          <button
            key={idx}
            type="button"
            ref={active ? activeRef : null}
            className={`podcast-row ${speakerClass(round.speakerLabel)}${seekable ? ' is-seekable' : ''}${active ? ' is-active' : ''}`}
            style={active ? ({ '--p': progress } as CSSProperties) : undefined}
            disabled={!seekable}
            title={seekable ? t('podcast.jumpToRound') : undefined}
            aria-current={active ? 'true' : undefined}
            onClick={() => {
              if (seekable) onSeek(idx);
            }}
          >
            <SpeakerAvatar label={round.speakerLabel} speaking={active && playing} />
            <span className="min-w-0 flex-1">
              <span className="podcast-row-name">{speakerRole(round.speakerLabel)}</span>
              <span className="podcast-row-text whitespace-pre-wrap break-words">{round.text}</span>
            </span>
            {active && <span className="podcast-row-progress" />}
          </button>
        );
      })}
      {/* Where the episode's outside facts came from — the same collapsed
          trace an answer gets, under the dialogue it belongs to. */}
      {web && web.steps.length > 0 && (
        <div className="px-2 py-1.5">
          <WebTraceView steps={web.steps} />
        </div>
      )}
    </motion.div>
  );
}

export function PodcastTranscript(p: PodcastTranscriptProps): JSX.Element {
  const {
    script,
    activeRound,
    roundTimings,
    bufferedEnd,
    currentTime,
    playing,
    drafting,
    expanded,
    onToggle,
    onSeek,
    sourcePreview,
    web,
  } = p;
  const shown = script[activeRound >= 0 ? activeRound : 0];

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {sourcePreview && !drafting && (
        <blockquote
          className="mx-3 mb-0.5 flex items-start gap-1.5 rounded-md bg-secondary/60 px-2 py-1 text-xs leading-snug text-muted-foreground"
          title={sourcePreview}
        >
          <Quote size={11} className="mt-0.5 shrink-0 opacity-70" />
          <span className="min-w-0 flex-1 truncate">{sourcePreview}</span>
        </blockquote>
      )}
      <div className="flex min-h-0 flex-1 flex-col px-1.5">
        {drafting ? (
          <DraftLines key="draft" />
        ) : !shown ? null : expanded ? (
          <RoundList
            key="full"
            script={script}
            activeRound={activeRound}
            roundTimings={roundTimings}
            bufferedEnd={bufferedEnd}
            currentTime={currentTime}
            playing={playing}
            onSeek={onSeek}
            web={web}
          />
        ) : (
          <CurrentLine
            key={`now-${activeRound >= 0 ? activeRound : 0}`}
            round={shown}
            speaking={playing && activeRound >= 0}
          />
        )}
      </div>
      {script.length > 0 && (
        <div className="flex shrink-0 justify-end px-2 pb-1.5 pt-0.5">
          <button
            type="button"
            className="podcast-transcript-toggle"
            aria-expanded={expanded}
            title={expanded ? t('podcast.transcriptHide') : t('podcast.transcriptShow')}
            onClick={onToggle}
          >
            {t('podcast.transcriptCount', { n: String(script.length) })}
            <ChevronDown size={12} />
          </button>
        </div>
      )}
    </div>
  );
}
