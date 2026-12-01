# Module 06 — 坏掉的时候：急诊室分诊图

## Teaching arc

- **Metaphor**: **急诊室的分诊台**（病人进来先分诊：症状 → 挂哪个科 → 找哪个医生。这个项目也有"分诊表"：一个症状对应一个子系统）。**不要在别的模块复用急诊室/分诊比喻。**
- **Opening hook**: "前面五模块讲的是它怎么работать。这一模块讲它怎么坏 —— 而且这个项目里几乎每一个 bug 都不是'写错了'，是'没想到 Chrome 会这样'。"
- **Key insight**: 浏览器扩展的 bug 有三个高发区：**浏览器 API 的反直觉行为**（自己断开自己不会触发回调）、**状态的归属**（谁有权改这个 flag）、**顺序**（两件事谁先谁后）。学会按症状定位，你就能对 AI 说"去看 stream-controller 的 finalize"，而不是"整个功能都不对，帮我看看"。
- **Practical payoff**: 结尾给一张"症状 → 去哪查"的对照表，这是本课最直接可用的东西。

## Pre-extracted code snippets (VERBATIM — do not edit)

### Snippet A — the disconnect trap (`src/panel/lib/stream-controller.ts:105-122`)

```ts
/**
 * Abort the active generation for `tabId`. Finalizes directly: a port's own
 * onDisconnect does not fire for a disconnect() it initiated (only the
 * service worker's end sees it), so the panel must not wait for that event.
 */
export function abortGeneration(tabId: number): void {
  const stream = _activeStreams.get(tabId);
  if (stream) {
    stream.abort();
  } else if (core.getStateForTab(tabId)?.isGenerating) {
    _pendingAborts.add(tabId);
  }
}

/** Consume a Stop that was pressed before the stream opened. */
export function takePendingAbort(tabId: number): boolean {
  return _pendingAborts.delete(tabId);
}
```

### Snippet B — the counterpart comment (`src/panel/lib/stream-controller.ts:181-183`)

```ts
  // Fires only when the service worker's end goes away — never for our own
  // disconnect() (see abortGeneration).
  port.onDisconnect.addListener(() => finalize({ kind: 'disconnected' }));
```

### Snippet C — the storage quota fallback (`src/panel/state.ts:78-87`)

```ts
  const write = (value: TabState): Promise<void> => {
    try { return Promise.resolve(chrome.storage.session.set({ [key]: value })); } catch (e) { return Promise.reject(e); }
  };
  write(persistable)
    // storage.session has one quota (10MB) for every tab. When it is full,
    // keep the conversation and drop the cached page text — the next send
    // re-extracts it — instead of losing the whole write.
    .catch(() => write({ ...persistable, pageContent: '', pageExcerpt: '', pageUrl: '', pageParagraphs: [] }))
    .catch((e: unknown) => console.warn('[state] could not persist tab state:', e));
```

### Snippet D — the IME guard (`src/panel/components/composer/Composer.tsx:62-65`)

```ts
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // IME composition: Enter confirms the composition, it must NOT send
    // (nativeEvent.isComposing or the legacy keyCode 229 both cover it).
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
```

### Snippet E — the canvas taint trap (`src/panel/lib/share-image.ts:58-76`)

```ts
/**
 * Serialize `el` into a self-contained SVG (foreignObject), load it as an
 * image and paint it onto a canvas at `scale`. The card carries its own
 * inline <style> and no external url() references, and the SVG must be fed
 * to the Image as a data: URL — Chromium taints the canvas for ANY
 * foreignObject SVG loaded from a blob: URL (even bare text inside), while
 * the identical SVG via a data: URL exports cleanly.
 */
export async function rasterizeElement(
  el: HTMLElement,
  width: number,
  height: number,
  scale: number = PNG_SCALE,
): Promise<Blob> {
  const html = new XMLSerializer().serializeToString(el);
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
    `<foreignObject x="0" y="0" width="100%" height="100%">${html}</foreignObject></svg>`;
  const svgUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  const img = await loadImage(svgUrl);
```

### Snippet F — the leftover-style trap (`src/panel/lib/share-image.ts:22-39`)

