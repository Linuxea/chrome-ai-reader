# Module 02 — 认识演员：四个角色与它们的边界

## Teaching arc

- **Metaphor**: **编辑部**（一家新闻编辑部：驻站记者在前线采编、编辑在台前跟读者对话、主编在后台调度、通讯社在外部供稿）。**这个比喻不要在别的模块复用。**
- **Opening hook**: "上一模块我们追了一个包裹走完全程。这一模块给路上遇到的每个人发一张名片——他们是谁、管什么、边界在哪。"
- **Key insight**: 浏览器扩展和普通网页应用最大的结构差异是：**代码被切成好几个互不相连的"进程"**（侧边栏页、网页里的内容脚本、后台 worker、设置页）。它们不能互相 `import`，只能通过浏览器提供的"消息通道"通信。所以"这段逻辑该放哪"不是审美问题，是**架构问题**。
- **Practical payoff**: 学会了边界，你就能对 AI 说"把这段放到 platform/，不要放 panel/lib/"，而 AI 不会给你造一个循环依赖。

## Pre-extracted code snippets (VERBATIM — do not edit)

### Snippet A — the four-way split (`src/panel/main.tsx` exists; use the structure from the file tree below instead)

### Snippet B — the platform layer is the ONLY place that touches `chrome.*` (`src/platform/settings.ts:17-53`, use the interface only)

```ts
export interface Settings {
  // Chat provider
  provider: 'openai' | 'anthropic';
  apiKey: string;
  apiBase: string;
  modelName: string;
  systemPrompt: string;
  citations: boolean;
  /**
   * F15: web search on the chat mainline — DeepSeek's server-side
   * `deepseek_web_search` tool. ON by default: search is the norm, and
   * declaring the tool does not force a search (the model decides per
   * question). This is the opt-out.
   */
  webSearch: boolean;
  // UI
  language: string;
  darkMode: boolean;
  themeName: string;
  suggestQuestions: boolean;
```

### Snippet C — secrets go to a different storage area (`src/platform/settings.ts:63-64` + `84-84`)

```ts
/** Keys stored in chrome.storage.local and never exported unless asked. */
export const SECRET_KEYS: readonly SettingKey[] = ['apiKey', 'ttsAccessKey'];
```

```ts
export const isSecret = (key: string): boolean => (SECRET_KEYS as readonly string[]).includes(key);
```

### Snippet D — read routing (use `src/platform/settings.ts:100-112`)

```ts
export async function readSettings<K extends SettingKey>(keys: readonly K[]): Promise<Partial<Pick<Settings, K>>> {
  const { secret, plain } = split(keys);
  const [local, sync] = await Promise.all([
    secret.length ? chrome.storage.local.get(secret) : Promise.resolve({} as Record<string, unknown>),
    chrome.storage.sync.get([...plain, ...secret]),
  ]);
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    const v = isSecret(k) && isSet(local[k]) ? local[k] : sync[k];
    out[k] = isSet(v) ? v : SETTING_DEFAULTS[k];
  }
  return out as Partial<Pick<Settings, K>>;
}
```

### Snippet E — the typed port openers (`src/platform/ports.ts:29-38`)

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
export const openPodcastLLMPort = (): chrome.runtime.Port => openPort(PORT_NAMES.PODCAST_LLM);
export const openPodcastAudioPort = (): chrome.runtime.Port => openPort(PORT_NAMES.PODCAST_AUDIO);
export const openAnnotationPort = (): chrome.runtime.Port => openPort(PORT_NAMES.ANNOTATION);
export const openTranslatePort = (): chrome.runtime.Port => openPort(PORT_NAMES.TRANSLATE);
```

**NOTE**: the real file's `openPodcastAudioPort` line reads `export const openPodcastAudioPort = (): chrome.runtime.Port => openPort(PORT_NAMES.PODCAST_AUDIO);` (with a space before the colon). Prefer using only lines 29-33 for the translation block — it is short and complete on its own.

### Snippet F — the content-script fallback (`src/platform/messaging.ts:26-34`)

```ts
export async function sendToContentScript<T = unknown>(tabId: number, message: unknown): Promise<T> {
  try {
    return await chrome.tabs.sendMessage(tabId, message) as T;
  } catch {
    // "Receiving end does not exist" — no content script in this tab yet.
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    return await chrome.tabs.sendMessage(tabId, message) as T;
  }
}
```

### Snippet G — the file tree (build it as a `file-tree` HTML block)

```
src/
  shared/      纯数据 + 工具函数，任何人都能用（提示词、协议、Markdown 清洗、IndexedDB）
  platform/    唯一允许碰 chrome.* 的地方（设置、端口、消息、标签页）
  panel/       侧边栏 React 应用
    state.ts   无框架的"每个标签页一份状态"内核
    lib/       控制器和纯逻辑（发送、流控、TTS、测验、播客）
    stores/    zustand 状态仓库（给 React 用的）
    components/ UI 组件
  background/  后台 worker（调度 + 调模型 + 存高亮）
  content/     跑在网页里的脚本（读正文、划线、批注）
  options/     设置页（另一个 React 应用）
