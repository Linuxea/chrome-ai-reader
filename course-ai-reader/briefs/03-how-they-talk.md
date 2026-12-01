# Module 03 — 他们怎么对话：专线电话、明信片与契约

## Teaching arc

- **Metaphor**: **专线电话 vs 寄明信片**。端口（Port）= 一条一直占着的专线电话，双方都能随时说话；一次性消息（sendMessage）= 寄一张明信片，寄出去就完事。**不要在别的模块复用电话/明信片比喻。**
- **Opening hook**: "上一模块我们认识了三个人。现在要问的是：他们明明在同一个浏览器里，为什么不能直接说话？"
- **Key insight**: 浏览器扩展的每个"世界"是独立的 JS 运行时，没有共享内存。它们只能通过浏览器提供的通道通信。这个项目只有两种通道：**端口**（双向、长连接、会话期一直开着）和**一次性消息**（一问一答）。选错通道，症状是"偶尔不刷新""偶尔丢事件"。
- **Practical payoff**: 学会了通道与契约，你就知道"为什么加一个新功能要同时改协议文件和两端"、"为什么 worker 里要有一张路由表"、"为什么类型定义要放在 shared/ 而不是各写一份"。

## Pre-extracted code snippets (VERBATIM — do not edit)

### Snippet A — opening a typed port (`src/platform/ports.ts:20-35`)

```ts
export function openPort(name: PortName): chrome.runtime.Port {
  return chrome.runtime.connect({ name });
}

// --- Convenience constructors per port name ---------------------------------
// These exist so call sites read as intent ("open the AI chat port") rather
// than magic strings, and so renames touch one place.

export const openAIChatPort = (): chrome.runtime.Port => openPort(PORT_NAMES.AI_CHAT);
export const openTTSPort = (): chrome.runtime.Port => openPort(PORT_NAMES.TTS);
export const openTTSDownloadPort = (): chrome.runtime.Port => openPort(PORT_NAMES.TTS_DOWNLOAD);
export const openSuggestPort = (): chrome.runtime.Port => openPort(PORT_NAMES.SUGGEST_QUESTIONS);
```

### Snippet B — the port name registry (`src/shared/protocol.ts:23-35`)

```ts
export const PORT_NAMES = {
  AI_CHAT: 'ai-chat',
  TTS: 'tts',
  TTS_DOWNLOAD: 'tts-download',
  SUGGEST_QUESTIONS: 'suggest-questions',
  PODCAST_LLM: 'podcast-llm',
  PODCAST_AUDIO: 'podcast-audio',
  ANNOTATION: 'annotation',
  /** F7 immersive translation (content script ↔ worker). */
  TRANSLATE: 'translate',
} as const;

export type PortName = (typeof PORT_NAMES)[keyof typeof PORT_NAMES];
```

### Snippet C — the wire contract (`src/shared/protocol.ts:99-122`)

```ts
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
```

### Snippet D — the worker's route table (`src/background/sw-router.ts:36-66`)

```ts
const portRoutes = new Map<string, { audience: Audience; handle: PortHandler }>();
const messageRoutes = new Map<string, { audience: Audience; handle: MessageHandler }>();

/** Register a long-lived Port channel. `handle` runs for every message on the port. */
export function registerPort(name: PortName, audience: Audience, handle: PortHandler): void {
  portRoutes.set(name, { audience, handle });
}

/**
 * Register a one-shot `action`. Return `true` from `handle` to keep the
 * response channel open for an async sendResponse.
 */
export function registerMessage(action: string, audience: Audience, handle: MessageHandler): void {
  messageRoutes.set(action, { audience, handle });
}

export function dispatchConnect(port: chrome.runtime.Port): void {
  const route = portRoutes.get(port.name);
  if (!route) return;
  if (!allowed(route.audience, senderKind(port.sender))) {
    try { port.disconnect(); } catch { /* already gone */ }
    return;
  }
  port.onMessage.addListener(async (msg: Record<string, unknown>) => {
    try {
      await route.handle(msg, port);
    } catch (e) {
      console.error(`[sw] ${port.name} handler failed:`, e);
    }
  });
}
```

### Snippet E — registering the AI chat route (`src/background/service-worker.ts:42-51`)

