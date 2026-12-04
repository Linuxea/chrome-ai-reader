/**
 * The cover tile — what makes the card read as a programme at a glance.
 *
 * A theme-coloured gradient carrying the episode's emoji (the metadata
 * call's pick) on a frosted disc, or the default icon; a four-bar equaliser
 * badge on the corner while audio plays, and a breathing ring around the
 * tile; a shimmer while the programme is still being written. No assets —
 * every colour is a theme token, so all six theme variants work. Decorative
 * (aria-hidden).
 */
import type { JSX } from 'react';
import { Podcast as PodcastIcon } from 'lucide-react';

export type CoverState = 'idle' | 'playing' | 'generating';

export function PodcastCover({
  size = 48,
  state,
  emoji,
}: {
  size?: number;
  state: CoverState;
  emoji?: string;
}): JSX.Element {
  const glyph = Math.round(size * 0.46);
  return (
    <span className={`podcast-cover-wrap is-${state}`} style={{ width: size, height: size }}>
      <span className={`podcast-cover is-${state}`} aria-hidden="true">
        {emoji ? (
          <span className="podcast-cover-emoji" style={{ fontSize: glyph }}>
            {emoji}
          </span>
        ) : (
          <PodcastIcon size={glyph} strokeWidth={1.9} />
        )}
      </span>
      {state === 'playing' && (
        <span className="podcast-eq podcast-cover-eq" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
      )}
    </span>
  );
}
