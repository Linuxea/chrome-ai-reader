/**
 * Wire-protocol type contracts for the extension's `chrome.runtime` Port and
 * one-shot message channels.
 *
 * Why this exists: the streaming Port protocols (ai-chat, tts, suggest, …) were
 * previously declared inline at each call site — e.g. the `StreamMessage`
 * interface lived inside `stream-handler.ts` and the background side posted
 * plain objects. That made the wire contract implicit and let the two sides
 * drift. This module is the single source of truth for the message shapes
 * exchanged between the side panel / content script and the background worker.
 *
 * Port name constants live in `PORT_NAMES` below; pair each with its
 * request/response message types. Background handlers and clients must both
 * import from here.
 */

import type { ChatMessage, WebResult, WebSource, WebStep, WebStepAction } from './types';

// ---------------------------------------------------------------------------
// Port names — the single registry of long-lived `chrome.runtime.connect` ports
// ---------------------------------------------------------------------------

export const PORT_NAMES = {
  AI_CHAT: 'ai-chat',
  SUGGEST_QUESTIONS: 'suggest-questions',
  PODCAST_LLM: 'podcast-llm',
  PODCAST_AUDIO: 'podcast-audio',
  ANNOTATION: 'annotation',
  /** F7 immersive translation (content script ↔ worker). */
  TRANSLATE: 'translate',
} as const;

export type PortName = (typeof PORT_NAMES)[keyof typeof PORT_NAMES];

/** Optional OpenAI-style response_format constraint, passed through to the SW. */
export interface ResponseFormat {
  type: 'json_object' | 'text';
}

// ---------------------------------------------------------------------------
// ai-chat port — generic streaming chat completion
// ---------------------------------------------------------------------------

/** Request posted TO the background on the ai-chat port. */
export interface AIChatRequest {
  type: 'chat';
  messages: ChatMessage[];
  response_format?: ResponseFormat;
  temperature?: number;
  /**
   * F15: allow web search for this request. The worker then declares
   * DeepSeek's server-side `deepseek_web_search` tool (and nothing else
   * changes: whether to search is the model's call, question by question).
   */
  webSearch?: boolean;
}

// --- F15 web search progress (DeepSeek `server_tool_event`, normalized) -------

/** A server-side web tool call started: its complete `action` is known. */
export interface WebCallStarted {
  type: 'call_started';
  step: number;
  call: { id: string; index: number; kind: WebStep['kind']; action: WebStepAction };
}

/** A server-side web tool call ended: results / page / error, no `signature`. */
export interface WebCallCompleted {
  type: 'call_completed';
  step: number;
  call: {
    id: string;
    index: number;
    status: WebStep['status'];
    sources?: WebSource[];
    page?: WebStep['page'];
    error?: string;
  };
}

/** The three events DeepSeek streams in `choices[0].server_tool_event`. */
export type ServerToolEvent = WebCallStarted | WebCallCompleted | { type: 'step_reasoning_done'; step: number };

/** The events that describe a call (what the panel shows as the search trace). */
export type WebCallEvent = WebCallStarted | WebCallCompleted;

/** Why generation ended, normalized across providers. */
export type FinishReason = 'stop' | 'length' | 'refusal' | 'other';

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

/** Streaming messages posted FROM the background on the ai-chat (and any
 *  text-streaming) port. Same shape is reused by suggest-questions & podcast-llm. */
export type StreamMessage =
  | { type: 'thinking'; content: string }
  | { type: 'chunk'; content: string }
  /**
   * `finishReason: 'length'` = the answer was cut off by the output limit.
   */
  /**
   * `web` (F15) is present only when the answer used the web: the search
   * steps, the cited sources and where they are cited.
   */
  | { type: 'done'; finishReason?: FinishReason; usage?: TokenUsage; model?: string; web?: WebResult }
  | { type: 'error'; error?: string; errorKey?: string }
  /**
   * F15 web search: a server-side call started or completed, forwarded as it
   * streams so the panel can show the search while the answer is pending.
   */
  | { type: 'search_event'; event: WebCallEvent }
  /**
   * The worker restarts the request (once): the connection dropped before any
   * answer text was produced. What the dead attempt streamed (reasoning,
   * search events) is void — the panel resets the live entry; `attempt` is
   * the 1-based number of the new attempt.
   */
  | { type: 'retry'; attempt: number };