```ts
/** Mount off-screen, read the laid-out height, remove immediately. */
function measureOffscreen(el: HTMLElement): number {
  el.style.position = 'fixed';
  el.style.left = '-9999px';
  el.style.top = '0';
  document.body.appendChild(el);
  try {
    return Math.ceil(el.getBoundingClientRect().height);
  } finally {
    el.remove();
    // Strip the off-screen positioning: the same node is serialized into the
    // SVG right after measuring, and a leftover fixed/-9999px card renders
    // as an (almost) blank PNG (verified on Chromium).
    el.style.removeProperty('position');
    el.style.removeProperty('left');
    el.style.removeProperty('top');
  }
}
```

### Snippet G — the version counter header (`src/panel/stores/tabs-store.ts:13-20`)

```ts
 * VERSION-COUNTER PATTERN
 * The core mutates TabState objects in place (PURE services like
 * history-ops rely on that), which is invisible to React's reference
 * equality. Every action therefore delegates to the core (or a PURE
 * service) and then bumps `version`; hooks subscribe to `version` and
 * re-read core state on change. The core's own notifications
 * (tabSwitched / isGenerating / pageInvalidated) are bridged the same way.
```

### Snippet H — the bump + the hook (`src/panel/stores/tabs-store.ts:116` and `209-220`)

```ts
  bump: () => set(s => ({ version: s.version + 1, ...mirrorCore() })),
```

```ts
export function useActiveTabState(): TabState | null {
  useTabsStore(s => s.version); // mutation signal
  const activeTabId = useTabsStore(s => s.activeTabId);
  return activeTabId != null ? core.getStateForTab(activeTabId) : null;
}
```

### Snippet I — never restore in-flight flags (`src/panel/state.ts:112-129`)

```ts
/**
 * State restored from chrome.storage.session outlives the panel that wrote
 * it, but in-flight work does not: a generation / podcast stream dies with
 * the panel. Restoring those flags as `true` used to leave the tab stuck
 * (every send silently ignored) until the user switched tabs.
 */
function restoreTabState(stored: TabState | undefined): TabState {
  if (!stored) return createFreshTabState();
  ensureMessageIds(stored.conversationHistory ?? []);
  return {
    ...stored,
    isGenerating: false,
    isPodcastGenerating: false,
    // A quiz stream dies with the panel that started it — never restore the
    // in-flight flag (same trap as isGenerating above).
    quizSession: stored.quizSession ? { ...stored.quizSession, generating: false } : undefined,
  };
}
```

### Snippet J — the MSE → WebAudio story (`src/panel/lib/tts/player.ts:16-24`)

```ts
// --- WebAudio sink ------------------------------------------------------------
//
// Each segment's mp3 is decoded independently (decodeAudioData) and scheduled
// sample-accurately back-to-back with AudioBufferSourceNodes. This replaces
// the old MediaSource pipeline: appending several separately-encoded mp3 files
// into ONE MSE timeline made Chrome repair the timeline under the playhead
// when a later file arrived (first-play "jump to the next segment" bug).
// Independent decoding has no shared timeline to repair — a jump is impossible.
```

### Snippet K — the "speak the error out loud" fix (`src/panel/lib/tts/player.ts:340-353`)

```ts
    onError: (msg, errorKey) => {
      // A segment failing (the engine already retried once) must not kill the
      // audio that is already playing: log it, let the scheduled audio play
      // out and finish naturally. Stop immediately only when nothing ever
      // started (no zombie "loading").
      console.error('[TTS] error:', msg);
      _errorFn?.(msg, errorKey);
      if (!_audioStarted) {
        _fullStopFn?.();
        return;
      }
      _drainedAll = true; // nothing more will arrive — treat the rest as the end
      maybeFinished();
    },
```

### Snippet L — the history double-send (the REAL bug, for the spot-the-bug) — `src/panel/lib/send.ts:204-210`

```ts
    // Newest turns within the history budget (the page already has its own).
    // The just-appended user message is EXCLUDED here and pushed explicitly
    // below — otherwise it is sent to the model TWICE (it is already in
    // conversationHistory) and needlessly consumes the trim budget.
    const { messages: recentHistory } = trimHistory((tabState.conversationHistory || []).slice(0, -1));
    messages.push(...recentHistory.map(historyOps.toApiMessage));
    messages.push(historyOps.toApiMessage(userMessage));
```

## Screens (6)