```ts
registerPort(PORT_NAMES.AI_CHAT, 'extension', async (msg, port) => {
  const req = msg as unknown as AIChatRequest;
  if (req.type === 'chat') {
    await callOpenAI(req.messages, port, {
      response_format: req.response_format as Record<string, unknown> | undefined,
      temperature: req.temperature,
      webSearch: req.webSearch,
    });
  }
});
```

### Snippet F — one-shot messaging wrappers (`src/platform/messaging.ts:13-20`)

```ts
/** Send a one-shot message to the background/runtime. */
export function sendMessage(message: unknown): Promise<unknown> {
  return chrome.runtime.sendMessage(message);
}

/** Send a one-shot message to a specific tab's content script. */
export function sendTabMessage(tabId: number, message: unknown): Promise<unknown> {
  return chrome.tabs.sendMessage(tabId, message);
}
```

### Snippet G — the panel listening to the port (`src/panel/lib/stream-controller.ts:135-136` and `150-153`)

```ts
  const port = openAIChatPort();
  port.postMessage({ type: 'chat', messages, ...(options.webSearch ? { webSearch: true } : {}) });
```

```ts
  port.onMessage.addListener((msg: StreamMessage) => {
    if (finished) return;
    if (msg.type === 'thinking') {
      streamApi.appendThinking(tabId, msg.content || '');
      relayStreamEvent(tabId, msg);
    } else if (msg.type === 'chunk') {
      streamApi.appendAnswer(tabId, msg.content || '');
```

## Screens (6)

1. **两种传话方式** — HERO VISUAL. Side-by-side `pattern-cards` × 2 (or a two-column comparison):
   - **专线电话（Port）** — desc: "打开后一直在线，双方随时可以说话。用来做'流式输出'：模型吐一段，你那边收一段。生命周期和一次回答一样长。"
   - **明信片（sendMessage）** — desc: "寄出去，收到一封回信，用完即弃。用来做'一次性查询'：取模型列表、读一次页面正文。"
   - Below: a `callout callout-accent` aha: **「怎么选？」** —— 判据只有一条：**结果是不是一块一块来的？** 是 → 端口；不是 → 明信片。用明信片做流式，模型吐到一半你只能干等；用端口做一次性查询，你会留下一条永远不关闭的连接。

2. **打开一条专线：名字代替暗号** — code↔English translation block with Snippet A (+ mention Snippet B). Explain: 端口名字是一串字符串（`'ai-chat'`），以前它在 10 个地方被手写出来；现在只有一个地方定义（`PORT_NAMES`），其他地方只能用 `openAIChatPort()`。
   - Add `badge-list` of the 8 port names with one-line plain-English meanings: ai-chat（问答）, tts（朗读）, tts-download（下载朗读）, suggest-questions（推荐追问）, podcast-llm（播客脚本）, podcast-audio（播客音频）, annotation（深度批阅）, translate（对照翻译）.

3. **线路协议 = 一份合同** — code↔English translation block with Snippet C. Explain the `type` field is the "这句话是什么意思"的标签。Explain `thinking` vs `chunk`（模型在思考时先吐思考过程，再吐正式答案）。Explain `retry`（"刚才那次断了，我重来了"）and `search_event`.
   - Add `callout callout-info`: **「为什么协议定义放在 shared/？」** —— 因为 worker 和侧边栏是两个独立打包的文件，谁也看不见谁的源码。只有一份定义放在两边都能 import 的地方，两边才可能说同一种话。改一个字段，两边同时编译报错 —— 这比"运行时才发现"好一万倍。

4. **后台的接线板** — code↔English translation block with Snippet D + Snippet E. Explain: worker 不是一堆 if/else，而是一张路由表（route table）：名字 → 处理函数 + 谁能用。`dispatchConnect` 接到连接时查表。
   - Add a small diagram or `icon-rows`: 端口路由（8 条长连接）/ 一次性路由（取模型、划线、批注缓存…）.

