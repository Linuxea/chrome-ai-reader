# Module 04 — 外部世界：模型、搜索、语音与本地代工厂

## Teaching arc

- **Metaphor**: **一条供应链**（上游发电厂 → 中游印刷厂 → 下游快递）。这个扩展的角色是"印刷厂"：把网页原文排版成一份能读懂的提问单，交给上游的"发电厂"（模型）发电，再把发回来的电（文字/语音）送到你手上。**不要在别的模块复用供应链/发电厂/印刷厂。**
- **Opening hook**: "你自己写代码的时候，模型调用就是一次 `fetch`。但在这个浏览器插件里，这一步多了三件事：谁能调、密钥从哪来、失败了怎么办。"
- **Key insight**: 浏览器扩展调外部 API 时，密钥和"谁允许调"是**架构问题**，不是配置问题。这个项目用三层防线：`platform/settings.ts` 管密钥的家、worker 里的 `sw-router.ts` 管谁能调、`providers/` 管协议差异。
- **Practical payoff**: 学会这一层，你就知道"换个模型服务商要改哪几个文件"、"为什么换了服务商 API 报 400"、"成本在哪一段产生"。

## Pre-extracted code snippets (VERBATIM — do not edit)

### Snippet A — the two providers behind one interface (`src/background/chat-runner.ts:60-75`)

```ts
export async function resolveProvider(noKeyErrorKey = 'error.noApiKey'): Promise<ResolveResult> {
  const [s, stored] = await Promise.all([
    readSettings(['provider', 'apiKey', 'modelName', 'language']),
    readStoredSettings(['apiBase']),
  ]);
  if (!s.apiKey) return { ok: false, errorKey: noKeyErrorKey };
  const model = s.modelName;
  if (!s.modelName) return { ok: false, errorKey: 'error.noModelName' };
  const anthropic = s.provider === 'anthropic';
  const apiBase = (stored.apiBase || (anthropic ? DEFAULT_ANTHROPIC_API_BASE : DEFAULT_API_BASE)).replace(/\/+$/, '');
  const lang: Lang = s.language === 'en' ? 'en' : 'zh';
  return {
    ok: true,
    value: { provider: anthropic ? anthropicProvider : openaiProvider, config: { apiKey: s.apiKey, apiBase }, model, lang },
  };
}
```

**NOTE**: this block is verbatim from `src/background/chat-runner.ts:60-75`, including the `const model = s.modelName;` line. Copy it exactly.

### Snippet B — who is allowed to call which route (`src/background/sw-router.ts:18-27`)

```ts
export function senderKind(sender: chrome.runtime.MessageSender | undefined): SenderKind {
  if (!sender || sender.id !== chrome.runtime.id) return 'foreign';
  const url = sender.url ?? sender.origin ?? '';
  return url.startsWith(`chrome-extension://${chrome.runtime.id}/`) ? 'extension' : 'content';
}

function allowed(audience: Audience, kind: SenderKind): boolean {
  if (kind === 'foreign') return false;
  return audience === 'content' || kind === 'extension';
}
```

### Snippet C — the capability downgrade loop (`src/background/providers/openai.ts:130-141`)

```ts
    let attempt = build();
    let res = await request(config, attempt.body, signal);
    // Downgrade loop: each retry drops one field the provider rejected.
    for (let i = 0; !res.ok && res.status === 400 && i < 2; i++) {
      const msg = await errorMessage(res);
      const field = rejectedField(msg, attempt.sent);
      if (!field) throw new ProviderError(msg, res.status);
      markCapabilityIssue(key, field);
      attempt = build();
      res = await request(config, attempt.body, signal);
    }
    if (!res.ok) throw new ProviderError(await errorMessage(res), res.status);
```

### Snippet D — the TTS transport entry point (`src/panel/lib/tts/transport.ts`, `synthesizeBatch`) — verbatim

```ts
export async function synthesizeBatch(
  config: TtsConfig,
  text: string,
  opts: { mode: TtsMode; onChunk: (bytes: ArrayBuffer) => void; signal?: AbortSignal },
): Promise<void> {
  if (opts.signal?.aborted) return; // stopped before anything was sent — not even a socket is opened
  try {
    await runBatch(config, text, opts);
  } catch (e) {
    if (!(e instanceof TtsError) || !e.connectFailure) throw e;
    console.warn('[TTS] WebSocket unavailable, using the HTTP endpoint:', e.message);
    await synthesizeHttp(config, text, opts);
  }
}
```

- Screen「语音这一层：面板自己接的一条电话线」：豆包语音合成 3.0，一把 API Key（只存本机），按字符计费。这条线**不经过 worker**：服务要在握手时带钥匙，而浏览器 WebSocket 不能自己加请求头，只能靠「会话级规则」临时注入 —— 实测 Chrome 只认**页面**发起的连接、不认 worker 发起的，所以合成搬进了面板。一段 = 一批，每批回一个带独立文件头的 mp3，所以分段缓存 / 分段播放不用改。流程：面板切段逐批发送 → 同一条连接依次合成、音频一块块回来 → 进 IndexedDB 缓存、播放器接力播。

### Snippet E — the web search tool declaration (`src/background/providers/openai.ts:36-56`)

```ts
/** DeepSeek's server-side web search tool — declaring it lets the model search; it does not make it search. */
export const WEB_SEARCH_TOOL = { type: 'deepseek_web_search' } as const;

