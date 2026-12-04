import { safePostMessage } from './sw-utils';
import { readSettings } from '../platform/settings';
import { createSSEParser, type SSEEvent } from '../shared/sse';

/**
 * 豆包语音播客, over HTTP SSE — the one podcast transport.
 *
 * The API also has a WebSocket, and that is what this feature used: first
 * through a local Node proxy (a browser cannot put headers on a WebSocket
 * handshake), then "direct mode" (F13) with a declarativeNetRequest rule
 * adding them — which could not work on current Chrome, because modifyHeaders
 * rules are not applied to a SERVICE WORKER's WebSocket (see
 * panel/lib/tts/transport.ts). The SSE endpoint needs neither: `fetch` sets
 * its own headers, so the worker calls the API itself and relays the same port
 * messages the proxy used to send. No proxy to start, no direct-mode switch.
 *
 * One thing to know about this endpoint: it answers HTTP 200 even when the
 * request is refused. A bad key (or a bad resource id) arrives as an in-stream
 * event — `153`, code 45000010, "Invalid X-Api-Key" (captured live 2026-12-04)
 * — so the status line proves nothing; the events decide.
 */

export const PODCAST_SSE_URL = 'https://openspeech.bytedance.com/api/v3/podcast/sse';
export const DEFAULT_PODCAST_RESOURCE_ID = 'volc.service_type.10050';
/** No bytes from the API for this long → give up (the panel would sit on "synthesizing" forever). */
export const PODCAST_IDLE_TIMEOUT_MS = 120_000;
/** What the endpoint answers to an invalid key — and, verbatim, to an invalid resource id. */
const PODCAST_UNAUTHORIZED = 45000010;

interface NlpText {
  speaker: string;
  text: string;
}
interface AudioConfig {
  format: string;
  sample_rate: number;
  speech_rate: number;
}

/** Upstream event codes — the same ones the WebSocket protocol uses. */
const PodcastEvent = {
  SessionStarted: 150,
  SessionCanceled: 151,
  SessionFinished: 152,
  SessionFailed: 153,
  Usage: 154,
  RoundStart: 360,
  RoundResponse: 361, // one chunk of audio
  RoundEnd: 362,
  PodcastEnd: 363,
} as const;

/** What the panel's podcast controller consumes (podcast-audio port). */
export type PodcastPortMessage =
  | { type: 'audio_chunk'; data: string }
  | { type: 'round_start'; idx: number; speaker: string }
  | { type: 'round_end'; audioDuration: number; startTime: number; endTime: number }
  | { type: 'done' }
  | { type: 'error'; error?: string; errorKey?: string };

/** One upstream `data:` JSON object. */
interface SseMessage {
  code?: number;
  message?: string;
  reqid?: string;
  /** Base64 mp3 — on `361` only. */
  data?: string;
  payload?: Record<string, unknown>;
}

/**
 * Generate a podcast: the worker calls the API and relays its event stream to
 * the panel until the session ends. The panel closing (user cancelled,
 * navigated) aborts the request.
 */
export async function callPodcast(
  nlpTexts: NlpText[],
  audioConfig: AudioConfig,
  port: chrome.runtime.Port
): Promise<void> {
  const config = await readSettings(['speechApiKey', 'podcastResourceId']);
  if (!config.speechApiKey) {
    safePostMessage(port, { type: 'error', errorKey: 'podcast.noTtsConfig' });
    return;
  }

  const abort = new AbortController();
  port.onDisconnect.addListener(() => abort.abort());

  try {
    const response = await fetch(PODCAST_SSE_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'x-api-key': config.speechApiKey,
        'x-api-resource-id': config.podcastResourceId || DEFAULT_PODCAST_RESOURCE_ID,
      },
      body: JSON.stringify({
        // 3 = synthesize the script that is sent. The model call that wrote it
        // is already over (podcast-llm port); the API must not re-summarize.
        action: 3,
        nlp_texts: nlpTexts,
        use_head_music: false,
        use_tail_music: false,
        speaker_info: { random_order: true },
        audio_config: {
          format: audioConfig?.format || 'mp3',
          sample_rate: audioConfig?.sample_rate || 24000,
          speech_rate: audioConfig?.speech_rate || 0,
        },
      }),
      signal: abort.signal,
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`Podcast API HTTP ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`);
    }
    await relay(response.body!, (msg) => safePostMessage(port, msg));
  } catch (e) {
    if (abort.signal.aborted) return; // the panel went away
    console.error('[Podcast] callPodcast error:', (e as Error).message);
    safePostMessage(port, { type: 'error', error: (e as Error).message || 'Podcast request failed' });
  }
}

