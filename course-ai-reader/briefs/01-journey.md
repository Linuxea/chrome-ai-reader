# Module 01 — 小🍐子是什么 + 一次提问的旅程

## Teaching arc

- **Metaphor**: 一次快递的旅程（你的问题是一个包裹，从输入框出发，路上要过安检、分拣、派送，最后把回信送回来）。**不要在别的模块再用快递/物流比喻。**
- **Opening hook**: "你已经用过了。你在某篇文章上划了一段，问'这段在说什么'，然后 AI 回答了。这个模块讲：那个包裹走了哪几站。"
- **Key insight**: 这个扩展没有"后端服务器"。你点发送之后，问题被拆成"系统提示词 + 文章正文 + 历史对话"三块，送到模型；答案以流（stream）一段段回来。理解这条流水线，就理解了 80% 的 bug 来源。
- **Practical payoff**: 学会这条流水线后，AI 卡住不动/回答跑偏/引用错了，你就知道该去问 AI 改哪一层。

## Pre-extracted code snippets (VERBATIM — do not edit, do not trim)

### Snippet A — the send guard chain (`src/panel/lib/send.ts:51-83`)

```ts
export async function submit(intent: SubmitIntent = {}): Promise<void> {
  /* While a generation is running the send button shows the stop icon; its
     click aborts. Keyboard sends (Enter) must never abort — typing ahead is
     normal, so just ignore. */
  if (core.getIsGenerating()) return;

  const composer = useComposerStore.getState();
  const draft = intent.draft ?? composer.getDraftTrimmed();
  const isFreeText = intent.prompt === undefined;
  // A free-text send needs text or images — images alone are a valid message.
  if (isFreeText && !draft && !composer.hasAttachments()) return;

  if (composer.attachmentsTooLarge()) {
    useUIStore.getState().pushToast(t('error.visionPayloadTooLarge'), 'error');
    return; // nothing consumed: text and images stay for the user to trim
  }
```

Use lines 51-66 only (16 lines) — that is the whole guard chain and a great "6 道安检" story.

### Snippet B — the system-message assembly (`src/panel/lib/send.ts:160-191`)

```ts
    const messages: ChatMessage[] = [];
    const pageContent = fullscreen ? '' : (tabState.pageContent || '');
    const { citations, webSearch } = await readSettings(['citations', 'webSearch']);
    const lang = getCurrentLang();
    const customSystemPrompt = core.getCustomSystemPrompt();
    if (fullscreen) {
      // Plain-chat persona: the same formatting discipline, minus the
      // article grounding and the citation rule (nothing is labelled [#N]).
      // The custom prompt is the user's standing instruction — it applies
      // wherever they ask from.
      const customBlock = customSystemPrompt ? getPrompt('default.custom', lang, { custom: customSystemPrompt }) : '';
      messages.push({ role: 'system', content: getPrompt('chat.system', lang, { custom: customBlock }) });
    } else if (pageContent) {
      // The rules message is sent whenever there is an article to ground it.
      const customBlock = [
        // The citation rule references [#N] labels — it only makes sense
        // when the labelled article message follows.
        citations ? getPrompt('citations.rule', lang) : '',
        customSystemPrompt ? getPrompt('default.custom', lang, { custom: customSystemPrompt }) : '',
      ].filter(Boolean).join('\n');
      messages.push({ role: 'system', content: getPrompt('default', lang, { custom: customBlock }) });
    }
    if (pageContent) {
      // Budgeted page context: all paragraphs when they fit, otherwise the
      // opening + the paragraphs relevant to this question.
      const paragraphs = tabState.pageParagraphs?.length ? tabState.pageParagraphs : splitParagraphs(pageContent);
      const page = buildPageContext(paragraphs, [quoteForContext, text].filter(Boolean).join('\n'));
      const context = page.partial ? `${getPrompt('default.partial', lang)}\n\n${page.text}` : page.text;
      // The article is a SEPARATE system message: keeps the custom prompt in
      // a short instruction message the model still attends to.
      messages.push({ role: 'system', content: getPrompt('default.article', lang, { title: tabState.pageTitle, content: context ?? '' }) });
    }
```

