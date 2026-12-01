# Module 05 — 聪明的地方：三道保险、角标魔术、接力赛

## Teaching arc

- **Metaphor**: **接力赛**（答案不是一次冲过终点，而是一棒一棒传下去；传棒的人要在交接时刻盯着顺序）。**不要在别的模块复用接力赛/赛跑比喻。**
- **Opening hook**: "上一模块我们知道了外面有什么。这一模块讲这个项目里'聪明'的部分——都是些看起来多余的代码，但每一个都在防一个具体的灾难。"
- **Key insight**: 这个项目最值钱的不是功能，是**三道保险**（看门狗 / 自动重试 / 幂等收尾）和**两处顺序魔法**（引用角标、语音接力）。它们全部围绕同一个事实：**网络会断，模型会慢，用户会多点几下。**
- **Practical payoff**: 学会这几招，你就能要求 AI 给你的新功能也加上"三重保险"，并且知道哪些顺序问题 AI 一定会写错。

## Pre-extracted code snippets (VERBATIM — do not edit)

### Snippet A — the two constants (`src/background/chat-runner.ts:28-32`)

```ts
/** No bytes from the model for this long → give up with error.streamTimeout. */
export const IDLE_TIMEOUT_MS = 90_000;

/** Requests per chat turn: the first, plus one retry when the connection drops before any answer text. */
export const MAX_ATTEMPTS = 2;
```

### Snippet B — the watchdog (`src/background/chat-runner.ts:78-87`)

```ts
/** Aborts `controller` when no activity is reported for IDLE_TIMEOUT_MS. */
function idleWatchdog(controller: AbortController): { kick: () => void; pause: () => void; stop: () => void; fired: () => boolean } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let didFire = false;
  const stop = () => { if (timer) clearTimeout(timer); timer = null; };
  const kick = () => {
    stop();
    timer = setTimeout(() => { didFire = true; controller.abort(); }, IDLE_TIMEOUT_MS);
  };
  return { kick, pause: stop, stop, fired: () => didFire };
}
```

### Snippet C — the retry decision (`src/background/chat-runner.ts:137-151`)

```ts
      } catch (e: unknown) {
        // The connection dropped (or the API ended the stream with an error)
        // before any answer text was produced — nothing is lost by starting
        // over, so do it once instead of making the user press retry. Long
        // streams are exposed to this: measured 2026-11-23 on the test
        // machine, a plain streaming fetch of one web-search answer broke
        // mid-body in 6 of 16 runs (HTTP/2), a third of them before any text.
        // Never retried: a failure after text started (the panel may have
        // shown it), an HTTP status (the request itself was refused — it
        // would be again), the idle watchdog, and a closed port.
        const transportLevel = !(e instanceof ProviderError && e.status);
        if (attempt >= MAX_ATTEMPTS || textStarted || portGone || watchdog.fired() || !transportLevel) throw e;
        safePostMessage(port, { type: 'retry', attempt });
      }
    }
```

### Snippet D — the idempotent ending (`src/panel/lib/stream-controller.ts:185-203`)

```ts
  /**
   * The single end-of-stream path (done / error / user stop / worker gone).
   * Idempotent: whichever outcome arrives first wins.
   */
  function finalize(outcome: Outcome): void {
    if (finished) return;
    finished = true;
    _activeStreams.delete(tabId);
    try { port.disconnect(); } catch { /* already disconnected */ }

    const live = useStreamStore.getState().streams[tabId];
    const text = live?.answer ?? '';

    // A refusal with nothing written is an error the user should see, not an
    // empty answer.
    if (outcome.kind === 'done' && outcome.finishReason === 'refusal' && text === '') {
      outcome = { kind: 'error', errorText: t('error.refused'), errorKey: 'error.refused' };
    }
    const keepsAnswer = outcome.kind === 'done' || (text !== '' && (outcome.kind === 'aborted' || outcome.kind === 'disconnected'));
```

### Snippet E — the citation marker insertion (`src/shared/web-search.ts:245-280`)

