#!/usr/bin/env python3
"""Screenshots of the podcast card and mini-player in every state and theme.

NOT part of `npm test` — a looking glass, the same family as e2e-speech.py:
the built dist/ loaded as an unpacked extension in a headless Chromium
(throw-away profile), the side-panel page opened as a TAB, its podcast store
seeded directly and photographed. No model call, no speech API, nothing
leaves the machine.

How the store is reached: podcast_browser.py (shared with the recorder and
the E2E) intercepts the panel's JS chunk in memory and appends one line that
puts the podcast store on `window`. The repo's dist/ is only READ.

  python scripts/shots-podcast.py [RUN_NAME]                 # → $PODCAST_SHOTS_OUT/<RUN_NAME>
  python scripts/shots-podcast.py after --only 04,05         # a subset, by name prefix
  python scripts/shots-podcast.py after --sheet              # plus contact sheets
  python scripts/shots-podcast.py after --only 04,05 --zoom  # plus <name>-card.png: the card alone at 2×

Environment:
  PODCAST_SHOTS_OUT   output root (default /tmp/opencode/podcast-shots)
  PODCAST_SIZE        default viewport, WxH (default 400x860)
  (PODCAST_DIST / PODCAST_CHROME / PODCAST_LIB_PATH — see podcast_browser.py)
"""
import json
import os
import sys
import time

from playwright.sync_api import sync_playwright

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from podcast_browser import PANEL_URL, expose_podcast_store, extension_id, launch_extension  # noqa: E402

OUT_ROOT = os.environ.get('PODCAST_SHOTS_OUT') or '/tmp/opencode/podcast-shots'
RUN = next((a for a in sys.argv[1:] if not a.startswith('--')), 'shots')
OUT = os.path.join(OUT_ROOT, RUN)
PROFILE = os.path.join(OUT_ROOT, 'profile')
ONLY = None
SHEET = '--sheet' in sys.argv
ZOOM = '--zoom' in sys.argv   # plus <name>-card.png: the card alone at 2×
if '--only' in sys.argv:
    ONLY = set(sys.argv[sys.argv.index('--only') + 1].split(','))

SIZE = tuple(int(x) for x in (os.environ.get('PODCAST_SIZE') or '400x860').split('x'))

# --- the programme the shots are seeded with -----------------------------------

ROUNDS = [
    ('A', '欢迎收听今天的节目。我们先从一个有点扎心的现象聊起：你有没有发现，自己已经很久没有完整地读完一篇长文章了？'),
    ('B', '太有了。我昨天打开一篇八千字的深度报道，读到第三段就开始摸手机，回过神来已经刷了十分钟短视频。这不是个例，是一种普遍的状态。'),
    ('A', '文章里给了一个挺反直觉的判断：问题不在我们意志力变差了，而在于注意力从来就不是一种可以「节省」的资源，它更像一块肌肉，用进废退。'),
    ('B', '对，作者引用了一个神经科学的概念叫「定向疲劳」。你每做一次「要不要现在看手机」的决定，前额叶就消耗一点，一天下来几百次微决策，到晚上自然就只剩下了被动接收。'),
    ('A', '所以那些「把手机放到另一个房间」的建议，其实不是在隔绝诱惑，而是在减少决策次数？'),
    ('B', '正是这个意思。环境设计之所以有效，是因为它把「抵抗」变成了「无需抵抗」。你会发现真正高效的人很少靠自律，他们靠的是让分心这件事变麻烦。'),
    ('A', '文章中间那一节讲深度阅读的，我印象很深。它说阅读长文本的能力其实是一种「耐力」，跟跑步一样，三个月不练就会退化，而且是悄无声息地退化。'),
    ('B', '而且这种退化有一个隐蔽的标志：你开始只能读「结论」，读不了「过程」。刷到一篇分析，只想看最后的三条要点，但真正的理解恰恰藏在推导过程里。'),
    ('A', '这让我想到现在很多 AI 总结工具，其实也在加速这件事。我们把「过程」外包出去了，换来的是效率，失去的是耐力。'),
    ('B', '但我觉得这里要公平一点：工具本身是中性的，关键看你把省下来的注意力花在哪。如果用来读更难的东西，那是升级；如果只是用来多刷两条视频，那就是降级。'),
    ('A', '文章最后给了一个很朴素的方法，叫「一次只开一个标签页」。听着简单，但它同时解决了环境、决策和耐力三个层面的问题。'),
    ('B', '我还会加一条：每天留出二十分钟「无目的阅读」，不为了总结，不为了输出，就只是读。把它当成注意力的有氧运动，效果比任何效率工具都好。'),
    ('A', '好，那今天就聊到这里。如果你也已经很久没有读完一篇长文章了——恭喜你，你刚刚做到了。'),
]
ROUND_SEC = 33
TIMINGS = [{'startTime': i * ROUND_SEC, 'endTime': (i + 1) * ROUND_SEC} for i in range(len(ROUNDS))]
TOTAL = len(ROUNDS) * ROUND_SEC  # 7:09