1. **分诊表：症状 → 去哪查** — HERO VISUAL. Build a `file-tree`? No — use `badge-list` or `pattern-cards` as a triage table. Recommended: `pattern-cards` × 6, each = a symptom + a pointer:
   - "点了发送，完全没反应，也没报错" → `panel/lib/send.ts` 的 `submit()` 守门链（多半是 `isGenerating` 卡住了）
   - "答案出来一半就停了" → `panel/lib/stream-controller.ts` 的 `finalize()`，看 outcome 是 aborted 还是 disconnected
   - "界面卡在'正在生成'，怎么点都没用" → `panel/state.ts` 的 `isGenerating` 标志 + `sync.ts` 的自愈逻辑
   - "改了数据，界面不刷新" → `panel/stores/tabs-store.ts` 的 `bump()`
   - "引用角标指错位置" → `shared/web-search.ts` 的 `insertCitationMarkers()`（码位换算）
   - "语音没声音 / 跳段" → `panel/lib/tts/player.ts`（WebAudio 排期）
   - "分享图片是空白的" → `panel/lib/share-image.ts`（画布污染 / 残留样式）
   - "中文打字按回车就把消息发出去了" → `panel/components/composer/Composer.tsx`（输入法）
   - Add a `callout callout-info`: 「**分诊的顺序**」—— 先问"这个症状在哪个页面出现"，再问"是数据问题还是显示问题"。数据问题看 `state.ts` / `history-ops.ts`；显示问题看 `stores/` / `components/`。

2. **陷阱一：自己断开自己，不会有人通知你** — code↔English translation block with Snippet A + B. Explain: 端口（Port）的 `onDisconnect` 回调，**只在对端断开时才触发**。你自己调 `port.disconnect()`，这个回调永远不会跑。
   - The symptom: 按了"停止"，界面一直转圈，因为收尾逻辑在等一个永远不会来的事件。
   - The fix: 不等事件，直接调 `finalize({kind:'aborted'})`。
   - `callout callout-warning`: 「**这是浏览器 API 的'反直觉'，不是 bug**」—— 文档写的是"当端口断开时触发"，很多人默认理解成"我断开也会触发"。AI 写这类代码时几乎必错 —— 所以这类地方必须写注释提醒后来的人。

3. **陷阱二：标志属于谁？** — code↔English translation block with Snippet I + H. Explain: `isGenerating` 是"这个对话正忙，别插队"的锁。它存在 `chrome.storage.session` 里，会跨页面存活。但**正在跑的活儿会随页面一起死**。所以恢复状态时必须把 in-flight 标志抹掉。
   - The symptom: 关掉侧边栏再打开，这个标签页永远"正在生成"，发送被静默忽略。
   - Explain the F17 twist: 现在有第二个页面（全屏标签页）了，"写这个标志的人"可能还活着 —— 所以恢复时改成"采纳"（adopt）而不是"抹掉"。
   - `callout callout-accent` aha: **「状态恢复是最容易出事的地方」** —— 因为它只在"关掉再打开"时才跑到，平时测试根本碰不到。

4. **陷阱三：改对了，界面却不动** — code↔English translation block with Snippet G + H. Explain: 这个项目的状态对象是**原地改**的（`tabState.conversationHistory.push(...)`）。React 判断"要不要重渲染"靠的是"对象是不是同一个引用" —— 原地改完引用没变，React 就不动。
   - The fix: `bump()` 把 `version` 加一，组件订阅 `version` 而不是订阅数据本身。
   - `callout callout-info`: 「**原地改 + 计数器**」是很多前端库解决"可变数据无法通知"的老办法。它有代价：组件每次都要重新算显示数据。但换来的是纯逻辑函数可以随便改状态，不用层层传回调 —— 这个项目就靠这一点把"重试/编辑/分支"这些功能写得非常短。

5. **陷阱四：两个 Chromium 的"惊喜"** — code↔English translation block with Snippet E + F + J. Two real traps:
   - **(a) 画布污染**：带 `foreignObject` 的 SVG，只要用 `blob:` URL 加载，Chrome 就认定画布被污染，`toBlob()` 直接抛 SecurityError —— 哪怕里面只有纯文字。换成 `data:` URL 就干净。（"污染"= 浏览器认为画布里可能有来自外部的像素，于是禁止你把它读出来。）
   - **(b) 离屏定位残留**：测量卡片高度时把元素挪到 `left:-9999px`，量完忘了把样式清掉 —— 同一个节点紧接着被序列化进 SVG，于是那张 PNG 几乎是空白的。
   - Add `callout callout-warning`: 「**这类 bug 没有报错**」—— 画布污染会报错（还算好），但残留样式不报错，只是图是白的。**"看起来是空的"是最难查的一类 bug。**