/**
 * F15: add the two messages that go with a web search declaration.
 * - the rule becomes its own system message right after the leading system
 *   messages (appending it to the article message would bury it under tens of
 *   thousands of characters);
 * - the `latest_reminder` goes directly before the LAST message, and only
 *   when that is the user message — the API rejects a reminder that is not
 *   immediately followed by one (400).
 */
export function withWebSearch(messages: WireMessage[], web: ChatRequest['webSearch']): WireMessage[] {
  if (!web) return messages;
  const out = [...messages];
  let head = 0;
  while (head < out.length && out[head].role === 'system') head++;
  out.splice(head, 0, { role: 'system', content: web.rule });
  if (out[out.length - 1]?.role === 'user') out.splice(out.length - 1, 0, { role: 'latest_reminder', content: web.reminder });
  return out;
}
```

### Snippet F — the podcast request: a plain `fetch` with the speech API Key (`src/background/sw-podcast.ts`) — verbatim

```ts
    const response = await fetch(PODCAST_SSE_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'x-api-key': config.speechApiKey,
        'x-api-resource-id': config.podcastResourceId || DEFAULT_PODCAST_RESOURCE_ID,
      },
```

### Snippet G — one IndexedDB for everything (`src/shared/db.ts:21`, `27-38`)

```ts
export const DB_VERSION = 4;
```

```ts
function upgrade(db: IDBDatabase): void {
  db.createObjectStore('chats', { keyPath: 'id' }).createIndex('updatedAt', 'updatedAt');
  db.createObjectStore('highlights', { keyPath: 'id' }).createIndex('url', 'url');
  if (!db.objectStoreNames.contains('annotations')) db.createObjectStore('annotations', { keyPath: 'key' });
  if (!db.objectStoreNames.contains('translations')) db.createObjectStore('translations', { keyPath: 'key' });
  db.createObjectStore('ttsAudio', { keyPath: 'key' }).createIndex('lastUsedAt', 'lastUsedAt');
}
```

**NOTE**: the real file's `upgrade` wraps each `createObjectStore` in an `if (!db.objectStoreNames.contains('...'))` guard, and deletes a legacy `pageRecords` store first. Use ONLY the two short blocks above — they are verbatim fragments of the file. Do not invent surrounding lines.

## Screens (5)

1. **外部世界全景：四家供应商 + 一份账单** — HERO VISUAL. `arch-diagram` with two zones:
   - `arch-zone-external` label "外部服务（花钱的地方）":
     - 模型 API — desc: "DeepSeek（默认）/ OpenAI 兼容的任何服务（Ollama、vLLM、Ark）/ Anthropic Claude。答一句话算一句话的钱。"
     - 联网搜索 — desc: "不是独立服务 —— 是 DeepSeek 服务端自带的一个工具。声明它，模型自己决定要不要用。"
     - 火山引擎 TTS — desc: "文字转语音。用一把 API Key 鉴权，按字符计费。"
     - 豆包语音播客 — desc: "把对话脚本变成两位主持人的播客音频。和朗读共用同一把 API Key，走 HTTP 接口，不需要本地代理。"
   - `arch-zone-browser` label "你自己机器上的数据":
     - storage.sync / storage.local / storage.session — desc: "三个不同的抽屉：跟账号走的、只在本机的、关掉浏览器就消失的。"
     - IndexedDB — desc: "一个真正的数据库，5 张表：对话、高亮、批注、翻译、TTS 音频缓存。"
   - Add `callout callout-info`: **「成本发生在哪」** —— 钱花在模型、朗读和播客上。IndexedDB、浏览器存储都不花钱。所以"要不要加功能"这个问题，先看它会不会多调一次模型。

2. **两个模型服务商，一套代码** — code↔English translation block with Snippet A. Explain: 这个扩展同时支持 DeepSeek/OpenAI 兼容协议 和 Anthropic 原生协议。用户只改一个设置项，worker 换掉整个"翻译官"。
   - Add a `pattern-cards` × 2: "OpenAI 兼容协议" (一行 JSON、一行 SSE、几乎所有厂商都抄) vs "Anthropic 原生协议" (消息是数组、内容是分块、thinking 是独立字段).
   - Explain what `apiBase` is: "模型服务的门牌号"。And the `/v1` gotcha: apiBase 不带 `/v1`，路径是 `{apiBase}/chat/completions`.

3. **谁能调你的后台：一次"门卫检查"** — code↔English translation block with Snippet B. Explain the three sender kinds: extension（你自己的页面）、content（网页里的脚本）、foreign（别的扩展 / 恶意网页）。foreign 一律拒绝。
   - Add `callout callout-accent` aha: **「这不是过度设计」** —— 一个恶意网页可以给你的内容脚本发消息。如果路由不检查来源，它就能通过你的扩展去"拿模型列表"，甚至把你自己的 API 地址换掉（SSRF 类攻击）。一行 `sender.id !== chrome.runtime.id` 就是门卫。
   - Add `badge-list` of the manifest permissions: `activeTab`（只在你点了扩展图标的那一刻，才允许碰这个标签页）、`sidePanel`（侧边栏）、`scripting`（往页面里注入脚本）、`storage`、`tabs`、`contextMenus`、`clipboardWrite`（写剪贴板——分享图片要用）。每条配一句大白话。

4. **换个服务商就报 400？这个项目自己会"降级"** — code↔English translation block with Snippet C. Explain 能力记忆（capabilities）：某个服务商不支持 `response_format`（JSON 模式）或 `stream_options`（要 token 数）时，第一次被拒就记住，以后再也不发那个字段。
   - Add `callout callout-info`: 这就是为什么有些 AI 工具"第一次报错，第二次就好了" —— 服务端记住了你。

5. **播客这一层：为什么不再需要本地小服务器** — 历史（一句话带过）：播客以前只有 WebSocket，浏览器不给它的握手加请求头，于是先后有过「本地代理」（本机跑小 Node 服务代为连线，每次得先启动）和「直连」（worker 自己连线 + 临时规则塞请求头，在现在的 Chrome 上不生效）两个绕路办法。现在：火山提供普通 HTTP 接口，`fetch` 天生能带请求头，worker 自己发请求即可，钥匙和朗读是同一把 API Key。Use Snippet F.
   - `pattern-cards` × 2: "以前：WebSocket，只好绕路" vs "现在：普通 HTTP 请求".
   - `step-cards` × 3: worker 发请求（脚本 + API Key）→ 服务端按事件流回音频（夹着每轮开始 / 结束时间）→ worker 转译给面板，播放器接力播。
   - `callout callout-warning`: **「这个接口拒绝你的时候，也回 200」** —— Key 错了状态码仍是 200，错误在事件流里（事件 153，Invalid X-Api-Key）；代码不凭状态码下结论，读到它就提示「播客鉴权失败」；流中途断掉或 120 秒无动静也当错误报出。

6. **小测验：外部这一层** — 3 questions:
   - Q1: 你把 API 地址换成公司的自建 vLLM，第一次请求 400 说 "response_format unsupported"。第二次同样的请求成功了。为什么？ → correct: 能力降级记忆，第一次被拒后就把那个字段记下了
   - Q2: 一个网页（不是你打开的扩展）尝试通过你的扩展去调用模型列表接口。会发生什么？ → correct: sw-router 判定为 foreign，直接丢弃
   - Q3: 你想加一个"把答案翻译成日语"的功能，最省事的位置是？ → options: 在 background/providers/ 里加一个 provider / 在 shared/prompts.ts 里加一条提示词，然后在 worker 里用已有的 completeChat 跑一次 / 在 panel/components 里直接 fetch / 在 content 脚本里做。正确：第二个（提示词 + 复用已有的一次性调用通道）
   - Explanations teach something new.

## Interaction checklist
- [ ] `arch-diagram` — REQUIRED
- [ ] 3 code↔English translation blocks (A, B, C) — REQUIRED
- [ ] `pattern-cards` × 4 (2 pairs)
- [ ] `badge-list` (manifest permissions)
- [ ] 2-3 callouts
- [ ] quiz × 3
- [ ] Tooltips: API, SSE, WebSocket, JSON, 401/400, 端点 (endpoint), 上下文窗口, 能力降级, 剪贴板权限, IndexedDB

## Reference sections
- content-philosophy.md, gotchas.md
- interactive-elements.md: 1, 2, 6, 10, 11, 13, 14
- design-system.md: Module Structure, Code Block Globals

## Voice
- Chinese (简体). Metaphor = **供应链（发电厂 / 印刷厂 / 快递）**. Do not reuse elsewhere.

## Adjacent modules
- Prev: 03 — the messaging channels.
- Next: 05 — the clever engineering tricks.