ANSWER = """文章的核心观点是：**注意力不是意志力问题，而是环境与耐力的问题**。[#1]

作者把注意力比作肌肉——用进废退，而且退化是悄无声息的。支撑这个判断的有三个观察：

1. **定向疲劳**：每一次「要不要看手机」的微决策都在消耗前额叶资源。[#2]
2. **阅读耐力的退化**：标志是只能读「结论」，读不了「过程」。
3. **环境设计胜过自律**：真正高效的人靠的是让分心变麻烦，而不是硬抗。[#3]

> 一次只开一个标签页，同时解决了环境、决策和耐力三个层面的问题。"""
HISTORY = [
    {'id': 'u1', 'role': 'user', 'content': '这篇文章讲了什么？',
     'meta': {'rawText': '这篇文章讲了什么？', 'displayText': '这篇文章讲了什么？'}},
    {'id': 'a1', 'role': 'assistant', 'content': ANSWER},
]
SELECTION = '你每做一次「要不要现在看手机」的决定，前额叶就消耗一点，一天下来几百次微决策，到晚上自然就只剩下了被动接收。'

BASE = {
    'originTabTitle': '深度：注意力是如何被切碎的',
    'title': '注意力是被切碎的，不是被偷走的',
    'description': '从定向疲劳到阅读耐力：为什么我们越来越难读完一篇长文章',
    'emoji': '🎧',
    'script': None,  # filled per state
    'status': 'playing',
    'sourcePreview': '',
}


def script():
    return [
        {'speaker': 'zh_male_dayixiansheng_v2_saturn_bigtts' if s == 'A' else 'zh_female_mizaitongxue_v2_saturn_bigtts',
         'speakerLabel': s, 'text': text}
        for s, text in ROUNDS
    ]