```ts
export function insertCitationMarkers(markdown: string, citations: readonly WebCitation[]): string {
  if (!markdown || !citations.length) return markdown;
  const cps = Array.from(markdown);
  const prefix = new Array<number>(cps.length + 1);
  prefix[0] = 0;
  for (let i = 0; i < cps.length; i++) prefix[i + 1] = prefix[i] + cps[i].length;

  const marks = new Map<number, number[]>();
  for (const c of citations) {
    const end = Math.trunc(c.end);
    if (!(end > 0) || end > cps.length) continue;
    const at = nudge(cps, end);
    const list = marks.get(at);
    if (list) list.push(c.source);
    else marks.set(at, [c.source]);
  }

  let out = markdown;
  for (const at of [...marks.keys()].sort((a, b) => b - a)) {
    // The marker carries the 1-based display number; `source` is a 0-based
    // index into WebResult.sources.
    const text = marks.get(at)!.map((n) => `${MARK_START}${n + 1}${MARK_END}`).join('');
    out = out.slice(0, prefix[at]) + text + out.slice(prefix[at]);
  }
  return out;
}
```

### Snippet F — the marker constants + the nudge rule (`src/shared/web-search.ts:188-199` and `215-243`)

```ts
/** `\uE000<n>\uE001` marks where source n (1-based) is cited. */
export const CITATION_MARKER_RE = /\uE000(\d{1,3})\uE001/g;
const MARK_START = '\uE000';
const MARK_END = '\uE001';

const DELIMITERS = new Set(['*', '_', '`', '~']);
/** A link destination longer than this is not one — do not chase its `)`. */
const LINK_DEST_MAX = 2000;
const SENTENCE_END = new Set(['。', '！', '？', '!', '?', '.']);
const CLOSERS = new Set(['”', '’', '」', '『', '）', ')', '"', "'", '】', '〕', '》']);
/** How many closing marks a marker may step over. */
const CLOSERS_MAX = 4;
```

```ts
function nudge(cps: string[], at: number): number {
  const prev = cps[at - 1];
  const next = cps[at];
  if (prev !== undefined && prev === next && DELIMITERS.has(prev)) {
    let i = at;
    while (i < cps.length && cps[i] === prev) i++;
    return i;
  }
  for (let j = at - 1; j >= 0 && at - j <= LINK_DEST_MAX; j--) {
    const ch = cps[j];
    if (ch === ')' || /\s/.test(ch)) break;
    if (ch === '(' && cps[j - 1] === ']') {
      const close = cps.indexOf(')', at);
      return close === -1 || close - j > LINK_DEST_MAX ? at : close + 1;
    }
  }
  let end = at;
  while (end < cps.length && end - at < CLOSERS_MAX && (CLOSERS.has(cps[end]) || SENTENCE_END.has(cps[end]))) end++;
  return end > at && closesSentence(cps, at, end) ? end : at;
}
```

### Snippet G — BM25 relevance (`src/shared/context-builder.ts:67-90`)

```ts
/** BM25-style relevance of each paragraph to the query. */
export function scoreParagraphs(paragraphs: string[], query: string): number[] {
  const q = [...new Set(terms(query))];
  if (!q.length) return paragraphs.map(() => 0);
  const docs = paragraphs.map((p) => terms(p));
  const avgLen = docs.reduce((s, d) => s + d.length, 0) / Math.max(1, docs.length) || 1;
  const df = new Map<string, number>();
  for (const d of docs) for (const t of new Set(d)) df.set(t, (df.get(t) ?? 0) + 1);
  const N = docs.length;
  const k1 = 1.2;
  const b = 0.75;
  return docs.map((d) => {
    const tf = new Map<string, number>();
    for (const t of d) tf.set(t, (tf.get(t) ?? 0) + 1);
    let score = 0;
    for (const t of q) {
      const f = tf.get(t);
      if (!f) continue;
      const idf = Math.log(1 + (N - (df.get(t) ?? 0) + 0.5) / ((df.get(t) ?? 0) + 0.5));
      score += idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * d.length / avgLen));
    }
    return score;
  });
}
```

### Snippet H — the three-tier selection (`src/shared/context-builder.ts:94-131`)

```ts
export function buildPageContext(paragraphs: string[], question: string, budget = PAGE_BUDGET_CHARS): PageContext {
  const cost = paragraphs.map((p, i) => label(i, p).length + 2);
  const total = cost.reduce((s, c) => s + c, 0);
  if (total <= budget) {
    return { text: paragraphs.map((p, i) => label(i, p)).join('\n\n'), partial: false, included: paragraphs.map((_, i) => i) };
  }

  const chosen = new Set<number>();
  let used = 0;
  const take = (i: number): boolean => {
    if (i < 0 || i >= paragraphs.length || chosen.has(i)) return false;
    if (used + cost[i] > budget) return false;
    chosen.add(i);
    used += cost[i];
    return true;
  };

  // 1. The opening.
  for (let i = 0; i < paragraphs.length && used < budget * HEAD_SHARE; i++) if (!take(i)) break;

  // 2. Relevant paragraphs with a neighbour each side — or an even sample.
  const scores = scoreParagraphs(paragraphs, question);
  const ranked = scores.map((s, i) => [s, i] as const).filter(([s]) => s > 0).sort((a, b) => b[0] - a[0]);
  if (ranked.length) {
    for (const [, i] of ranked) {
      take(i);
      take(i - 1);
      take(i + 1);
      if (used >= budget) break;
    }
  }
  if (!ranked.length || used < budget * 0.5) {
    const remaining = paragraphs.length - chosen.size;
    const stride = Math.max(1, Math.round(total / Math.max(1, budget - used)));
    for (let i = 0; i < paragraphs.length && remaining > 0; i += stride) take(i);
    for (let i = 0; i < paragraphs.length; i++) take(i); // fill what still fits, in order
  }
```

### Snippet I — the TTS ordering gate (`src/panel/lib/tts/player.ts:367-404`)

```ts
/**
 * Take one completed segment's mp3 — delivered strictly in order by the
 * engine — and queue it for decoding + scheduling.
 *
 * The placeholder is pushed synchronously BEFORE the first await, so `_segs`
 * order always equals DELIVERY order. decodeAudioData is concurrent and may
 * complete out of order (a longer segment decodes slower); pumpSchedule only
 * advances past decoded entries, so playback order can never scramble.
 */
async function receiveSegment(bytes: ArrayBuffer): Promise<void> {
  if (!ttsPlaying) return;
  const seg: SegEntry = { start: 0, duration: 0, buffer: null, scheduled: false, dead: false };
  _segs.push(seg); // synchronous: _segs order == delivery order
  _decoding++;
  try {
    let buffer: AudioBuffer;
    try {
      const ctx = ensureCtx();
      // decodeAudioData detaches its input; the engine's buffer is a fresh copy
      // per segment, slice anyway so a retry/decode quirk can't bite the caller.
      buffer = await ctx.decodeAudioData(bytes.slice(0));
    } catch (e) {
      // A single bad segment (transient stream corruption) skips — playback
      // continuity beats dying mid-message. Marked dead so it doesn't block
      // the ordered queue forever.
      console.error('[TTS] decode failed, skipping segment', e);
      seg.dead = true;
      pumpSchedule(updateBtnState);
      return;
    }
    if (!ttsPlaying) return; // stopped while decoding
    seg.buffer = buffer;
    seg.duration = buffer.duration;
    pumpSchedule(updateBtnState);
  } finally {
    _decoding = Math.max(0, _decoding - 1); // a stale decode may outlive a stop
  }
}
```

### Snippet J — the strict-order delivery (`src/panel/lib/tts/engine.ts:194-203`)

```ts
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
```

### Snippet K — the cross-surface busy lock (`src/panel/lib/sync.ts:63-72`)

```ts
export function applyRemoteTabState(tabId: number, remote: TabState): void {
  const ts = core.getStateForTab(tabId);
  if (!ts) return;

  if (!ownsGeneration(tabId)) ts.isGenerating = !!remote.isGenerating;
  if (!ts.quizSession?.generating && !remote.quizSession?.generating) {
    ts.quizSession = remote.quizSession;
  }
  // isPodcastGenerating is window-local (audio dies with its page): never
  // taken from the wire.
```

### Snippet L — the segmented rule (`src/panel/lib/tts/utils.ts:44-58`)

```ts
/**
 * Exclusive end index of the next cut within `text` starting at `from`, or -1
 * when no complete segment is available yet. Deterministic and prefix-local:
 * cut after the first sentence end at/after the budget, or hard-cut at the cap.
 */
export function nextCutEnd(text: string, from: number, isFirst: boolean): number {
  const budget = isFirst ? FIRST_SEGMENT_CHARS : SEGMENT_CHARS;
  for (let i = from; i < text.length; i++) {
    const len = i + 1 - from;
    if (SENTENCE_ENDS.includes(text[i]) && len >= budget) return i + 1;
    if (len >= MAX_SEGMENT_CHARS) return i + 1;
  }
  return -1;
}
```

## Screens (7)

1. **保险一：看门狗** — HERO VISUAL. code↔English translation block with Snippet A + B. Explain: 90 秒（`IDLE_TIMEOUT_MS`）模型一个字都不吐，就判定这条流死了，主动中止。`kick()` 每来一个字节就重新计时 —— 相当于"打卡"，90 秒不打卡的进程被杀掉。
   - `callout callout-accent` aha: **「没有看门狗会发生什么」** —— 模型服务挂起时，端口不报错也不结束。界面永远转着圈，用户以为还在等。这就是"AI 卡住了"最常见的真实原因。

2. **保险二：自动重试（而且只在一种情况下）** — code↔English translation block with Snippet C. This is the key insight screen. List the five reasons NOT to retry as a `badge-list` or `step-cards`: ① 已经吐过字了 ② 服务端明确拒绝（HTTP 状态码）③ 看门狗超时 ④ 端口已关闭 ⑤ 不是"传输层"失败。
   - Use the real measurement from the comment: "2026-11-23 实测：一次带联网搜索的流式请求，16 次里有 6 次中途断掉，其中三分之一是在一个字都没吐之前断的。"
   - `callout callout-info`: 「**重试不是万能药**」—— 已经显示给用户的半截答案不能悄悄重写（用户会看到文字跳变）。所以条件是"一个字都没吐"。

3. **保险三：收尾只能发生一次** — code↔English translation block with Snippet D. Explain 幂等（idempotent）：同一个操作做几次，结果和做一次一样。解释 `finished` 这个闩锁（latch）。
   - Add a `pattern-cards` × 3 showing the four ways a stream can end, all going through `finalize`: 模型说完了(done) / 出错了(error) / 用户按了停止(aborted) / 后台 worker 崩了(disconnected)。
   - Add `callout callout-accent` aha: **「写 UI 的第一原则」** —— 「结束」这件事必须只有一个入口。哪怕有四条路通向它，也必须在同一个函数里汇合、并且能安全地跑第二次。这个项目把这条原则写在注释的第一行。

4. **角标魔术：编号角标是怎么"贴"到文字上的** — code↔English translation block with Snippet E + F. Explain: 模型返回的引用不是文字标记，而是"这段文字的第 38 到 52 个字符"（Unicode 码位区间）。代码要在那个位置**插一个看不见的记号**（`\uE000` + 序号 + `\uE001`，Unicode 私有使用区）。
   - Explain the three algorithms in a `step-cards` × 3:
     1. **码位 vs 字符串下标** — API 数的是"字符"，JS 的 `slice` 数的是"UTF-16 单元"。答案里有一个 emoji，所有引用就全错位一行。`prefix[]` 数组做换算。
     2. **从右往左插** — 插入会改变后面的下标，所以从最右边开始插，前面的下标就不受影响。
     3. **同一个位置可能有多条引用** — 用一个 Map 把同一位置的引用聚在一起。
   - Add `callout callout-info`: **「为什么标记只在渲染时插入？」** —— 因为存下来的答案是干净的。复制、朗读、分享、导出都读原文，不会带上一堆看不见的乱码字符。这是个"显示层的事，别污染数据层"的典范。

5. **上下文预算：文章太长时，丢哪几段？** — code↔English translation block with Snippet G + H. Explain 上下文窗口（context window）= 模型一次能读的字符上限。Explain BM25 一句话：搜索引擎那套"哪个词稀有，哪个段落就相关"的打分法。Explain 三层取法：开头 15% + 相关段落（连着左右邻居）+ 均匀抽样兜底。
   - Add `callout callout-warning`: 「**旧版本的做法是砍尾巴**」—— 超出 64K 就从后面截断，结果是"文章后面三分之二全丢了"。现在改成"按相关性挑"，同样的预算下能答出更多问题。

6. **语音接力赛：顺序不能乱** — code↔English translation block with Snippet I + J. Explain the pipeline: 文字 → 分段（`nextCutEnd`，贪心前缀规则）→ 最多 2 段并发合成 → 完成的段**严格按顺序**交付 → 每段独立解码 → 排队播放。
   - The key insight: 解码是并发的（长段解得慢），但**播放顺序必须等于交付顺序**。做法：先同步塞一个"占位符"进队列，再去解码；播放时遇到没解好的就停在那儿等。
   - Add `callout callout-accent` aha: **「这个项目被坑过一次」** —— 原来用 MediaSource 把好几段分别编码的 mp3 拼进同一条时间线。Chrome 会在播放头下面"修复"时间线，结果就是"第一次播放会跳到下一段"。改成每段独立解码、各自排期后，跳跃在物理上不可能发生。**先理解问题为什么发生，再选方案** —— 这是 AI 最容易欠缺的判断力。

7. **两个窗口，一份对话** — code↔English translation block with Snippet K. Explain: 这个扩展的侧边栏和一个"全屏标签页"是两个独立的页面进程，它们看的是同一个标签页的对话。同步的机制：`chrome.storage.session` 当总线 + 端口事件用运行时消息转发。
   - Explain the asymmetric rule in one line: 「**拥有者不采纳别人的 flag，旁观者采纳**」。拥有者 = 打开了 ai-chat 端口的那个页面。这样第二个窗口没法往同一个对话里插一句话，也不会有一个窗口的"自愈"把另一个窗口正在跑的回答掐掉。
   - Add `callout callout-info`: 「**flag 是锁，不是数据」** —— `isGenerating` 在这里的角色是"这个对话正忙，别插队"。这是一个用状态位实现互斥锁的经典例子。

8. **小测验：这些招式的共同点** — 3 questions:
   - Q1: 你要加一个新功能：把答案导出成语音文件（和朗读按钮一样的效果）。哪一条"保险"对它最相关？ → correct: 分段规则必须与朗读路径完全一致（`nextCutEnd`），否则缓存键不同，缓存白存；而且下载路径不走播放器，所以要独立处理"分段+顺序+完整性"。
   - Q2: 模型服务在你提问后一直连着不返回任何内容，界面一直转圈。已经加了什么防护？ → correct: 看门狗（90 秒无字节就中止并报超时）
   - Q3: 答案里出现了一个 emoji，随后所有引用角标都指错了位置。最可能的根因？ → correct: API 用 Unicode 码位计数，JS 字符串下标是 UTF-16 单元；修法是像 `prefix[]` 那样先做一次换算

## Interaction checklist
- [ ] 5 code↔English translation blocks (A/B, C, D, E+F, G+H, I+J, K) — REQUIRED (at least 4)
- [ ] `pattern-cards` × 3 (four ways a stream ends)
- [ ] `step-cards` × 3 (three marker algorithms)
- [ ] `badge-list` or `step-cards` × 5 (reasons not to retry)
- [ ] 3-4 callouts
- [ ] quiz × 3
- [ ] Tooltips: 幂等 (idempotent), 看门狗 (watchdog), 超时 (timeout), 上下文窗口 (context window), BM25, Unicode 私有使用区, 占位符, 缓存键 (cache key), 传输层, 闩锁

## Reference sections
- content-philosophy.md, gotchas.md
- interactive-elements.md: 1, 2, 10, 11, 13, 14, 17 (numbered step cards)
- design-system.md: Module Structure, Code Block Globals

## Voice
- Chinese (简体). Metaphor = **接力赛（传棒与交接顺序）**. Do not reuse elsewhere.

## Adjacent modules
- Prev: 04 — the outside world.
- Next: 06 — when it breaks.