Use lines 160-181 (the two-branch system message part) for the translation block. Trim the second half to the `if (pageContent) {` opening 4 lines only if needed — but prefer showing 160-181 whole.

### Snippet C — the hand-off to the port (`src/panel/lib/send.ts:219`)

```ts
    await callAI(messages, startTabId, { webSearch: webSearch === true });
```

### Snippet D — the user bubble appears BEFORE extraction (`src/panel/lib/send.ts:130-133`)

```ts
  // Appended BEFORE extraction: the bubble renders instantly from history,
  // and a failure keeps it visible via the stream entry's failedUserMessage.
  historyOps.appendMessage(tabState, userMessage, startTabId);
  useTabsStore.getState().bump();
  if (quoteForContext) useTabsStore.getState().setSelectedText('');
```

### Snippet E — `buildPageContext` budget (use from module 5 instead if you need budget; here just cite the concept) — `src/shared/context-builder.ts:95-100`

```ts
export function buildPageContext(paragraphs: string[], question: string, budget = PAGE_BUDGET_CHARS): PageContext {
  const cost = paragraphs.map((p, i) => label(i, p).length + 2);
  const total = cost.reduce((s, c) => s + c, 0);
  if (total <= budget) {
    return { text: paragraphs.map((p, i) => label(i, p)).join('\n\n'), partial: false, included: paragraphs.map((_, i) => i) };
  }
```

### Snippet F — the API base has no `/v1` (`src/background/providers/openai.ts:87-95`)