# name: (nowPlaying overrides, playback, timings, hasAudio, onAnotherTab)
STATES = {
    '01-script': ({'title': '', 'script': [], 'status': 'generating_script'}, {}, [], False, False),
    '02-audio-pending': ({'title': '', 'status': 'generating_audio'}, {}, [], False, False),
    # Audio already playing while the API is still synthesizing: three of
    # thirteen rounds in (99 s buffered), 70 s played, no duration yet.
    '03-synthesizing': (
        {'title': ''}, {'playing': True, 'currentTime': 70, 'bufferedEnd': 99}, TIMINGS[:3], True, False),
    '04-playing': ({}, {'playing': True, 'currentTime': 50, 'duration': TOTAL, 'bufferedEnd': TOTAL}, TIMINGS, True, False),
    '05-playing-expanded': (
        {}, {'playing': True, 'currentTime': 9 * ROUND_SEC + 12, 'duration': TOTAL, 'bufferedEnd': TOTAL}, TIMINGS, True, False),
    '06-paused-selection': (
        {'emoji': '', 'sourcePreview': SELECTION},
        {'playing': False, 'currentTime': 0, 'duration': TOTAL, 'bufferedEnd': TOTAL}, TIMINGS, True, False),
    '07-done': ({}, {'playing': False, 'currentTime': TOTAL, 'duration': TOTAL, 'bufferedEnd': TOTAL}, TIMINGS, True, False),
    '08-error': ({'title': '', 'script': [], 'status': 'error', 'statusText': '播客鉴权失败，请检查设置里的 API Key 和 Resource ID'}, {}, [], False, False),
    '09-error-with-audio': (
        {'status': 'error', 'statusText': '45000001: 合成中断 (reqid 20261204091530A1B2C3)'},
        {'playing': False, 'currentTime': 4 * ROUND_SEC, 'duration': 5 * ROUND_SEC, 'bufferedEnd': 5 * ROUND_SEC},
        TIMINGS[:5], True, False),
    '10-mini-playing': ({}, {'playing': True, 'currentTime': 50, 'duration': TOTAL, 'bufferedEnd': TOTAL}, TIMINGS, True, True),
    '11-mini-pending': ({'title': '', 'status': 'generating_audio'}, {}, [], False, True),
    '12-mini-done': ({}, {'playing': False, 'currentTime': TOTAL, 'duration': TOTAL, 'bufferedEnd': TOTAL}, TIMINGS, True, True),
}
THEMES = [('sujian', False), ('sujian', True), ('ocean', False), ('ocean', True), ('forest', False), ('forest', True)]

# --- inside the panel page ------------------------------------------------------

SEED = """async ({ history, themeName, dark, lang }) => {
  await chrome.storage.sync.set({ language: lang, suggestQuestions: false, ttsAutoPlay: false, citations: true, themeName, darkMode: dark });
  localStorage.setItem('themeCache', JSON.stringify({ themeName, dark }));
  const tab = await chrome.tabs.getCurrent();
  await chrome.storage.session.set({ ['tabState_' + tab.id]: {
    pageContent: '占位文章', pageTitle: '深度：注意力是如何被切碎的', pageExcerpt: '占位',
    pageUrl: 'https://example.com/attention', pageParagraphs: ['占位文章。', '第二段占位。', '第三段占位。'],
    conversationHistory: history, currentChatId: null, chatTitle: '注意力是如何被切碎的', selectedText: '',
    isGenerating: false, isPodcastGenerating: false, imageIndex: 0 } });
  return tab.id;
}"""

SET_POD = """async ({ np, playback, timings, hasAudio, otherTab }) => {
  const s = globalThis.__podStore.getState();
  const tab = await chrome.tabs.getCurrent();
  s.resetPlayback();
  s.setNowPlaying({ ...np, originTabId: otherTab ? tab.id + 5000 : tab.id });
  s.setRoundTimings(timings || []);
  s.setHasAudio(!!hasAudio);
  s.setPlayback(playback || {});
  await new Promise(r => setTimeout(r, 700));
  const el = document.querySelector('.podcast-card') || document.querySelector('.podcast-ui.rounded-full');
  const r = el && el.getBoundingClientRect();
  return { present: !!el, box: r && [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)],
           theme: document.documentElement.getAttribute('data-theme-name') + '/' + document.documentElement.getAttribute('data-theme') };
}"""

CARD_OR_MINI = '.podcast-card, .podcast-ui.rounded-full'


def shoot(page, ext_id, name, state, theme=('sujian', False), size=SIZE, expand=False, lang='zh'):
    ov, playback, timings, has_audio, other = state
    page.set_viewport_size({'width': size[0], 'height': size[1]})
    page.evaluate(SEED, {'history': HISTORY, 'themeName': theme[0], 'dark': theme[1], 'lang': lang})
    page.reload()
    page.wait_for_load_state('networkidle')
    page.wait_for_selector('.answer-actions button', timeout=15000)
    np = dict(BASE)
    np.update(ov)
    np['script'] = script() if np['script'] is None else np['script']
    info = page.evaluate(SET_POD, {'np': np, 'playback': playback, 'timings': timings, 'hasAudio': has_audio, 'otherTab': other})
    if expand:
        page.click('.podcast-transcript-toggle')
        time.sleep(0.5)
    page.screenshot(path=os.path.join(OUT, name + '.png'))
    if ZOOM:
        # The card alone, at 2× — for reading the small details.
        cdp = page.context.new_cdp_session(page)
        vp = page.viewport_size
        cdp.send('Emulation.setDeviceMetricsOverride', {'width': vp['width'], 'height': vp['height'], 'deviceScaleFactor': 2, 'mobile': False})
        page.locator(CARD_OR_MINI).first.screenshot(path=os.path.join(OUT, name + '-card.png'))
        cdp.send('Emulation.clearDeviceMetricsOverride')
    print(f'{name:28s} {json.dumps(info, ensure_ascii=False)}', flush=True)