5. **群聊：一次问答在四个房间之间流动** — REQUIRED GROUP CHAT. `.chat-window` with `id="chat-module3"`. Messages with `data-sender` and `data-msg`. Use `.chat-avatar` with inline `style="background: var(--color-actor-N)"` and a `.chat-sender` span. `.chat-typing` block with a `.chat-avatar` inside. `.chat-controls` with `.chat-next-btn` / `.chat-all-btn` / `.chat-reset-btn` and a `.chat-progress` span.
   - Cast: 侧边栏 (actor-1), 后台 worker (actor-2), 模型服务 (actor-3), 内容脚本 (actor-4).
   - Script (~7 messages):
     0. 侧边栏 → 后台: "帮我问：这段在说什么？" (a chat request)
     1. 后台 → 模型: "先取规则和文章，再把问题送进去。"
     2. 模型 → 后台: "我开始吐字了：'这段讲的是……'" (chunk)
     3. 后台 → 侧边栏: "收到，转给你" (chunk)
     4. 模型 → 后台: "再补一句：'……所以结论是 X。'" (chunk)
     5. 后台 → 侧边栏: "最后一段"
     6. 模型 → 后台: "说完了，结束原因：正常，用了 812 个 token。" (done)
     7. 后台 → 侧边栏: "done —— 存进历史，标题栏也更新。"
   - Keep every message SHORT (one line).
   - After the chat, a one-paragraph explanation: 端口两端都能说话，所以"边生成边显示"才成立。

6. **一条消息的完整往返（动画）** — REQUIRED FLOW. `.flow-animation` with `data-steps='[...]'`, 5 actors:
   `flow-actor-1` 侧边栏, `flow-actor-2` 后台 worker, `flow-actor-3` 模型 API, `flow-actor-4` 历史存储(IndexedDB).
   - steps:
     1. `{"highlight":"flow-actor-1","label":"侧边栏把消息数组发到 ai-chat 端口"}`
     2. `{"highlight":"flow-actor-2","label":"worker 查路由表，找到 chat 处理器","packet":true,"from":"actor-1","to":"actor-2"}`
     3. `{"highlight":"flow-actor-3","label":"worker 把请求转给模型，开始读 SSE 流","packet":true,"from":"actor-2","to":"actor-3"}`
     4. `{"highlight":"flow-actor-2","label":"每收到一段，worker 就转成一个 chunk 消息","packet":true,"from":"actor-3","to":"actor-2"}`
     5. `{"highlight":"flow-actor-1","label":"侧边栏把 chunk 追加到屏幕上的答案里","packet":true,"from":"actor-2","to":"actor-1"}`
     6. `{"highlight":"flow-actor-4","label":"结束时整条答案写进 IndexedDB 存档","packet":true,"from":"actor-2","to":"actor-4"}`
   - Add a caption explaining: "端口是双向的，所以第 4、5 步不用等模型说完。"

7. **小测验：通道与契约** — 3 questions:
   - Q1: 你要加一个"一键导出当前对话为 Markdown 文件"。这个功能需要模型吗？需要端口吗？ → correct: 不需要模型，也不需要端口 —— 一次性把数据取出来写文件就行。但如果要在导出时让模型再润色一遍，那就要端口。
   - Q2: 你加了一个新端口 `podcast-transcript`，但改了名字却忘了改后台。结果是？ → correct: 后台的路由表查不到这个端口名，dispatchConnect 直接 return —— 连接建起来了但永远没人处理，表现是"点了没反应"
   - Q3: 你在侧边栏和后台各写了一份 `interface StreamMessage`。会有什么问题？ → correct: 两份定义可以悄悄分叉，编译不报错，运行时才炸。协议必须只有一份，放在 shared/protocol.ts

## Interaction checklist
- [ ] GROUP CHAT animation (`.chat-window` id `chat-module3`) — REQUIRED
- [ ] FLOW animation (`.flow-animation`) — REQUIRED
- [ ] 3 code↔English translation blocks (A, C, D) — REQUIRED
- [ ] `pattern-cards` × 2 (port vs one-shot)
- [ ] `badge-list` (8 port names)
- [ ] 2 callouts
- [ ] quiz × 3
- [ ] Tooltips: 端口 (port), 契约 (contract), 类型定义 (type definition), 路由表 (route table), 一次性消息, SSE, 运行时 (runtime)

## Reference sections
- content-philosophy.md, gotchas.md
- interactive-elements.md: 1, 2, 4 (Group Chat), 5 (Message Flow), 10, 11, 13, 14
- design-system.md: Module Structure, Code Block Globals

## Voice
- Chinese (简体). Metaphor = **专线电话 vs 寄明信片**. Do not reuse elsewhere.

## Adjacent modules
- Prev: 02 — the cast.
- Next: 04 — the outside world the worker talks to.
