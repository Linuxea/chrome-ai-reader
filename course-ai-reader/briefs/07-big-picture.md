# Module 07 — 全局图与交通规则：如何指挥 AI 改造它

## Teaching arc

- **Metaphor**: **地图与交通规则**（一张城市地图 + 交通法规 + 施工告示牌）。前面六模块是"逛街区"，这一模块是"看地图、认单行道、并学会看施工围挡"。**不要在别的模块复用地图/交通规则。**
- **Opening hook**: "你现在已经知道每个街区归谁管。这一模块给你一张完整的地图，路上有单行道（层次规则），有施工围挡（被测试钉死的行为），还有一张'施工须知'——这就是你以后指挥 AI 的清单。"
- **Key insight**: 这个项目之所以能长期演进而不烂掉，靠的不是"某个人很厉害"，而是**三道机械化的护栏**：依赖规则（不许乱 import）、测试（不许改坏语义）、构建期检查（不许有循环依赖）。你不需要变成工程师才能用上它们——你要学会**在给 AI 下指令时把护栏说出来**。
- **Practical payoff**: 最后的"指挥 AI 施工须知"是本课最实用的一段：照着说，AI 就能一次改对，而不是改完你就想重写。

## Pre-extracted code snippets (VERBATIM — do not edit)

### Snippet A — the layer rule helper (` .dependency-cruiser.cjs`, lines 10-12)

```js
const layer = (name, from, to, comment) => ({ name, severity: 'error', comment, from: { path: from }, to: { path: to } });
```

### Snippet B — the actual traffic rules (`.dependency-cruiser.cjs`, the `forbidden` array)

```js
    layer('shared-is-a-leaf', '^src/shared/', '^src/(platform|panel|background|content|options)/',
      'shared/ is pure data + helpers usable from every context.'),
    layer('platform-only-uses-shared', '^src/platform/', '^src/(panel|background|content|options)/',
      'platform/ wraps chrome.* for everyone; it must not know its callers.'),
    layer('contexts-are-separate', '^src/(background|content)/', '^src/(panel|options)/',
      'The worker and content script are separate bundles; share code through shared/.'),
    layer('panel-does-not-import-other-contexts', '^src/panel/', '^src/(background|content)/',
      'Talk to the worker / content script over messages, not imports.'),
    layer('panel-state-below-everything', '^src/panel/state\\.ts$', '^src/panel/(lib|stores|hooks|components)/',
      'state.ts is the framework-free tab-state core; it sits under every panel layer.'),
```

### Snippet C — the cycle ban (`.dependency-cruiser.cjs`)

```js
    {
      name: 'no-circular',
      severity: 'error',
      comment: 'Import cycles make init order and mocking fragile.',
      from: {},
      to: { circular: true },
    },
```

### Snippet D — the two-phase build (`vite.config.js`, lines 9-16)

```js
// Vite empties outDir on EVERY watch rebuild, which would delete those
// bundles — so only empty it for one-shot builds.
const isWatch = process.argv.includes('--watch') || process.argv.includes('-w');

// DIST_DIR overrides the output directory (absolute path, e.g. a Windows
// drive mount so the unpacked extension survives WSL being shut down).
const outDir = process.env.DIST_DIR || 'dist';
```

### Snippet E — the IIFE entries (`scripts/iife-config.js`)

```js
export const IIFE_ENTRIES = [
  { input: 'src/content/index.ts', name: 'content' },
  { input: 'src/background/service-worker.ts', name: 'background' },
];
```

### Snippet F — the IIFE output constraint (`scripts/iife-config.js`)

```js
  return {
    file: resolve(ROOT, `${DIST_DIR}/${name}.js`),
    format: 'iife',
    // Dependencies with dynamic import() (e.g. @anthropic-ai/sdk) would
    // otherwise need code splitting, which IIFE output cannot do.
    inlineDynamicImports: true,
    sourcemap: dev ? 'inline' : false,
  };
```

### Snippet G — the prompt guard test (existence + idea only; quote the file name, do not fabricate its content)

The repo has `tests/shared/no-inline-prompts.test.ts`, which fails the build if a chat message contains a literal prompt string outside `src/shared/prompts.ts`. Mention it in prose only — DO NOT invent code for it.