def contact_sheet(ctx, names, path, columns=5, scale=0.5):
    """One image with the named shots side by side (rendered by the browser)."""
    tile_w = int(SIZE[0] * scale)
    tiles = ''.join(
        f'<figure style="margin:0"><img src="file://{os.path.join(OUT, n + ".png")}" style="width:{tile_w}px;display:block">'
        f'<figcaption style="font:11px sans-serif;color:#fff">{n}</figcaption></figure>' for n in names)
    html = os.path.join(OUT, '_sheet.html')
    with open(html, 'w', encoding='utf-8') as f:
        f.write(f'<!doctype html><body style="margin:8px;background:#666;display:flex;flex-wrap:wrap;gap:10px 8px;'
                f'width:{columns * (tile_w + 8) + 8}px">{tiles}</body>')
    page = ctx.new_page()
    page.set_viewport_size({'width': columns * (tile_w + 8) + 16, 'height': 600})
    page.goto('file://' + html)
    page.wait_for_load_state('load')
    page.screenshot(path=path, full_page=True)
    page.close()


def main():
    os.makedirs(OUT, exist_ok=True)
    errors = []
    with sync_playwright() as p:
        ctx = launch_extension(p, PROFILE)
        try:
            ext_id = extension_id(ctx)
            page = ctx.new_page()
            patched = expose_podcast_store(page, ext_id)
            page.on('console', lambda m: errors.append(f'[console.{m.type}] {m.text}') if m.type == 'error' else None)
            page.on('pageerror', lambda e: errors.append(f'[pageerror] {e}'))
            page.goto(PANEL_URL.format(ext_id=ext_id))
            page.wait_for_load_state('networkidle')
            if page.evaluate('typeof globalThis.__podStore') != 'function':
                sys.exit('the podcast store was not exposed — stop (see STORE_BINDING in podcast_browser.py)')

            def wanted(name):
                return not ONLY or any(name.startswith(o) for o in ONLY)

            for name, state in STATES.items():
                if wanted(name):
                    shoot(page, ext_id, name, state, expand='expanded' in name)
            for tn, dark in THEMES:
                name = f'theme-{tn}-{"dark" if dark else "light"}'
                if wanted(name):
                    shoot(page, ext_id, name, STATES['05-playing-expanded'], theme=(tn, dark), expand=True)
            for name, st, expand in (('narrow-340x700', '04-playing', False), ('narrow-340x700-expanded', '05-playing-expanded', True)):
                if wanted(name):
                    shoot(page, ext_id, name, STATES[st], size=(340, 700), expand=expand)
            if wanted('en'):
                shoot(page, ext_id, 'en-playing-expanded', STATES['05-playing-expanded'], lang='en', expand=True)

            if SHEET and not ONLY:
                contact_sheet(ctx, list(STATES), os.path.join(OUT, 'sheet-states.png'))
                contact_sheet(ctx, [f'theme-{tn}-{"dark" if dark else "light"}' for tn, dark in THEMES],
                              os.path.join(OUT, 'sheet-themes.png'), columns=6)
            ctx.close()
        finally:
            pass
    print(f'→ {OUT}   (chunk patched {len(patched)}×, page errors: {len(errors)})')
    for e in errors[:15]:
        print('  ', e[:300])


if __name__ == '__main__':
    main()
