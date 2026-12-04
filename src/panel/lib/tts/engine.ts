/**
 * Pipelined TTS synthesis engine.
 *
 * Owns ordering, backpressure, retries and the segment audio cache for BOTH
 * the player (live playback) and the downloader (whole-message fetch):
 *
 *  - up to `maxInflight` (2) segments synthesize concurrently, so segment N+1
 *    is already in flight (or cached) while segment N plays — no gaps
 *  - completed segments are delivered strictly in order via `onSegmentAudio`
 *    (each payload is ONE segment's complete mp3 — the consumer decodes it
 *    independently; concatenated mp3s on a shared MediaSource timeline jump
 *    when a later file's headers force a timeline repair under the playhead)
 *  - backpressure: with > `lookaheadMs` of playable audio ahead of the
 *    playhead, no NEW synthesis starts (bounded waste when the user stops
 *    early; the download mode probes 0 and is never throttled)
 *  - one retry per segment before failing the whole playback (always safe:
 *    nothing is delivered before a segment completes)
 *  - every completed segment mp3 is written to the shared cache and reused
 *    on hit — replays cost nothing
 *
 * The network itself is `./transport.ts` (豆包语音合成 3.0: one WebSocket
 * session per mode, HTTP as the fallback) — called in-process, so there is no
 * port and no service worker on this path.
 */

import type { TtsConfig } from '@/shared/tts-params';
import { DEFAULT_TTS_VOICE, TTS_MODEL_ID } from '@/shared/tts-params';
import { ttsCacheKey, getCachedSegmentAudio, putSegmentAudio } from '@/shared/tts-cache';
import { readSettings, type Settings } from '@/platform/settings';
import { synthesizeBatch, TtsError, type TtsMode } from './transport';

export interface TTSEngineOptions {
  /** Synthesis settings: credentials, language, and the voice the cache key is namespaced by. */
  config: Promise<TtsConfig>;
  /** Concurrent synthesis requests per engine (default 2). */
  maxInflight?: number;
  /** Stop dispatching new syntheses beyond this much playable audio (default 30s). */
  lookaheadMs?: number;
  /** Backpressure probe: ms of playable audio ahead of the playhead (null = unknown). */
  getBufferedAheadMs?: () => number | null;
  /**
   * `play` (default) keeps ONE socket for consecutive segments — they share a
   * session; `download` runs two in parallel (speed matters there,
   * continuity does not).
   */
  mode?: TtsMode;
  /** Completed segments' mp3, delivered strictly in order (empty ones skipped). */
  onSegmentAudio: (bytes: ArrayBuffer) => void;
  /** All segments delivered AND input ended — nothing more will arrive. */
  onDrained: () => void;
  /**
   * Unrecoverable failure (retry exhausted) — caller should stop everything.
   * `errorKey`, when set, is an i18n key naming the failure class (e.g. the
   * TTS credentials are missing) — the raw `message` alone cannot tell that
   * apart from an upstream refusal.
   */
  onError: (message: string, errorKey?: string) => void;
}

type SegState = 'pending' | 'synthesizing' | 'ready' | 'delivered';

interface Segment {
  text: string;
  state: SegState;
  retries: number;
  /** Accumulated mp3 bytes of the in-flight segment (joined on delivery). */
  bytes: ArrayBuffer[];
  byteLen: number;
  /** Cancels the synthesis in flight (stop, retry). */
  abort: AbortController | null;
  timer: ReturnType<typeof setTimeout> | null;
}

const RETRY_DELAY_MS = 300;

export class TTSSynthEngine {
  private readonly opts: Required<
    Pick<TTSEngineOptions, 'maxInflight' | 'lookaheadMs' | 'getBufferedAheadMs' | 'mode'>
  > &
    TTSEngineOptions;
  private segs: Segment[] = [];
  private inflight = 0;
  private nextDeliver = 0;
  private inputEnded = false;
  private aborted = false;
  private drainedFired = false;

  constructor(opts: TTSEngineOptions) {
    this.opts = {
      maxInflight: 2,
      lookaheadMs: 30_000,
      getBufferedAheadMs: () => null,
      mode: 'play',
      ...opts,
    };
  }

  /** Finalize one segment's (already stripped) text. */
  enqueue(text: string): void {
    if (this.aborted || this.inputEnded) return;
    const t = text.trim();
    if (!t) return;
    this.segs.push({ text: t, state: 'pending', retries: 0, bytes: [], byteLen: 0, abort: null, timer: null });
    this.maybeDispatch();
  }

  /** No more text will arrive — enables onDrained once everything is delivered. */
  endInput(): void {
    if (this.aborted) return;
    this.inputEnded = true;
    this.maybeDispatch();
    this.checkDrained();
  }

  /** Playback advanced — re-evaluate backpressure. */
  notifyProgress(): void {
    if (!this.aborted) this.maybeDispatch();
  }

  /** Full stop: cancel every synthesis in flight and every retry. No callbacks fire afterwards. */
  abort(): void {
    if (this.aborted) return;
    this.aborted = true;
    for (const s of this.segs) {
      if (s.timer) clearTimeout(s.timer);
      s.abort?.abort();
    }
    this.segs = [];
    this.inflight = 0;
  }

