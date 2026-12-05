/**
 * The options page's "listen to this pair" — asks the worker to synthesize a
 * few lines with the two selected voices, and plays the mp3 that comes back.
 *
 * It IS the podcast request (background/sw-podcast.ts `previewPodcast`): the
 * only check of a voice that means anything, since which ids the endpoint
 * takes was never documented and a custom id cannot be validated any other
 * way.
 */
import { t } from '@/shared/i18n.js';
import type { PodcastNLPText } from '@/shared/protocol';
import type { PodcastPreviewSample, PodcastVoicePair } from '@/shared/podcast-voices';

/** Freshly decoded bytes — `ArrayBuffer`-backed, so they go straight into a `Blob`. */
export type PodcastPreviewBytes = Uint8Array<ArrayBuffer>;

export type PodcastPreviewResult = { ok: true; bytes: PodcastPreviewBytes } | { ok: false; message: string };

/** The sample's lines with the pair's voices — `A` is the host's, `B` the guest's. */
export function previewLines(sample: PodcastPreviewSample, pair: PodcastVoicePair): PodcastNLPText[] {
  return sample.lines.map(([role, text]) => ({ speaker: role === 'A' ? pair.host : pair.guest, text }));
}

function base64ToBytes(b64: string): PodcastPreviewBytes {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/**
 * One round trip to the worker. Never throws: a failure — the worker's
 * message, a localized key it names, a dead worker — comes back as the text
 * to show.
 */
export async function requestPodcastPreview(lines: PodcastNLPText[]): Promise<PodcastPreviewResult> {
  let response: unknown;
  try {
    response = await chrome.runtime.sendMessage({ action: 'previewPodcast', nlpTexts: lines });
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) };
  }
  const res = (response ?? {}) as Partial<{ success: boolean; audio?: string; error?: string; errorKey?: string }>;
  if (res.success && typeof res.audio === 'string' && res.audio) {
    return { ok: true, bytes: base64ToBytes(res.audio) };
  }
  const message = (res.errorKey && t(res.errorKey)) || res.error || t('podcast.audioError');
  return { ok: false, message };
}

export interface PreviewPlayer {
  /** Play a new clip; it replaces whatever was playing. `onEnd` fires when it runs out. */
  play(bytes: PodcastPreviewBytes, onEnd: () => void): void;
  /** Silence the clip and forget it (`onEnd` does not fire). */
  stop(): void;
}

/** One audio element for the page: object URLs are revoked, never leaked. */
export function createPreviewPlayer(): PreviewPlayer {
  let audio: HTMLAudioElement | null = null;
  let url: string | null = null;

  const stop = (): void => {
    if (audio) {
      audio.onended = null;
      audio.pause();
      audio = null;
    }
    if (url) URL.revokeObjectURL(url);
    url = null;
  };

  return {
    stop,
    play(bytes, onEnd) {
      stop();
      url = URL.createObjectURL(new Blob([bytes], { type: 'audio/mpeg' }));
      const el = new Audio(url);
      audio = el;
      el.onended = () => {
        if (audio !== el) return; // replaced or stopped meanwhile
        stop();
        onEnd();
      };
      void el.play().catch(() => {
        if (audio !== el) return;
        stop();
        onEnd();
      });
    },
  };
}