6. **找出这个 bug** — REQUIRED SPOT-THE-BUG. Use `.bug-challenge` with `.bug-code` and `.bug-line` rows, `onclick="checkBugLine(this, true/false)"`, a `.bug-feedback` div, and `data-explanation` on the correct line + `data-hint` on the others.
   - Present this BUGGY code (a naive rewrite of Snippet L — the real bug that shipped in this repo):
   ```
   1  const { messages: recentHistory } = trimHistory(tabState.conversationHistory || []);
   2  messages.push(...recentHistory.map(historyOps.toApiMessage));
   3  messages.push(historyOps.toApiMessage(userMessage));
   ```
   - The correct line to click is **line 1** — it must exclude the just-appended user message (`.slice(0, -1)`), otherwise the user's message is sent to the model twice.
   - Put the explanation on the line-1 element: "The user message was already appended to conversationHistory before extraction, so the history here already contains it — pushing it again sends it to the model twice, and it also eats into the trim budget for no reason. Fix: trimHistory((tabState.conversationHistory || []).slice(0, -1))."
   - Hints on lines 2 and 3: "This line is fine — it maps history entries into API messages." / "This line is also fine — the user message does need to be pushed explicitly."
   - Below the challenge: explain why it was hard to see — the model still answers, it just sees the question twice (and the history budget shrinks). "症状是'回答偶尔会重复我的问题'，但没有报错。"

7. **陷阱五：中文输入法** — code↔English translation block with Snippet D. Explain: 用拼音输入法打字时，按回车是"确认候选词"，不是"发送消息"。如果代码只判断 `e.key === 'Enter'`，就会在选词的中途把半截拼音发出去。
   - Explain the two guards: `isComposing`（标准做法）和 `keyCode === 229`（老浏览器的兼容写法）。
   - `callout callout-info`: 「**这是中文用户的第一个坑**」—— 大多数 AI 生成的"回车发送"代码都会漏掉这个判断。你要主动提。

8. **小测验：分诊** — 3 scenario questions:
   - Q1: 用户说"我按了停止按钮，界面还在转圈"。按分诊表，第一个该看哪里？ → correct: `stream-controller.ts` 的 `finalize()` / `abortGeneration()` —— 怀疑"收尾没被调用"，而不是先去查模型服务
   - Q2: 用户换了一台电脑，语音功能提示"缺少配置"。最可能的原因是？ → correct: TTS 的 App ID 存在 storage.sync（跟着账号走），访问密钥存在 storage.local（只在本机）；换机器只带走了前者，于是"有 App ID、没密钥"。两个密钥本来就不在一个抽屉里。
   - Q3: 你在侧边栏改了对话历史（新增一条消息），界面没刷新。你会怎么改？ → correct: 改完之后调 `useTabsStore.getState().bump()`。不要试图"让 React 感知到"—— 这个项目用计数器通知，不是靠引用变化。

## Interaction checklist
- [ ] SPOT-THE-BUG (`.bug-challenge` with `checkBugLine`) — REQUIRED
- [ ] 5 code↔English translation blocks (A+B, I+H, G+H, E+F+J, D) — REQUIRED (at least 4)
- [ ] `pattern-cards` × 6-8 (the triage table)
- [ ] 4 callouts
- [ ] quiz × 3
- [ ] Tooltips: 回调 (callback), 画布污染 (canvas tainting), 引用 (reference) vs 引用相等性, 输入法 (IME), 标志 (flag), 存储配额 (quota), 事件循环

## Reference sections
- content-philosophy.md, gotchas.md
- interactive-elements.md: 1, 2, 8 (Spot the Bug), 10, 11, 14
- design-system.md: Module Structure, Code Block Globals

## Voice
- Chinese (简体). Metaphor = **急诊室分诊台**. Do not reuse elsewhere.
- This module should feel like "啊，原来是这样" — not scary.

## Adjacent modules
- Prev: 05 — the clever tricks.
- Next: 07 — the big picture and the steering checklist.
