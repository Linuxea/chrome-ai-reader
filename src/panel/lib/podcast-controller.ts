/**
 * Podcast controller — React port of `side_panel/features/podcast/`
 * (index.ts + script.ts + audio.ts + now-playing.ts orchestration).
 *
 * One podcast stream exists per side-panel window: the chrome Port pair,
 * the HTMLAudioElement + MediaSource pipeline and the byte buffers live as
 * module-level singletons here (exactly like the legacy audio.ts), while
 * every UI-visible fact is written into `podcast-store` — components
 * derive from the store, so the legacy DOM tricks (card reattachment on
 * PODCAST_REBUILD_REQUEST, `_activeCard` pointers, cached progress refs)
 * are simply unnecessary: returning to the origin tab re-renders the card
 * from `nowPlaying`, and switching away never stops playback.
 *
 * Kept verbatim from the legacy implementation:
 * - click flow: guards → attachments → selection-or-page text →
 *   ensurePageContent → LLM script (dual port, disconnect-resilient) →
 *   JSON parse with repair + regex fallback → audio port (base64 chunks,
 *   ordered MSE queue, per-round timings) → MediaSource playback;
 * - the isPodcastGenerating flag lives on the ORIGIN tab (may be a
 *   background tab when the user switches away mid-generation);
 * - TTS mutual exclusion in both directions: starting a podcast stops TTS
 *   (defensive call into tts-controller), and a TTS start signals
 *   `stopPodcastForTTS()` — cancel while generating, pause-keep-buffers
 *   while playing (replay/download stay available).
 *
 * Player primitives (the redesigned card): seeking is by TIME and clamped
 * to the buffered range — the element has no duration until the stream
 * ends — the bar is drawn against `playbackExtent()`, and the playback
 * rate is the store's `rate` (memory-only, survives sessions).
 */
import { t, getCurrentLang } from '@/shared/i18n.js';
import { getPrompt } from '@/shared/prompts';
import { stripMarkdownFence, extractJsonObject, repairLLMJson } from '@/shared/json-repair';
import { downloadFile } from '@/shared/download';
import { safePortDisconnect, safeEndOfStream } from '@/shared/chrome-helpers';
import type { PodcastLLMRequest } from '@/shared/protocol';
import type { WebResult } from '@/shared/types';
import { PODCAST_DEFAULT_VOICES, resolvePodcastVoices, type PodcastVoicePair } from '@/shared/podcast-voices';
import { openAIChatPort, openPodcastLLMPort, openPodcastAudioPort } from '@/platform/ports';
import { readSettings } from '@/platform/settings';
import * as core from '@/panel/state';
import { ensurePageContent } from '@/panel/lib/page-extractor';
// Defensive on purpose: tts-controller is authored concurrently with this
// file. The double cast keeps working whether or not `stopAllTTS` exists.
import * as ttsController from '@/panel/lib/tts-controller';
import {
  usePodcastStore,
  getNowPlaying,
  isNowPlayingGenerating,
  subscribePodcastStop,
  stopPodcastForTTS,
  type NlpRound,
  type PodcastStatus,
  type RoundTiming,
} from '@/panel/stores/podcast-store';
import { useTabsStore } from '@/panel/stores/tabs-store';
import { useUIStore } from '@/panel/stores/ui-store';
import { useComposerStore } from '@/panel/stores/composer-store';

// --- constants (duplicated from features/podcast/constants.ts — that file
// sits in a layer panel/ may not import) --------------------------------------

/**
 * The script has two speakers: `A` hosts, `B` is the guest. Which VOICE each
 * one is comes from the settings, per podcast (loadPodcastSettings →
 * resolvePodcastVoices); this pair is what an unset setting means, and what
 * the parse helpers use when no other pair is passed.
 */
const DEFAULT_VOICES: Readonly<PodcastVoicePair> = PODCAST_DEFAULT_VOICES;
/**
 * Playback-rate steps — the same ladder as the read-aloud player's
 * (`lib/tts/player.ts` `TTS_SPEED_STEPS`), copied rather than imported so
 * the podcast does not pull in the TTS player module for four numbers.
 */
export const PODCAST_RATE_STEPS = [1, 1.25, 1.5, 2] as const;

// --- pure helpers (exported for tests) ----------------------------------------

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/** Index of the transcript round covering `time` (-1 when unknown). */
export function roundIndexAt(time: number, timings: RoundTiming[]): number {
  if (timings.length === 0) return -1;
  for (let i = 0; i < timings.length; i++) {
    if (time >= timings[i].startTime && time < timings[i].endTime) return i;
  }
  if (time >= timings[timings.length - 1].endTime) return timings.length - 1;
  return -1;
}

/**
 * The voice that speaks a script label: `A` is the host, anything else reads
 * as the guest (PodcastSpeaker.tsx decides the role the same way).
 */