## Screens (5)

1. **一张地图：整件事的全貌** — HERO VISUAL. Use `arch-diagram` with three zones:
   - `arch-zone-browser` label "浏览器里（三个互不相连的进程）":
     - 侧边栏 panel/ — desc: "React 19 + zustand。state.ts 是内核，stores 是给 React 的门面，lib 是控制器，components 是皮。"
     - 内容脚本 content/ — desc: "读正文、切段落、划线高亮、批注气泡。"
     - 后台 worker background/ — desc: "chat-runner 统一调度所有模型调用；providers/ 适配各家协议；sw-router 决定谁能调。"
   - `arch-zone-external` label "浏览器外":
     - 模型 / 搜索 / TTS / 本地代理
   - `arch-zone-browser` (second zone) label "浏览器里（数据）":
     - IndexedDB（5 张表）、storage.sync / local / session
   - Under it a `callout callout-accent` aha: **「整个扩展没有一个后端服务器」** —— 你装的这个"小🍐子"，全部代码都在你自己的浏览器里跑。唯一的外部依赖是模型 API 和 TTS。隐私上的含义：文章内容只会发给你自己配的那个 API 地址。

2. **单行道：层次规则就是交通法规** — code↔English translation block with Snippet B. Explain: 每条规则都是一个正则（正则表达式 = 一种"文字匹配模式"，用来描述"哪些文件夹"）。读法：`from` 是"谁"，`to` 是"不许碰谁"。
   - Add a `pattern-cards` × 3 (the three rules that bite most often):
     - "shared/ 是叶子" — desc: "shared/ 里的东西谁都能用，但它不能反过来依赖 platform/panel/background/content/options。"
     - "panel/ 不能 import background/ 或 content/" — desc: "侧边栏要跟后台说话，只能发消息，不能直接 import 它的代码——它们是两个独立打包的产物。"
     - "panel/state.ts 在所有 panel 层之下" — desc: "状态内核在最底下，lib/stores/hooks/components 都在它上面。"
   - Add `callout callout-info`: **「为什么 AI 特别需要这道护栏」** —— AI 很爱"就近放代码"。它会在 components 里顺手 `import` 一个 lib 的函数，几次之后就会出现 A→B→A 的循环，运行时才炸。有了这道护栏，AI 的错误在 3 秒内就被机器抓住，你可以直接说"依赖检查报错了，按规则改"。

3. **施工围挡：被测试钉死的行为** — Explain the test setup. Use `step-cards` or `icon-rows`:
   - vitest（测试框架）+ jsdom（假浏览器环境）— "让单元测试跑在没有浏览器的机器上"
   - tests/helpers/chrome-mock.js — "一个可编程的假浏览器 API，测试里直接 stub 掉 chrome.*"
   - tests/platform/ — "platform 层单独测，因为它是唯一碰 chrome.* 的地方"
   - 覆盖率阈值（lines 55 / functions 50 / branches 45 / statements 52）— "低于这条线，测试任务直接失败"
   - tests/fixtures/web-search/deep-search.sse — "一段真实录下来的 API 响应，用来回放测试"
   - `callout callout-info`: **「录一段真的，比写十段假的有用」** —— 那个 SSE 样本是 2026-11-23 从线上 API 抓的。它抓到了三件文档里没写的事：完成事件会乱序到达、三个来源可以共用一个引用区间、每个引用都在句号之前结束。你没法靠猜发现这些。

4. **怎么造出能装的扩展：两段式构建** — Explain why two build tools. Use a `flow-steps` (horizontal) or `step-cards`:
   1. Vite 打包两个网页（侧边栏 + 设置页）→ dist/
   2. Rollup 打包两个脚本（内容脚本 + 后台 worker）→ dist/content.js, dist/background.js
   3. public/ 原样拷进 dist/（manifest、图标）
   - code↔English translation block with Snippet E + F (IIFE + inlineDynamicImports).
   - Explain: 「**为什么这两个必须打成 IIFE？**」—— Chrome 不允许内容脚本和后台 worker 用 ES 模块（import/export）。IIFE = "立即执行函数"，把整个文件包成一个自给自足的函数，挂在全局对象上。
   - Explain `inlineDynamicImports`: "动态 import 在 IIFE 里没法拆包，只能全部塞进一个文件。"
   - Add `callout callout-warning`: **「装错了目录」** —— 要装的是 `dist/`（构建产物），不是项目根目录。装错了就是"页面空白，什么都没有"。