```

## Screens (5)

1. **为什么这个项目被切成四块？** — Explain the MV3 reality with a visual. `arch-diagram` with zones:
   - `arch-zone-browser` zone label "浏览器里的三个世界":
     - 侧边栏 (panel/) — desc: "你看到的那个聊天窗。它是独立的一个网页，和你正在读的文章完全隔离。"
     - 网页内容脚本 (content/) — desc: "偷偷跑在文章页面里的脚本。它是唯一能看见文章 DOM 的角色。"
     - 后台 worker (background/) — desc: "没有界面的常驻后台。它是唯一能安全地拿 API 密钥、并且能在侧边栏关掉后继续干活的地方。"
   - `arch-zone-external` zone label "浏览器之外":
     - 模型 API — desc: "DeepSeek / OpenAI 兼容服务 / Anthropic。真正产生文字的地方。"
     - 火山引擎 TTS — desc: "把文字变成语音。"
     - 你的浏览器存储 — desc: "三个区：local（只在这台机器）、sync（跟着账号走）、session（关掉浏览器就没）。"
   - `arch-description` div at the end with id `arch-desc` and initial text "点任意一块，看它负责什么".
   - Add a `callout callout-accent` aha: **「为什么必须有后台 worker？」** — 侧边栏是网页，网页一关就没了；而且网页里的 JS 不该碰你的 API 密钥（那个页面可能自己就是恶意页面）。worker 是浏览器给扩展留的"保险箱"。

2. **编辑部里每个人管什么** — `icon-rows` with 4 rows (icon-circle + strong + p):
   - 🧑‍💻 侧边栏 `panel/` — "你看到的一切：聊天窗口、快捷按钮、设置里的各种开关。"
   - 🔍 网页内容脚本 `content/` — "钻进你正在读的那篇文章里，提取正文、划线、显示批注气泡。"
   - 🧭 后台 worker `background/` — "总调度：转发请求给模型、接通 TTS、管理右键菜单、存高亮到数据库。"
   - ⚙️ 设置页 `options/` — "另一个独立页面，专门放配置项。它和侧边栏不共享任何代码。"
   - Add below: 一句话总结 —— 「侧边栏管"说"，内容脚本管"看"，worker 管"跑"，设置页管"配"。」

3. **边界是用工具强制的，不是靠自觉** — HERO VISUAL. `file-tree` (Snippet G) + a `badge-list` showing the layer rules, quoting `.dependency-cruiser.cjs` rules. Show 4-5 `badge-item` entries:
   - `shared/` badge-code → "叶子：谁都能用，但不能反过来依赖别人"
   - `platform/` → "只能依赖 shared，不能知道谁在调用它"
   - `panel/` → "不许 import background/ 或 content/ —— 要通信就发消息"
   - `panel/state.ts` → "在所有 panel 层之下"
   - `options/` ↔ `panel/` → "两个页面之间零 import，只共用 shared/ + platform/"
   - Add a `callout callout-info`: 「**依赖检查器（dependency-cruiser）**」—— 一个专门"禁止某些 import"的工具。它解析真实的 import 目标（不是看字符串），所以你没法用改写 import 路径的方式绕过它。`npm run lint:deps` 会在 CI 里跑，循环依赖直接让构建失败。

4. **密钥该放哪儿：一个只有一处知道答案的地方** — code↔English translation block with Snippet D (or C + D). Explain: `chrome.storage.sync` 跟着你的 Google 账号走（换电脑也在），`chrome.storage.local` 只在这台机器上。API 密钥属于后者。调用方**永远不选区**，是 `settings.ts` 按 key 决定。
   - Add a small `pattern-cards` (2 cards): `storage.sync` (跟着账号走 / 适合"主题、语言、模型名") vs `storage.local` (只在本机 / 适合"API 密钥、访问密钥").
   - `callout callout-warning`: 「曾经真出过事故」—— TTS 的 App ID 存在 sync、访问密钥存在 local。用户换机器只带走了前者，于是"App ID 有、密钥没了"，语音功能集体哑火。这就是为什么密钥必须和普通设置分居。

5. **小测验：该往哪放？** — quiz, 3 scenario questions:
   - Q1: 你要加一个功能：读取用户最近打开的 5 个标签页标题。逻辑该放哪？ → correct: `src/platform/tabs.ts`（碰 chrome.tabs 的地方只有 platform），并在 `panel/lib/` 写一个纯函数包装。选项：panel/components 里直接调 chrome.tabs / background/ 里写 / platform/ 里加一个 API / shared/ 里写
   - Q2: 你要在设置页显示"当前模型名"。设置页和侧边栏是两个页面，能直接 import 侧边栏的组件吗？ → correct: 不能 —— options/ 和 panel/ 之间零 import，只能共用 shared/ + platform/
   - Q3: 你想加一个新的设置项 "回答里是否显示引用编号"。默认值放哪？ → correct: `platform/settings.ts` 的 `SETTING_DEFAULTS`，读取一律走 `readSettings`，不要在调用点写 `?? true`
   - Explanations teach something new; no scoring.

## Interaction checklist
- [ ] `arch-diagram` (clickable) — REQUIRED
- [ ] `icon-rows` × 4
- [ ] `file-tree` — REQUIRED
- [ ] `badge-list` (layer rules)
- [ ] code↔English translation block (Snippet D or C) — REQUIRED
- [ ] `pattern-cards` × 2 (storage areas)
- [ ] 2 callouts
- [ ] quiz × 3
- [ ] Tooltips: 内容脚本 (content script), 后台 worker (service worker), 依赖检查器 / dependency-cruiser, import, 循环依赖 (circular dependency), 密钥 (secret/API key), 同步存储 (chrome.storage.sync)

## Reference sections
- content-philosophy.md (all), gotchas.md (all)
- interactive-elements.md: 1, 2, 6 (arch diagram), 10, 11, 13 (badges), 14, 15 (file tree), 16
- design-system.md: Module Structure, Code Block Globals

## Voice
- Chinese (简体). Conversational. Metaphor = **编辑部** (newsroom). Do NOT reuse 新闻/编辑部 elsewhere.

## Adjacent modules
- Prev: 01 — the journey.
- Next: 03 — how these four actually talk to each other.