function voiceForLabel(label: string, voices: Readonly<PodcastVoicePair>): string {
  return label.trim().toUpperCase() === 'A' ? voices.host : voices.guest;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function validateAndMapRounds(parsed: any, voices: Readonly<PodcastVoicePair> = DEFAULT_VOICES): NlpRound[] {
  if (!parsed.rounds || !Array.isArray(parsed.rounds) || parsed.rounds.length === 0)
    throw new Error('Empty rounds array');
  return parsed.rounds.map((round: { speaker?: string; text?: string }) => {
    if (!round.speaker || !round.text) throw new Error('Missing speaker or text in round');
    const speakerLabel = round.speaker.toUpperCase();
    const speaker = voiceForLabel(speakerLabel, voices);
    const text = (round.text || '').slice(0, 280);
    return { speaker, text, speakerLabel };
  });
}

/** Last-resort extractor: scan the raw text for "speaker":"A" pairs when the
 *  JSON is too broken for even the repaired parse. */
export function extractRoundsFallback(
  jsonStr: string,
  voices: Readonly<PodcastVoicePair> = DEFAULT_VOICES
): NlpRound[] {
  const rounds: NlpRound[] = [];
  const speakerRe = /"speaker"\s*:\s*"(A|B)"/g;
  let m: RegExpExecArray | null;
  while ((m = speakerRe.exec(jsonStr)) !== null) {
    const letter = m[1];
    const rest = jsonStr.substring(m.index + m[0].length);
    const prefix = rest.match(/^\s*,\s*"text"\s*:\s*"/);
    if (!prefix) continue;
    const src = rest.substring(prefix[0].length);
    let text = '',
      i = 0;
    while (i < src.length) {
      if (src[i] === '\\') {
        text += src.substring(i, i + 2);
        i += 2;
        continue;
      }
      if (src[i] === '"' && /^\s*\}/.test(src.substring(i + 1))) break;
      text += src[i];
      i++;
    }
    text = text
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t')
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\');
    const speaker = voiceForLabel(letter, voices);
    text = text.slice(0, 280);
    if (text) rounds.push({ speaker, text, speakerLabel: letter });
  }
  return rounds;
}

/** Parse the LLM's script output: fence strip → object extraction → parse →
 *  repair → regex fallback. Throws when nothing yields a usable round list. */
export function parsePodcastScript(
  fullScript: string,
  voices: Readonly<PodcastVoicePair> = DEFAULT_VOICES
): NlpRound[] {
  let jsonStr = stripMarkdownFence(fullScript);
  const jsonMatch = extractJsonObject(jsonStr, 'rounds');
  if (!jsonMatch) throw new Error('No JSON found in script');
  jsonStr = jsonMatch;

  try {
    return validateAndMapRounds(JSON.parse(jsonStr), voices);
  } catch (originalError) {
    const repaired = repairLLMJson(jsonStr);
    try {
      return validateAndMapRounds(JSON.parse(repaired), voices);
    } catch {
      const rounds = extractRoundsFallback(jsonStr, voices);
      if (rounds.length > 0) return rounds;
      throw new Error(`Invalid JSON: ${(originalError as Error).message}`);
    }
  }
}

/** Derive a filesystem-safe title from the first rounds' text. */
export function extractPodcastTitle(rounds: NlpRound[]): string {
  if (!rounds || rounds.length === 0) return '';
  const firstTexts = rounds
    .slice(0, 3)
    .map((r) => (r.text || '').trim())
    .filter(Boolean)
    .join(' ');
  let title = firstTexts
    .replace(/[，。！？、；："'「」『』【】（）《》—…\s]+/g, ' ')
    .trim()
    .slice(0, 60);
  if (title.length > 30) {
    const lastPunct = title.lastIndexOf(' ', 30);
    title = title.slice(0, lastPunct > 0 ? lastPunct : 30);
  }
  return title.replace(/[/\\:*?"<>|]/g, '_').trim();
}

/**
 * The length the progress bar is drawn against. The audio element's own
 * duration is 0 until the stream has ENDED: an open MediaSource has none
 * (NaN right after the first append, Infinity after that — measured
 * 2026-12-04 on Chrome for Testing 156 with a real mp3), and the API streams
 * the audio while it still synthesizes, so most of a session has no real
 * total. Until then: the mean length of the synthesized rounds × the number
 * of rounds, never below what is already buffered. While the first round is
 * still in flight, all there is, is part of it — that partial length stands
 * in for the mean.
 */
export function playbackExtent(p: {
  duration: number;
  bufferedEnd: number;
  roundTimings: RoundTiming[];
  scriptLength: number;
}): number {
  if (p.duration > 0) return p.duration;
  const done = p.roundTimings.length;
  if (p.scriptLength > 0 && (done > 0 || p.bufferedEnd > 0)) {
    const mean =
      done > 0
        ? p.roundTimings.reduce((sum, r) => sum + Math.max(0, r.endTime - r.startTime), 0) / done
        : p.bufferedEnd;
    return Math.max(p.bufferedEnd, mean * p.scriptLength);
  }
  return p.bufferedEnd;
}

/** What the player's one main button does in the current state. */
export type PodcastMainAction = 'pause' | 'play' | 'replay';

/**
 * "done" AT THE END means the programme ran out → the button replays it.
 * "done" elsewhere only happens when TTS stopped the podcast mid-way → it
 * was merely paused, and the button resumes it.
 */
export function mainAction(s: {
  status: PodcastStatus;
  playing: boolean;
  currentTime: number;
  duration: number;
}): PodcastMainAction {
  if (s.playing) return 'pause';
  const atEnd = s.status === 'done' && s.duration > 0 && s.currentTime >= s.duration - 0.75;
  return atEnd ? 'replay' : 'play';
}

/**
 * The cover pictograph the metadata call may return: exactly its FIRST
 * grapheme, and only when that grapheme starts with a pictograph — a stray
 * word, a digit or a hashtag must not be drawn as a 24px "cover" — and never
 * longer than a ZWJ sequence needs. Anything else → undefined (default icon).
 */
export function pickCoverEmoji(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let grapheme = Array.from(trimmed)[0]!;
  if (typeof Intl.Segmenter === 'function') {
    const segments = new Intl.Segmenter('zh', { granularity: 'grapheme' }).segment(trimmed);
    const first = segments[Symbol.iterator]().next().value;
    if (first) grapheme = first.segment;
  }
  if (Array.from(grapheme).length > 12) return undefined;
  return /^\p{Extended_Pictographic}/u.test(grapheme) ? grapheme : undefined;
}

// --- ordered byte queue (MSE feeds one appendBuffer at a time) -----------------

export interface ChunkSink {
  append: (chunk: ArrayBuffer) => void;
}

/**
 * FIFO queue feeding a SourceBuffer: at most one append in flight, next
 * chunk pumped on `notifyAppendEnd()` (the sourcebuffer's `updateend`).
 * Chunks may arrive faster than the sink accepts them — order is still
 * delivery order, and NOTHING is dropped. (It used to be capped at 50 with
 * the oldest chunk dropped. The worker relays a whole network read as a
 * burst of port messages, so a burst of a few hundred chunks overflowed it:
 * measured 2026-12-04 in a real browser, one 469-chunk burst lost 40% of
 * the audio. Memory is no reason for a cap — the controller keeps a copy of
 * every chunk for the download anyway, so the queue is at most the
 * not-yet-appended part of what is held already.)
 * `canAccept` gates the pre-`sourceopen` window: chunks are held until the
 * SourceBuffer exists. `whenIdle()` resolves at the next moment with nothing
 * queued and nothing in flight — the only point where the stream may be
 * ended.
 */
export class OrderedChunkQueue {
  private _queue: ArrayBuffer[] = [];
  private _appending = false;
  private _idleWaiters: (() => void)[] = [];

  constructor(
    private readonly _sink: ChunkSink,
    private readonly _canAccept: () => boolean = () => true
  ) {}

  get length(): number {
    return this._queue.length;
  }
  get appending(): boolean {
    return this._appending;
  }
  /** Nothing queued and nothing in flight. */
  get idle(): boolean {
    return !this._appending && this._queue.length === 0;
  }
  /** Snapshot of the not-yet-appended chunks (tests). */
  get pending(): ArrayBuffer[] {
    return this._queue.slice();
  }

  push(chunk: ArrayBuffer): void {
    this._queue.push(chunk);
    this.pump();
  }

  /** The sink finished (or failed) one append — feed the next chunk. */
  notifyAppendEnd(): void {
    this._appending = false;
    this.pump();
  }

  /** Resolves once the queue is idle — right away when it already is. */
  whenIdle(): Promise<void> {
    if (this.idle) return Promise.resolve();
    return new Promise((resolve) => {
      this._idleWaiters.push(resolve);
    });
  }

  pump(): void {
    // A loop: a sink that throws must not stall the chunks queued behind the
    // lost one (waiting for the next push did), and a queue can be long.
    while (!this._appending && this._queue.length > 0 && this._canAccept()) {
      const chunk = this._queue.shift()!;
      try {
        this._sink.append(chunk);
        this._appending = true;
      } catch (e) {
        // Synchronous throw: the chunk is lost (already shifted), the rest
        // keeps flowing.
        console.error('[Podcast] appendBuffer error:', e);
      }
    }
    if (this.idle && this._idleWaiters.length > 0) {
      const waiters = this._idleWaiters;
      this._idleWaiters = [];
      for (const w of waiters) w();
    }
  }
}

// --- window-global singletons --------------------------------------------------

let llmPort: chrome.runtime.Port | null = null;
let audioPort: chrome.runtime.Port | null = null;
let audioEl: HTMLAudioElement | null = null;
let mediaSource: MediaSource | null = null;
let sourceBuffer: SourceBuffer | null = null;
let chunkQueue: OrderedChunkQueue | null = null;
/**
 * True from opening the audio port until its session is settled (`done`,
 * `error`, a teardown). In between, the port going away means the worker's
 * end died mid-synthesis. (`isNowPlayingGenerating()` cannot tell: the
 * status turns "playing" with the FIRST chunk, long before synthesis is
 * over — so that guard made the disconnect handling dead code.)
 */
let audioSessionOpen = false;
/** Every received chunk (copies) — the download payload, kept across a
 *  graceful TTS stop so replay/download still work. */
let audioChunks: ArrayBuffer[] = [];
let podcastTitle = '';
let cancelled = false;
/** The tab that started the in-flight session — the isPodcastGenerating
 *  flag must be cleared THERE even if the user switched tabs mid-flow and
 *  nowPlaying is not set yet (extraction phase). */
let sessionOriginTabId: number | null = null;
/** Resolves the pending script promise when a stop tears the port down (our
 *  own disconnect() never fires our onDisconnect — see stream-controller). */
let resolveScriptPromise: (() => void) | null = null;
let playPromise: Promise<void> | null = null;

interface ScriptPortMessage {
  type: string;
  content?: string;
  error?: string;
  errorKey?: string;
  /** On `done`: what the script's web search did (F15) — absent when it did not search. */
  web?: WebResult;
}
interface AudioPortMessage {
  type: string;
  data?: string;
  audioDuration?: number;
  startTime?: number;
  endTime?: number;
  error?: string;
  errorKey?: string;
}

function store(): ReturnType<typeof usePodcastStore.getState> {
  return usePodcastStore.getState();
}

function setStatus(status: PodcastStatus, statusText?: string): void {
  store().updateNowPlaying({ status, statusText });
}

/**
 * Clear the isPodcastGenerating flag on the ORIGIN tab (which may differ
 * from the active tab when the user switched away mid-generation), falling
 * back to the active tab when no origin is tracked yet.
 */
function resetPodcastState(): void {
  const np = getNowPlaying();
  const originTabId = np?.originTabId ?? sessionOriginTabId;
  if (originTabId != null) {
    const ts = core.getStateForTab(originTabId);
    if (ts) {
      ts.isPodcastGenerating = false;
      core.persistForTab(originTabId);
    }
  } else {
    core.setIsPodcastGenerating(false);
  }
  useTabsStore.getState().bump();
}

/** Free the playback resources (ports, audio element, MSE, buffers) and
 *  reset the playback mirror. Keeps nowPlaying metadata intact. */
function teardownAudio(): void {
  if (audioEl) {
    audioEl.pause();
    audioEl.src = '';
    audioEl = null;
  }
  if (mediaSource) {
    safeEndOfStream(mediaSource);
    mediaSource = null;
    sourceBuffer = null;
  }
  safePortDisconnect(audioPort);
  audioPort = null;
  chunkQueue = null;
  audioSessionOpen = false;
  audioChunks = [];
  podcastTitle = '';
  playPromise = null;
  store().resetPlayback();
}

/** The element's duration once the stream has ended; 0 while it is open
 *  (NaN / Infinity — see `playbackExtent`). */
function finiteDuration(el: HTMLAudioElement): number {
  return isFinite(el.duration) && el.duration > 0 ? el.duration : 0;
}

/** End of the buffered audio in seconds; 0 while nothing is buffered. */
function bufferedEndSeconds(): number {
  const sb = sourceBuffer;
  return sb && sb.buffered.length > 0 ? sb.buffered.end(sb.buffered.length - 1) : 0;
}

function initPlayback(): void {
  const ms = new MediaSource();
  mediaSource = ms;
  const audio = new Audio();
  audio.src = URL.createObjectURL(ms);
  // A listener's chosen rate outlives the session it was chosen in.
  audio.playbackRate = store().rate;
  audioEl = audio;
  chunkQueue = new OrderedChunkQueue(
    {
      append: (chunk) => {
        if (!sourceBuffer) throw new Error('sourceBuffer not open yet');
        sourceBuffer.appendBuffer(chunk);
      },
    },
    () => sourceBuffer != null
  );
  ms.addEventListener('sourceopen', () => {
    if (mediaSource !== ms || ms.sourceBuffers.length > 0) return;
    sourceBuffer = ms.addSourceBuffer('audio/mpeg');
    sourceBuffer.addEventListener('updateend', () => {
      if (audioEl && audioEl.paused && sourceBuffer && sourceBuffer.buffered.length > 0) {
        playPromise = audioEl.play().catch(() => {});
      }
      // The seek ceiling and the bar's buffered band follow every append.
      store().setPlayback({ bufferedEnd: bufferedEndSeconds() });
      chunkQueue?.notifyAppendEnd();
    });
    // Chunks may have queued up before sourceopen — start feeding now.
    chunkQueue?.pump();
  });
  audio.addEventListener('timeupdate', () => {
    if (!audioEl) return;
    store().setPlayback({ currentTime: audioEl.currentTime, duration: finiteDuration(audioEl) });
  });
  // The total appears when the stream ends — which may be while paused,
  // when no timeupdate fires.
  audio.addEventListener('durationchange', () => {
    if (audioEl) store().setPlayback({ duration: finiteDuration(audioEl) });
  });
  audio.addEventListener('ended', () => {
    // A synthesis that failed after some audio arrived still reports the
    // failure when that audio runs out — only a clean programme is "done".
    if (getNowPlaying()?.status !== 'error') setStatus('done');
    store().setPlayback({ playing: false });
  });
  audio.addEventListener('play', () => store().setPlayback({ playing: true }));
  audio.addEventListener('pause', () => store().setPlayback({ playing: false }));
  setStatus('playing');
}

/**
 * End the stream once every received chunk is in the SourceBuffer. `done`
 * follows the last chunk in the same burst as a rule, so the queue is rarely
 * empty when it arrives — and ending right there never works. With an
 * append in flight `endOfStream()` throws (swallowed by safeEndOfStream;
 * the stream then never ends and the duration stays infinite, so no
 * seeking); otherwise the queued appends that follow REOPEN the stream.
 * Either way `ended` never fires and the card stays on "playing" (measured
 * 2026-12-04 in a real browser). Torn down meanwhile (stop, a new session)
 * → there is nothing left to end.
 */
function endStreamWhenDrained(): void {
  const ms = mediaSource;
  const queue = chunkQueue;
  const end = (): void => {
    if (mediaSource !== ms || chunkQueue !== queue) return;
    safeEndOfStream(ms);
  };
  if (queue && !queue.idle) void queue.whenIdle().then(end);
  else end();
}

function finishAudio(): void {
  endStreamWhenDrained();
  if (audioEl && audioEl.ended) setStatus('done');
  resetPodcastState();
}

// --- script generation (podcast-llm port) --------------------------------------

function requestPodcastMetadata(fullScript: string): void {
  const port = openAIChatPort();
  let result = '';
  port.postMessage({
    type: 'chat',
    messages: [
      { role: 'system', content: getPrompt('podcast.meta', getCurrentLang()) },
      { role: 'user', content: fullScript.slice(0, 4000) },
    ],
    response_format: { type: 'json_object' },
  });
  port.onMessage.addListener((msg: { type: string; content?: string }) => {
    if (msg.type === 'chunk' && msg.content) result += msg.content;
    else if (msg.type === 'done') {
      safePortDisconnect(port);
      if (cancelled) return;
      try {
        const jsonMatch = extractJsonObject(result);
        if (!jsonMatch) return;
        const data = JSON.parse(jsonMatch) as { title?: string; description?: string; emoji?: unknown };
        if (data.title) {
          podcastTitle = data.title.replace(/[/\\:*?"<>|]/g, '_').trim();
          const emoji = pickCoverEmoji(data.emoji);
          store().updateNowPlaying({ title: data.title, description: data.description, ...(emoji ? { emoji } : {}) });
        }
      } catch (e) {
        console.error('[Podcast] Failed to parse metadata:', e);
      }
    }
  });
}

async function onScriptDone(fullScript: string, voices: Readonly<PodcastVoicePair>): Promise<void> {
  let rounds: NlpRound[];
  try {
    rounds = parsePodcastScript(fullScript, voices);
  } catch (e) {
    console.error('[Podcast] Script parsing error:', e);
    setStatus('error', `${t('podcast.scriptParseError')} (${(e as Error).message})`);
    resetPodcastState();
    return;
  }
  podcastTitle = extractPodcastTitle(rounds);
  store().updateNowPlaying({ script: rounds, status: 'generating_audio' });
  store().setRoundTimings([]);
  requestPodcastMetadata(fullScript);
  await generateAudio(rounds);
}

async function generateScript(
  textContent: string,
  images: string[] = [],
  voices: Readonly<PodcastVoicePair> = DEFAULT_VOICES,
  webSearch = false
): Promise<void> {
  const port = openPodcastLLMPort();
  llmPort = port;
  let fullScript = '';
  const req: PodcastLLMRequest = {
    type: 'generate',
    prompt: getPrompt('podcast.system', getCurrentLang()),
    text: textContent,
  };
  if (images.length > 0) req.images = images;
  // The chat's web-search switch: the worker then declares the tool for this
  // script (and drops JSON mode, which the API refuses next to it).
  if (webSearch) req.webSearch = true;
  port.postMessage(req);
  await new Promise<void>((resolve) => {
    resolveScriptPromise = resolve;
    /** Flip-flopped by the worker's search events; the card says "searching the web" while it is on. */
    let searching = false;
    const setSearching = (on: boolean): void => {
      if (searching === on) return;
      searching = on;
      store().updateNowPlaying({ searching: on });
    };
    port.onMessage.addListener((msg: ScriptPortMessage) => {
      if (msg.type === 'chunk' && msg.content) {
        fullScript += msg.content;
        setSearching(false); // the answer has started: it is writing now
      } else if (msg.type === 'search_event') {
        // A search can run between two rounds of thinking too — every event
        // puts the card back on "searching".
        setSearching(true);
      } else if (msg.type === 'done') {
        safePortDisconnect(port);
        llmPort = null;
        resolveScriptPromise = null;
        setSearching(false);
        // What the searches found (the API reports it once, on `done`) —
        // the transcript shows it as a trace. Nothing when it did not search.
        if (msg.web) store().updateNowPlaying({ web: msg.web });
        if (!cancelled) void onScriptDone(fullScript, voices);
        resolve();
      } else if (msg.type === 'error') {
        safePortDisconnect(port);
        llmPort = null;
        resolveScriptPromise = null;
        setSearching(false);
        if (!cancelled) {
          setStatus('error', msg.errorKey ? t(msg.errorKey) : msg.error || t('podcast.error'));
          resetPodcastState();
        }
        resolve();
      }
    });
    // Fires only when the worker's end goes away — never for our own
    // disconnect() (stopPodcast resolves via resolveScriptPromise instead).
    port.onDisconnect.addListener(() => {
      llmPort = null;
      resolveScriptPromise = null;
      if (cancelled) {
        resolve();
        return;
      }
      if (isNowPlayingGenerating()) {
        setSearching(false);
        if (!fullScript) {
          setStatus('error', t('podcast.error'));
          resetPodcastState();
        } else {
          // Partial script: salvage whatever rounds parse out of it.
          try {
            const rounds = parsePodcastScript(fullScript, voices);
            podcastTitle = extractPodcastTitle(rounds);
            store().updateNowPlaying({ script: rounds, status: 'generating_audio' });
            store().setRoundTimings([]);
            void generateAudio(rounds);
          } catch {
            setStatus('error', t('podcast.scriptParseError'));
            resetPodcastState();
          }
        }
      }
      resolve();
    });
  });
}

// --- audio generation (podcast-audio port) --------------------------------------

async function generateAudio(rounds: NlpRound[]): Promise<void> {
  if (cancelled) return;
  teardownAudio();
  audioPort = openPodcastAudioPort();
  audioSessionOpen = true;
  audioPort.postMessage({
    type: 'generate',
    nlpTexts: rounds.map((r) => ({ speaker: r.speaker, text: r.text })),
    audioConfig: { format: 'mp3', sample_rate: 24000, speech_rate: 0 },
  });
  audioPort.onMessage.addListener((msg: AudioPortMessage) => {
    if (!audioPort || cancelled) return;
    if (msg.type === 'audio_chunk' && msg.data) {
      if (!audioEl) initPlayback();
      const bytes = base64ToBytes(msg.data);
      if (!chunkQueue) return;
      // Uint8Array.buffer is ArrayBufferLike to TS; this buffer was freshly
      // allocated above, never a SharedArrayBuffer view.
      const buffer = bytes.buffer as ArrayBuffer;
      chunkQueue.push(buffer);
      audioChunks.push(buffer.slice(0));
      store().setHasAudio(true);
    } else if (msg.type === 'round_end' && msg.audioDuration) {
      const timings = [...store().roundTimings];
      if (msg.startTime != null && msg.endTime != null) {
        timings.push({ startTime: msg.startTime, endTime: msg.endTime });
      } else {
        const prevEnd = timings.length > 0 ? timings[timings.length - 1].endTime : 0;
        timings.push({ startTime: prevEnd, endTime: prevEnd + msg.audioDuration });
      }
      store().setRoundTimings(timings);
    } else if (msg.type === 'done') {
      audioSessionOpen = false;
      finishAudio();
    } else if (msg.type === 'error') {
      audioSessionOpen = false;
      setStatus('error', msg.errorKey ? t(msg.errorKey) : msg.error || t('podcast.audioError'));
      // Audio that already arrived stays playable (the card keeps its
      // controls while `hasAudio`): end that stream like the disconnect path
      // does, so the half programme is a complete file — seekable,
      // replayable, downloadable — and not an open one with no duration.
      if (audioEl && mediaSource) endStreamWhenDrained();
      resetPodcastState();
    }
  });
  audioPort.onDisconnect.addListener(() => {
    // Only the worker's end going away MID-session means something; after
    // `done` the port just sits there until the worker is unloaded.
    if (cancelled || !audioSessionOpen) return;
    audioSessionOpen = false;
    if (audioEl && mediaSource) {
      // Synthesis was cut short: keep what arrived — the stream ends once it is in.
      endStreamWhenDrained();
      resetPodcastState();
    } else {
      setStatus('error', t('podcast.audioError'));
      resetPodcastState();
    }
  });
}

// --- public API (contract — do not change signatures) ---------------------------

/** QuickActions entry point: the full click flow. */
export async function startPodcast(): Promise<void> {
  if (core.getIsGenerating() || core.getIsPodcastGenerating() || isNowPlayingGenerating()) return;
  const originTabId = core.getActiveTabId();
  const originState = originTabId != null ? core.getStateForTab(originTabId) : null;
  if (originTabId == null || !originState) return;

  cancelled = false;
  sessionOriginTabId = originTabId;
  core.setIsPodcastGenerating(true);
  useTabsStore.getState().bump();

  // Claim the single audio resource: any live TTS playback stops first.
  (ttsController as unknown as { stopAllTTS?: () => void }).stopAllTTS?.();

  // Fresh stream: free any previous session's ports/buffers (the previous
  // card disappears with its nowPlaying entry below).
  safePortDisconnect(llmPort);
  llmPort = null;
  teardownAudio();
  store().clearNowPlaying();

  const composer = useComposerStore.getState();
  if (composer.attachmentsTooLarge()) {
    useUIStore.getState().pushToast(t('error.visionPayloadTooLarge'), 'error');
    resetPodcastState();
    return;
  }

  // Selection (if any) becomes the podcast source; pending images ride
  // along as vision material. Always captured from the ORIGIN tab's state
  // — the user may switch tabs while extraction is in flight.
  const selectedText = originState.selectedText;
  const hasSelection = !!(selectedText && selectedText.trim().length > 0);
  const { imageUris } = composer.consumeAttachments();

  // Even with a selection the page must be extracted — a few sentences are
  // not enough material for a 20-25 round dialogue.
  const extractResult = await ensurePageContent(originTabId);
  if (cancelled) return; // stopPodcast already tore everything down
  if (!extractResult.ok) {
    useUIStore.getState().pushToast(extractResult.error.message, 'error');
    resetPodcastState();
    return;
  }

  const textContent = (hasSelection ? selectedText.trim() : originState.pageContent) || '';
  if (!textContent.trim()) {
    useUIStore.getState().pushToast(t('podcast.noContent'), 'error');
    resetPodcastState();
    return;
  }

  const trimmedSelection = hasSelection ? selectedText.trim() : '';
  const sourcePreview = trimmedSelection
    ? trimmedSelection.slice(0, 100) + (trimmedSelection.length > 100 ? '...' : '')
    : '';
  store().setNowPlaying({
    originTabId,
    originTabTitle: originState.pageTitle || '',
    title: '',
    script: [],
    status: 'generating_script',
    sourcePreview,
  });

  const settings = await loadPodcastSettings();
  if (cancelled) return; // stopPodcast while the settings were being read
  await generateScript(textContent, imageUris, settings.voices, settings.webSearch);
}

/** What a podcast takes from the settings, read once, when it starts. */
interface PodcastSettings {
  voices: PodcastVoicePair;
  /**
   * The chat's web-search switch (F15, on by default). On → the worker
   * declares the search tool for the script and sends the podcast's search
   * rule; the model then checks and updates the episode with the web.
   */
  webSearch: boolean;
}

/**
 * The pair this podcast speaks with — `podcastHostVoice` / `podcastGuestVoice`
 * as the user set them on the options page, resolved (blanks → defaults, two
 * hosts never share a voice) — and whether the script may search. Read once
 * per podcast, right before the script is requested, so a setting changed
 * mid-generation applies to the NEXT one. Storage unreadable → the defaults
 * and no search: a podcast in the default voices without the tool beats no
 * podcast.
 */
async function loadPodcastSettings(): Promise<PodcastSettings> {
  try {
    const stored = await readSettings(['podcastHostVoice', 'podcastGuestVoice', 'webSearch']);
    return {
      voices: resolvePodcastVoices(stored.podcastHostVoice, stored.podcastGuestVoice),
      webSearch: stored.webSearch === true,
    };
  } catch {
    return { voices: { ...DEFAULT_VOICES }, webSearch: false };
  }
}

/** Full teardown: cancel generation, free audio/script resources, drop the
 *  session (the card and mini-player unmount with it). */
export function stopPodcast(): void {
  cancelled = true;
  safePortDisconnect(llmPort);
  llmPort = null;
  const resolve = resolveScriptPromise;
  resolveScriptPromise = null;
  resolve?.(); // our own disconnect() never fires our onDisconnect
  resetPodcastState();
  sessionOriginTabId = null;
  teardownAudio();
  store().clearNowPlaying();
}

/** Card error-state retry: clean slate, then a fresh click flow. */
export async function retryPodcast(): Promise<void> {
  stopPodcast();
  await startPodcast();
}

/** Toggle playback. Pause is chained behind a pending play() so a rapid
 *  click cannot leave the element playing against the button's state. */
export function handlePlayPause(): void {
  const el = audioEl;
  if (!el) return;
  if (el.paused) {
    playPromise = el.play().catch(() => {});
  } else {
    (playPromise ?? Promise.resolve())
      .then(() => {
        if (audioEl === el && !el.paused) el.pause();
      })
      .catch(() => {});
  }
}

/**
 * Seek primitive — by TIME, never through the element's duration: that is
 * NaN / Infinity until the stream ends, so a duration-based seek was dead
 * for the whole synthesis (`seekToRatio` used to return early, and the bar
 * sat at 0). The target is clamped to the buffered range, which is exactly
 * the seekable range of an open MediaSource (measured 2026-12-04). Moving
 * off the end of a finished programme is "playing" again — the status names
 * the phase, not the play/pause state.
 */
export function seekToTime(time: number): void {
  const el = audioEl;
  if (!el || !Number.isFinite(time)) return;
  const ceiling = bufferedEndSeconds();
  if (ceiling <= 0) return;
  el.currentTime = Math.max(0, Math.min(time, ceiling));
  if (getNowPlaying()?.status === 'done') setStatus('playing');
  store().setPlayback({ currentTime: el.currentTime });
}

/** Seek to a [0,1] ratio of the stream (progress-bar drag). While the
 *  stream is open the ratio maps onto what is buffered. */
export function seekToRatio(ratio: number): void {
  const el = audioEl;
  if (!el) return;
  seekToTime(Math.max(0, Math.min(1, ratio)) * (finiteDuration(el) || bufferedEndSeconds()));
}

/** Jump to a transcript round and play it from its first word. */
export function seekToRound(index: number): void {
  const timing = store().roundTimings[index];
  if (!timing) return;
  seekToTime(timing.startTime);
  if (audioEl?.paused) playPromise = audioEl.play().catch(() => {});
}

/** Skip forward (positive) or back (negative) by a number of seconds. */
export function skipBy(delta: number): void {
  seekToTime((audioEl?.currentTime ?? 0) + delta);
}

/** Advance to the next playback-rate step (cycling) and apply it. */
export function cyclePodcastRate(): number {
  const at = (PODCAST_RATE_STEPS as readonly number[]).indexOf(store().rate);
  const next = PODCAST_RATE_STEPS[(at + 1) % PODCAST_RATE_STEPS.length]!;
  store().setRate(next);
  if (audioEl) audioEl.playbackRate = next;
  return next;
}

/** Replay from the start (kept buffers — free after generation). */
export function replayPodcast(): void {
  const el = audioEl;
  if (!el) return;
  el.currentTime = 0;
  playPromise = el.play().catch(() => {});
  setStatus('playing');
}

/** Download every received chunk as one mp3. */
export function downloadPodcastAudio(): void {
  if (audioChunks.length === 0) return;
  const blob = new Blob(audioChunks, { type: 'audio/mpeg' });
  const now = new Date();
  const dateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  downloadFile(blob, `${podcastTitle || t('podcast.fileName')}-${dateStr}.mp3`, 'audio/mpeg');
}

/**
 * TTS claimed the audio resource while PLAYING: stop like playback ended —
 * pause + status done, but keep the buffered chunks so replay and download
 * stay available. (While GENERATING, the signal handler cancels instead.)
 */
export function stopPodcastAudioForTTS(): void {
  const el = audioEl;
  if (!el || el.paused) return;
  el.pause();
  setStatus('done');
}

// --- TTS mutual exclusion wiring -------------------------------------------------

// The TTS side's claim of the audio resource. Mirroring the legacy
// PODCAST_STOP_REQUEST handler: mid-generation → cancel entirely; playing →
// graceful stop (replay/download survive).
subscribePodcastStop(() => {
  const np = getNowPlaying();
  if (!np) return;
  if (isNowPlayingGenerating()) {
    stopPodcast();
    return;
  }
  stopPodcastAudioForTTS();
});

// Bridge for tts-controller's defensive lookup (`globalThis.__podcastController`):
// registering here means the mutex works end-to-end without either module
// statically importing the other (which would create a cycle).
const g = globalThis as unknown as Record<string, unknown>;
g.__podcastController = { stopPodcast, stopPodcastForTTS };
