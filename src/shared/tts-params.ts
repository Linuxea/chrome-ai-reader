/**
 * TTS synthesis parameters shared by the side panel (engine, transport and
 * cache keys). Single source of truth so the cache key parts always match
 * what the transport actually sends upstream.
 */

/**
 * 豆包语音合成大模型 3.0 — the model behind the `v3/text-to-speech`
 * endpoints. Part of the cache key: audio synthesized by the retired 2.0 SSE
 * pipeline (resource `seed-tts-2.0`) can never be served for a 3.0 request.
 */
export const TTS_MODEL_ID = 'doubao-seed-tts-3.0';

/**
 * Voice used when `ttsVoice` is unset. The 3.0 endpoints accept 3.0 voices
 * ONLY — a 2.0 / 1.0 voice id is rejected with `voice_not_found`.
 */
export const DEFAULT_TTS_VOICE = 'ICL_uranus_female_zh_wumeikeren_tob_v3';

/** Audio format requested from the API — every field is part of the cache key. */
export const TTS_AUDIO_PARAMS = {
  format: 'mp3',
  sampleRate: 24000,
  bitRate: 64000,
} as const;

/** The voice-defining settings a cache key is namespaced by. */
export interface TTSSynthVoice {
  /** `voice_id` — the path segment of the 3.0 endpoints. */
  voiceId: string;
  /** `model_id`, sent in `init`. */
  modelId: string;
}

/** Everything one synthesis needs: the voice (the cache-key namespace) plus what the request carries. */
export interface TtsConfig extends TTSSynthVoice {
  /** The new speech console's API Key (`X-Api-Key`). Empty = not configured. */
  apiKey: string;
  /** `language_code` — the API recommends an explicit one over `auto`. */
  language: string;
}