  // --- dispatch -------------------------------------------------------------

  private maybeDispatch(): void {
    if (this.aborted) return;
    const ahead = this.opts.getBufferedAheadMs();
    if (ahead != null && ahead > this.opts.lookaheadMs) return;
    for (const s of this.segs) {
      if (this.inflight >= this.opts.maxInflight) return;
      if (s.state !== 'pending') continue;
      void this.startSegment(s);
    }
  }

  private async startSegment(s: Segment): Promise<void> {
    s.state = 'synthesizing';
    this.inflight++;
    try {
      const config = await this.opts.config;
      if (this.aborted || s.state !== 'synthesizing') return;
      if (!config.apiKey) {
        // A key-only error (no API detail) still leaves a trace in the log.
        this.failSegment(s, 'error.noTtsConfig', 'error.noTtsConfig');
        return;
      }
      const key = await ttsCacheKey(config, s.text);
      const cached = await getCachedSegmentAudio(key);
      if (this.aborted || s.state !== 'synthesizing') return;
      if (cached) {
        s.bytes = [await cached.arrayBuffer()];
        s.byteLen = s.bytes[0].byteLength;
        this.finishSegment(s);
        return;
      }
      await this.synthesize(s, config, key);
    } catch (e) {
      this.failSegment(s, e instanceof Error ? e.message : String(e), e instanceof TtsError ? e.errorKey : undefined);
    }
  }

  /** One cache miss over the transport; the complete mp3 lands in the cache. */
  private async synthesize(s: Segment, config: TtsConfig, key: string): Promise<void> {
    const abort = new AbortController();
    s.abort = abort;
    const chunks: ArrayBuffer[] = [];
    let byteLen = 0;
    await synthesizeBatch(config, s.text, {
      mode: this.opts.mode,
      onChunk: (bytes) => {
        if (abort.signal.aborted) return; // stopped or retried meanwhile
        chunks.push(bytes);
        byteLen += bytes.byteLength;
      },
      signal: abort.signal,
    });
    if (abort.signal.aborted) return; // nothing of this attempt is kept
    s.bytes = chunks;
    s.byteLen = byteLen;
    // Cache the complete segment mp3 (Blob snapshots the bytes synchronously).
    if (s.byteLen > 0) void putSegmentAudio(key, new Blob(s.bytes, { type: 'audio/mpeg' }));
    this.finishSegment(s);
  }

  // --- ordered delivery -------------------------------------------------------

  private finishSegment(s: Segment): void {
    s.state = 'ready';
    this.inflight--;
    this.deliverReady();
    this.maybeDispatch();
    this.checkDrained();
  }

  /** Deliver completed segments strictly in order, as one mp3 each. */
  private deliverReady(): void {
    while (this.nextDeliver < this.segs.length && this.segs[this.nextDeliver].state === 'ready') {
      const s = this.segs[this.nextDeliver];
      if (s.byteLen > 0) this.opts.onSegmentAudio(concatBytes(s.bytes));
      s.bytes = [];
      s.state = 'delivered';
      this.nextDeliver++;
    }
  }

  private checkDrained(): void {
    if (this.drainedFired || this.aborted) return;
    if (this.inputEnded && this.nextDeliver >= this.segs.length) {
      this.drainedFired = true;
      this.opts.onDrained();
    }
  }

  // --- failures ----------------------------------------------------------------

  private failSegment(s: Segment, message: string, errorKey?: string): void {
    s.abort?.abort();
    s.abort = null;
    if (this.aborted) return;
    this.inflight--;
    // Safe to retry: nothing is delivered before a segment completes.
    if (s.retries < 1) {
      s.retries++;
      s.state = 'pending';
      s.bytes = [];
      s.byteLen = 0;
      this.maybeDispatch();
      s.timer = setTimeout(() => {
        s.timer = null;
        if (!this.aborted && s.state === 'pending') void this.startSegment(s);
      }, RETRY_DELAY_MS);
      return;
    }
    this.abort();
    this.opts.onError(message, errorKey);
  }
}

function concatBytes(pieces: ArrayBuffer[]): ArrayBuffer {
  const total = pieces.reduce((n, b) => n + b.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const b of pieces) {
    out.set(new Uint8Array(b), off);
    off += b.byteLength;
  }
  return out.buffer as ArrayBuffer;
}

/** Stored synthesis settings with defaults for what is unset (empty key = not configured). */
export function ttsConfigFromSettings(s: Partial<Settings>): TtsConfig {
  return {
    apiKey: s.speechApiKey || '',
    voiceId: s.ttsVoice || DEFAULT_TTS_VOICE,
    modelId: TTS_MODEL_ID,
    // The API recommends an explicit language_code. Answers follow the UI
    // language (the persona prompts do), so that is where it is taken from.
    language: s.language === 'en' ? 'en' : 'zh',
  };
}

/** The synthesis settings of one playback — defaults when settings cannot be read. */
export function getTtsConfig(): Promise<TtsConfig> {
  return readSettings(['speechApiKey', 'ttsVoice', 'language'])
    .then(ttsConfigFromSettings)
    .catch(() => ttsConfigFromSettings({}));
}
