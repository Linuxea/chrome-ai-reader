/**
 * Podcast voices — the two hosts a podcast speaks with.
 *
 * The pair a fresh install uses, the one resolver both the panel and the
 * options page run (resolvePodcastVoices — two distinct ids, always), the
 * vendor's ready-made pairs, and the audition lines the options page's
 * preview speaks. The list the pickers show is podcast-voice-catalog.ts,
 * which also says which ids the podcast endpoint accepts and how that was
 * measured.
 *
 * Chinese sample lines by nature (a zh-only feature speaking to a Chinese
 * speech API), hence this file's place on the CJK guard's allowlist. Pure
 * data + pure functions, no imports: the worker, the panel, the options page
 * and the probe all read it.
 */

export interface PodcastVoicePair {
  /** Speaker `A` of the script — the host. */
  host: string;
  /** Speaker `B` — the guest. */
  guest: string;
}

/** The pair a fresh install uses: the vendor's default series. */
export const PODCAST_DEFAULT_VOICES: Readonly<PodcastVoicePair> = Object.freeze({
  host: 'zh_male_dayixiansheng_v2_saturn_bigtts',
  guest: 'zh_female_mizaitongxue_v2_saturn_bigtts',
});

/**
 * The vendor's podcast-exclusive series as ready-made pairs. The podcast doc
 * recommends pairing within a series, and these two are tuned for it.
 */
export const PODCAST_VOICE_PRESETS: readonly Readonly<PodcastVoicePair>[] = Object.freeze([
  Object.freeze({ ...PODCAST_DEFAULT_VOICES }),
  Object.freeze({
    host: 'zh_male_liufei_v2_saturn_bigtts',
    guest: 'zh_male_xiaolei_v2_saturn_bigtts',
  }),
]);

export function isDefaultPodcastPair(pair: PodcastVoicePair): boolean {
  return pair.host === PODCAST_DEFAULT_VOICES.host && pair.guest === PODCAST_DEFAULT_VOICES.guest;
}

/**
 * The pair that is actually sent, whatever is stored: an empty or blank id
 * means the default for its role, and two hosts never share one voice — the
 * API would synthesize that (measured), but a dialogue in a single voice is
 * not what either setting asked for. When the guest's id equals the host's,
 * the guest falls back to her default; when the host IS that voice, the
 * guest takes his.
 */
export function resolvePodcastVoices(host?: string, guest?: string): PodcastVoicePair {
  const h = host?.trim() || PODCAST_DEFAULT_VOICES.host;
  let g = guest?.trim() || PODCAST_DEFAULT_VOICES.guest;
  if (g === h) g = PODCAST_DEFAULT_VOICES.guest === h ? PODCAST_DEFAULT_VOICES.host : PODCAST_DEFAULT_VOICES.guest;
  return { host: h, guest: g };
}

// --- audition --------------------------------------------------------------------------------

/** `A` is spoken by the host, `B` by the guest — the script prompt's labels. */
export type PodcastPreviewRole = 'A' | 'B';

/** One entry of the "audition text" select on the options page. */
export interface PodcastPreviewSample {
  id: string;
  /** Each line must stay under the API's 300 characters per round. */
  lines: ReadonlyArray<readonly [PodcastPreviewRole, string]>;
}

/**
 * What the preview speaks. Short on purpose — every click synthesizes these
 * lines — and each sample shows a different register, since what a listener
 * is judging is how the pair handles the kind of talk the user makes. Their
 * titles are i18n keys: `settings.podcast.sample.<id>`.
 */
export const PODCAST_PREVIEW_SAMPLES: readonly PodcastPreviewSample[] = [
  {
    id: 'science',
    lines: [
      ['A', '天空为什么是蓝色的？我小时候一直以为是海水的颜色映上去了。'],
      ['B', '哈哈，很多人都这么想。其实是因为阳光里的蓝光波长更短，被空气分子散射得最厉害。'],
      ['A', '原来如此，那日落时的红色也是同一个道理吗？'],
    ],
  },
  {
    id: 'casual',
    lines: [
      ['A', '你周末一般怎么过？我最近总觉得两天一转眼就没了。'],
      ['B', '我现在有个规矩，周六上午不碰手机，出去走一走，下午反而做事特别专注。'],
    ],
  },
  {
    id: 'news',
    lines: [
      ['A', '今天我们来聊聊新能源汽车，最近销量又创了新高。'],
      ['B', '是的，价格下探和充电设施完善是两个主要原因，不过二手保值率仍然是很多车主关心的问题。'],
    ],
  },
  {
    id: 'story',
    lines: [
      ['A', '给我们讲讲丝绸之路上的商人吧，他们当年要走多久？'],
      ['B', '一趟往往要花上大半年。商队白天赶路，夜里围着篝火，把故事和货物一起从长安带到罗马。'],
    ],
  },
];

/** The sample the preview starts with. */
export const DEFAULT_PODCAST_PREVIEW_SAMPLE = PODCAST_PREVIEW_SAMPLES[0]!;
