/**
 * Speaker identity for the podcast transcript — the host / guest pair.
 *
 * The script prompt fixes the two roles: `A` hosts, `B` is the guest. Their
 * colours come from the theme (`.podcast-speaker-a/b` in styles.css): the
 * host takes the primary, the guest the `--speaker-b-bg/text` pair.
 */
import type { JSX } from 'react';
import { t } from '@/shared/i18n.js';

/** True for the guest (`B`) — anything that is not `B` reads as the host. */
export function isGuest(label: string): boolean {
  return label.toUpperCase() === 'B';
}

export function speakerRole(label: string): string {
  return isGuest(label) ? t('podcast.guest') : t('podcast.host');
}

/** The speaker's CSS modifier (sets `--speaker` / `--speaker-bg` on the node). */
export function speakerClass(label: string): string {
  return isGuest(label) ? 'podcast-speaker-b' : 'podcast-speaker-a';
}

/**
 * A round's avatar: the role's first character on the role's colour. Decorative
 * — the role name is printed next to every line.
 */
export function SpeakerAvatar({
  label,
  speaking,
  size = 24,
}: {
  label: string;
  speaking?: boolean;
  size?: number;
}): JSX.Element {
  return (
    <span
      className={`podcast-avatar ${speakerClass(label)}${speaking ? ' is-speaking' : ''}`}
      style={{ width: size, height: size, fontSize: Math.round(size * 0.46) }}
      aria-hidden="true"
    >
      {speakerRole(label).slice(0, 1)}
    </span>
  );
}