5. **施工须知：以后你这样指挥 AI** — THE PAYOFF SCREEN. Use `pattern-cards` × 6 or a numbered list of "指令模板". Each card: 一句话指令模板 + 它为什么有效。
   - "改 X 功能时，逻辑放在 `panel/lib/`，UI 放在 `panel/components/`，碰 `chrome.*` 的代码放在 `platform/`。"
   - "所有 LLM 提示词写进 `src/shared/prompts.ts`，不要在组件里写中文字符串（有一个测试会拦你）。"
   - "所有模型调用走 `background/chat-runner.ts` 的 `streamToPort` / `completeChat`，不要自己 fetch。"
   - "改动状态时调 `useTabsStore.getState().bump()`，不要直接改 `TabState` 对象然后指望界面刷新。"
   - "新的配置项加到 `platform/settings.ts` 的 `Settings` + `SETTING_DEFAULTS`，密钥加进 `SECRET_KEYS`。"
   - "改完跑 `npx tsc --noEmit && npm run lint && npm run test`。"
   - Add a `callout callout-accent` aha: **「一句话总结这个项目的工程观」** —— 「所有跨边界的约定，都写进类型、测试或配置里，让机器来守，不靠人记。」这是你能从这套代码里学到的、最值钱的一条。

6. **终极测验：如果你是这个项目的新同事** — 3 questions:
   - Q1: 你要让 AI 加一个功能：把当前对话导出为纯文本文件。AI 把 `fetch` 写在了 `panel/components/chat/AnswerActions.tsx` 里，而且它想从 `src/background/usage.ts` 导一个函数来算 token 数。你怎么回？ → correct: 两处都违反规则 —— `background/` 不能被 `panel/` import（要用消息问 worker）；而且从 `panel/` 直接 `fetch` 绕过了 `platform/`。应改成：`platform/` 加一个下载 helper；token 数从已经存在 `TabState` 里的 finish.usage 读，不用去问 worker。
   - Q2: AI 报告 "npm run lint:deps 报 panel-does-not-import-other-contexts"。最可能的原因和正确修法？ → correct: `panel/` 里 import 了 `background/` 或 `content/` 的东西。改成通过 `chrome.runtime` 消息通信。
   - Q3: 哪一个改动最可能破坏现有行为且最难被发现？ → options: 改主题颜色 / 把 TTS 的分段规则从贪心前缀换成按句号切 / 把提示词改得更口语 / 把存储区从 sync 换成 local。正确：第二个 —— 因为流式朗读和批量下载共用同一个分段规则，缓存键是按分段算的；改一处，两条路的缓存全废，而且"听着还行"，测试不一定抓得到。

## Interaction checklist
- [ ] `arch-diagram` (3 zones) — REQUIRED
- [ ] code↔English translation block (Snippet B) — REQUIRED
- [ ] 2 more translation blocks (E+F, and D)
- [ ] `pattern-cards` × 6 (the steering checklist) — REQUIRED
- [ ] `pattern-cards` × 3 (layer rules)
- [ ] `step-cards` or `flow-steps` (build pipeline)
- [ ] `icon-rows` or `step-cards` (test setup)
- [ ] 3 callouts
- [ ] quiz × 3
- [ ] Tooltips: 正则表达式 (regex), IIFE, 覆盖率 (coverage), CI, Vitest, 模块 (module), 导入 (import), 依赖

## Reference sections
- content-philosophy.md, gotchas.md
- interactive-elements.md: 1, 2, 6, 10, 11, 12 (flow diagrams), 14, 16, 17 (numbered step cards)
- design-system.md: Module Structure, Code Block Globals

## Voice
- Chinese (简体). Metaphor = **地图与交通规则 / 施工围挡 / 施工须知**. Do not reuse elsewhere.
- This is the closing module — end with something that gives the learner momentum, not a summary of what they just read.

## Adjacent modules
- Prev: 06 — debugging.
- Next: none (this is the exit). Leave the learner with the "施工须知" list as the thing to keep.