// ---------------------------------------------------------------------------
// suggest-questions port
// ---------------------------------------------------------------------------

export interface SuggestRequest {
  type: 'suggest';
  messages: ChatMessage[];
}

// ---------------------------------------------------------------------------
// (TTS has no port: synthesis runs in the panel itself — see
// panel/lib/tts/transport.ts for why the socket cannot be opened by the worker.)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// podcast-llm port — JSON-mode script + title/description generation
// ---------------------------------------------------------------------------

export interface PodcastLLMRequest {
  type: 'generate';
  prompt: string;
  text: string;
  /** Image data URIs (vision mode) — sent to the model as image_url parts. */
  images?: string[];
  /**
   * F15: allow web search for the script — the chat's `webSearch` setting,
   * read when the podcast starts. The worker then declares the search tool
   * (and sends the podcast's search rule), and drops JSON mode, which the
   * API refuses next to the tool.
   */
  webSearch?: boolean;
}

// ---------------------------------------------------------------------------
// podcast-audio port
// ---------------------------------------------------------------------------

export interface PodcastNLPText {
  speaker: string;
  text: string;
}

export interface PodcastAudioConfig {
  format: string;
  sample_rate: number;
  speech_rate: number;
}

export interface PodcastAudioRequest {
  type: 'generate';
  nlpTexts: PodcastNLPText[];
  audioConfig: PodcastAudioConfig;
}

/**
 * The options page's "listen to this pair" — a one-shot runtime message (not
 * a port): the worker sends the same request as a podcast and answers once,
 * with the whole mp3 instead of a stream. `speaker` is a voice id per line.
 */
export interface PodcastPreviewRequest {
  action: 'previewPodcast';
  nlpTexts: PodcastNLPText[];
}

export interface PodcastPreviewResponse {
  success: boolean;
  /** Base64 of one complete mp3 — on success. */
  audio?: string;
  error?: string;
  /** A localized failure the page can name (same keys as the port's errors). */
  errorKey?: string;
}

// ---------------------------------------------------------------------------
// annotation port — content script ↔ background
// ---------------------------------------------------------------------------

export interface AnnotationRequest {
  type: 'annotate';
  fullArticle: string;
  chunkIndex: number;
  chunkText: string;
}

// ---------------------------------------------------------------------------
// One-shot chrome.runtime.sendMessage actions (not ports)
// ---------------------------------------------------------------------------

export interface SelectionChangedMessage {
  action: 'selectionChanged';
  text?: string;
  tabId?: number;
  forwarded?: boolean;
}

export interface FetchModelsMessage {
  action: 'fetchModels';
  apiBase?: string;
  apiKey?: string;
  provider?: 'openai' | 'anthropic';
}

export interface FetchModelsResponse {
  success: boolean;
  models?: string[];
  error?: string;
}

// ---------------------------------------------------------------------------
// scrollPage* one-shot chrome.tabs.sendMessage actions — full-page capture
// scroll control (content/scroll-controller.ts ↔ services/screenshot.ts)
// ---------------------------------------------------------------------------

/** Metrics reported back by the content script after each programmatic scroll. */
export interface ScrollPageState {
  /** Current scroll offset of the page's scrolling element. */
  y: number;
  /** Visible viewport height (px). */
  innerHeight: number;
  /** Total page height (px) — may grow between calls as lazy content loads. */
  scrollHeight: number;
  /** True when one more viewport-height scroll can no longer advance. */
  atBottom: boolean;
}