```ts
async function request(config: ProviderConfig, body: Record<string, unknown>, signal: AbortSignal): Promise<Response> {
  const res = await fetch(`${config.apiBase}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
    body: JSON.stringify(body),
    signal,
  });
  return res;
}
```

## Screens (5)

1. **这不是一个网页应用，是一个"浏览器插件"** — what the app does; the three questions it answers (读不懂的页面 / 读得懂但想追问 / 读完了想留下点什么). Use `pattern-cards` (3 cards) or `icon-rows`. Include a one-line "本课写给谁" note: 想让 AI 帮你改这个项目 / 想看懂它的 bug / 想给它加功能.
   - Visual: `icon-rows` for 3 features, or `pattern-cards`.

2. **追踪一次提问：包裹的 6 站** — HERO VISUAL. A `flow-animation` with 6 steps:
   - actors: `flow-actor-1` 侧边栏(你打字的地方), `flow-actor-2` 内容脚本(读网页正文), `flow-actor-3` 后台 worker(调度), `flow-actor-4` 模型 API(外部)
   - steps JSON (note: `data-steps` uses SINGLE quotes around the JSON — avoid apostrophes inside labels, or use `&apos;`):
     1. `{"highlight":"flow-actor-1","label":"你在侧边栏输入问题，按下回车"}`
     2. `{"highlight":"flow-actor-2","label":"内容脚本读出网页正文，切成带编号的段落","packet":true,"from":"actor-1","to":"actor-2"}`
     3. `{"highlight":"flow-actor-1","label":"侧边栏把 问题 + 规则 + 文章 + 历史 拼成一串消息"}`
     4. `{"highlight":"flow-actor-3","label":"后台 worker 收到这串消息，转发给模型服务","packet":true,"from":"actor-1","to":"actor-3"}`
     5. `{"highlight":"flow-actor-4","label":"模型服务开始一段一段地吐字","packet":true,"from":"actor-3","to":"actor-4"}`
     6. `{"highlight":"flow-actor-1","label":"答案一段段回到侧边栏，字就出现了","packet":true,"from":"actor-4","to":"actor-1"}`
   - IMPORTANT: the `flow-animation` actor element ids must be `flow-actor-1`..`flow-actor-4` and the `from`/`to` values are `actor-1`..`actor-4` (the engine prefixes `flow-`).

3. **第一道关：发出去之前要过 6 道检查** — code↔English translation block with Snippet A. Right side, 6 plain-English lines mapping to the guard chain. Mention: "每一道检查失败，用户都看不到东西被吃掉 —— 要么原样留在输入框，要么弹一个 toast。"
   - Add a `callout callout-accent` aha: 「**单一发送入口**」— 这个项目里所有发送行为（回车、发送按钮、快捷动作、快捷指令）都走同一个 `submit()`。想加一个新的发送入口，永远不要新写一条路。

4. **发给模型的其实不是一句话，是三段话** — side-by-side: 代码里 `messages` 数组长这样。Show a small diagram (use `flow-steps` or a `pattern-cards` of 3: 规则消息 / 文章消息 / 历史对话) + the translation block with Snippet B. Explain `role: 'system'` (系统消息 = 给模型的"员工守则"，不是用户说的话).
   - Include the `data-explanation` that `system` 消息是"你在给 DeepSeek 写工作说明书"。
   - Visual: `pattern-cards` 3 cards: ① 守则消息（怎么回答、要不要引用编号）② 文章消息（带 `[#N]` 编号的正文）③ 历史对话（之前的几轮）。

5. **文章的正文不是原封不动贴上去的** — explain `[#N]` 段落编号 + 预算裁剪. Use Snippet E as a small standalone code block (NOT a translation block, or a short one). Explain 字符预算 = 上下文窗口里的"字数上限". Note: 编号是引用的锚点 — 答案里的 `[#3]` 就是"我依据第 3 段".
   - Add a `callout callout-info` about 引用溯源: 编号不是装饰，是可以点击的坐标.

6. **小测验：你该改哪儿？** — quiz with 3 questions (application, not recall):
   - Q1: 用户报告"点了发送没反应，也没报错"。按你学到的流水线，第一个该怀疑谁？ (options: 侧边栏的 submit 守门链 / 模型服务挂了 / IndexedDB 满了 / 主题切错了) → correct: submit 守门链 (specifically `core.getIsGenerating()` returning true)
   - Q2: 你想让"总结"按钮发送时不要带文章正文（只让模型用自己的知识回答）。该改哪一处？ → correct: send.ts 里 `sendToAI` 拼 messages 的那一段（`pageContent` 分支），不是 UI 按钮
   - Q3: 模型服务返回的答案是"文章内容 + 我的补充"，你想让它严格只依据文章。 → correct: 改守则消息（`prompts.ts` 里的 `default` 提示词），不要改文章提取
   - Explainations must teach something new, be encouraging, no scores.

## Interaction checklist
- [ ] `flow-animation` (6 steps, 4 actors) — REQUIRED
- [ ] code↔English translation block (Snippet A) — REQUIRED
- [ ] code↔English translation block (Snippet B) — SECOND translation block
- [ ] `pattern-cards` × 3 (the three message types)
- [ ] `callout callout-accent` (single send entry) + `callout callout-info` (citations are coordinates)
- [ ] quiz with 3 scenario questions
- [ ] Glossary tooltips on: 扩展 (extension), 内容脚本 (content script), 后台 worker (service worker), 流式 (streaming), API, 上下文窗口 (context window), 系统消息 (system message)

## Reference sections to read
- `references/content-philosophy.md` (all)
- `references/gotchas.md` (all)
- `references/interactive-elements.md`: sections 1 (Code↔English), 2 (MC quiz), 4 (Group Chat — read for style only), 5 (Message Flow), 10 (Callout boxes), 11 (Pattern cards), 12 (Flow diagrams), 14 (Glossary tooltips), 16 (Icon-label rows)
- `references/design-system.md`: Module Structure, Code Block Globals, Syntax Highlighting

## Voice / language
- **Chinese (简体)**, technical terms stay English in parentheses on first use.
- Conversational, like a smart friend explaining. Never "As you probably know".
- Max 2-3 sentences per text block. Every screen ≥50% visual.
- Do not use the word "restaurant"/"餐厅" for anything. Metaphor for this module is **快递/包裹的旅程** (a parcel's journey) — do not reuse in later modules.

## Adjacent modules
- Prev: none (this is the entry).
- Next: 02 — the four actors get names and boundaries.