/**
 * Translate the API's event stream into port messages, until the session
 * ends. Throws when the stream ends without a terminal event (the connection
 * dropped, or the API went silent) — the panel would never learn otherwise.
 */
async function relay(body: ReadableStream<Uint8Array>, post: (msg: PodcastPortMessage) => void): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const parser = createSSEParser();
  /** Set by a terminal event (152 / 153 / 151): the session is over, for better or worse. */
  let finished = false;
  let silent = false;

  const handle = (ev: SSEEvent): void => {
    let msg: SseMessage = {};
    try {
      msg = JSON.parse(ev.data) as SseMessage;
    } catch {
      /* not JSON: nothing to relay */
    }
    const payload = msg.payload ?? {};
    switch (Number(ev.event)) {
      case PodcastEvent.RoundResponse:
        if (typeof msg.data === 'string' && msg.data) post({ type: 'audio_chunk', data: msg.data });
        return;
      case PodcastEvent.RoundStart:
        post({ type: 'round_start', idx: Number(payload.round_id ?? 0), speaker: String(payload.speaker ?? '') });
        return;
      case PodcastEvent.RoundEnd:
        if (typeof payload.audio_duration === 'number') {
          post({
            type: 'round_end',
            audioDuration: payload.audio_duration,
            startTime: Number(payload.start_time ?? 0),
            endTime: Number(payload.end_time ?? 0),
          });
        }
        return;
      case PodcastEvent.SessionFinished:
        finished = true;
        if (msg.code === undefined || msg.code === 0 || msg.code === 20000000) post({ type: 'done' });
        else post({ type: 'error', error: describe(msg) });
        return;
      case PodcastEvent.SessionFailed:
      case PodcastEvent.SessionCanceled:
        finished = true; // no `done` will follow
        post({ type: 'error', error: describe(msg), errorKey: errorKeyForPodcast(msg.code) });
        return;
      default:
        // 150 session started, 154 usage, 363 podcast end: nothing the panel shows.
        return;
    }
  };

  const stopReading = (): void => {
    void reader.cancel().catch(() => {});
  };
  let idle: ReturnType<typeof setTimeout> | null = null;
  const armWatchdog = (): void => {
    if (idle) clearTimeout(idle);
    idle = setTimeout(() => {
      silent = true;
      stopReading();
    }, PODCAST_IDLE_TIMEOUT_MS);
  };

  try {
    armWatchdog();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      armWatchdog();
      for (const ev of parser.push(decoder.decode(value, { stream: true }))) handle(ev);
      if (finished) {
        stopReading();
        break;
      }
    }
    if (!finished) for (const ev of parser.flush()) handle(ev);
  } finally {
    if (idle) clearTimeout(idle);
  }
  if (silent) throw new Error(`Podcast API went silent for ${PODCAST_IDLE_TIMEOUT_MS / 1000}s`);
  if (!finished) throw new Error('Podcast stream ended before it finished');
}

/** The API's own words for the panel's status line: `code: message (reqid …)`. */
function describe(msg: SseMessage): string {
  const text = [msg.code !== undefined ? String(msg.code) : '', msg.message || ''].filter(Boolean).join(': ');
  const reqid = typeof msg.reqid === 'string' && msg.reqid ? ` (reqid ${msg.reqid})` : '';
  return (text || 'Podcast synthesis failed') + reqid;
}

/** A failure the user can act on gets a localized key; anything else shows the API's message. */
function errorKeyForPodcast(code: number | undefined): string | undefined {
  return code === PODCAST_UNAUTHORIZED ? 'podcast.authFailed' : undefined;
}
