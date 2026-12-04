#!/usr/bin/env python3
"""Podcast end-to-end: the real card, the real controller, a real MediaSource
— against the recorded fixture.

NOT part of `npm test`. The built dist/ is loaded as an unpacked extension in
a headless Chromium (throw-away profile) and the side-panel page is opened as
a TAB. Before the page's own scripts run, `chrome.runtime.connect` is wrapped
in it: the three ports the podcast controller opens answer from
tests/fixtures/podcast instead of the network —

  podcast-llm    the recorded script answer (thinking + JSON chunks + done)
  podcast-audio  the recorded mp3 event stream, in two bursts so the test can
                 look at the card WHILE the stream is still open
  ai-chat        the recorded title / emoji answer (only that request; any
                 other ai-chat port goes to the real worker)

— and then the real 播客 chip is clicked. Everything after that is the
product: startPodcast → script parse → audio port → OrderedChunkQueue →
SourceBuffer → playback, and the card on top of it. No key, no network.

What it checks (each a line in results.json):
  the card's phases and their status lines, the cover emoji from the metadata
  answer, the progress bar and the seek buttons WHILE the stream is open (the
  element has no duration then — the bar used to sit at 0), clicking a
  transcript line, the rate (label + measured speed), the stream ending → a
  finite duration, the download byte count, playing out to "done" and the
  replay, the mini-player on another tab and its way back, and the close.

  python scripts/e2e-podcast.py

Results + screenshots: /tmp/opencode/podcast-e2e (PODCAST_E2E_OUT).
Environment: PODCAST_E2E_OUT, and PODCAST_DIST / PODCAST_CHROME / PODCAST_LIB_PATH (podcast_browser.py).
"""
import base64
import json
import os
import sys
import time

from playwright.sync_api import sync_playwright

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from podcast_browser import PANEL_URL, ROOT, expose_podcast_store, extension_id, launch_extension  # noqa: E402

OUT = os.environ.get('PODCAST_E2E_OUT') or '/tmp/opencode/podcast-e2e'
PROFILE = os.path.join(OUT, 'profile')
FIX = os.path.join(ROOT, 'tests', 'fixtures', 'podcast')

RESULTS = []


def check(name, ok, detail=''):
    ok = bool(ok)
    RESULTS.append({'name': name, 'ok': ok, 'detail': str(detail)})
    print(('PASS  ' if ok else 'FAIL  ') + name + (f'  — {detail}' if detail else ''), flush=True)


def load_fixture():
    script = json.load(open(os.path.join(FIX, 'script.json'), encoding='utf-8'))
    meta = json.load(open(os.path.join(FIX, 'meta.json'), encoding='utf-8'))
    audio = json.load(open(os.path.join(FIX, 'audio.json'), encoding='utf-8'))
    mp3 = open(os.path.join(FIX, audio['mp3']), 'rb').read()
    assert len(mp3) == audio['bytes'], 'stream.mp3 does not match audio.json'

    # Tag every event with its round and a pause before it, the way a stream
    # arrives (a burst per network read — faster than real time).
    events, round_no = [], -1
    for ev in audio['events']:
        msg = {'type': 'audio_chunk', 'data': base64.b64encode(mp3[ev['offset']:ev['offset'] + ev['length']]).decode('ascii')} \
            if 'type' in ev else ev['msg']
        if msg['type'] == 'round_start':
            round_no += 1
        events.append({'round': max(round_no, 0) if msg['type'] != 'done' else round_no + 1,
                       'sleep': 18 if msg['type'] == 'audio_chunk' else 0, 'msg': msg})
    return {
        'passage': script['request']['text'],
        'script': [m['msg'] for m in script['messages']],
        'meta': [m['msg'] for m in meta['messages']],
        'audio': events,
        'bytes': audio['bytes'],
        'title': json.loads(''.join(m['msg'].get('content', '') for m in meta['messages'] if m['msg'].get('type') == 'chunk')),
    }


# --- inside the panel page --------------------------------------------------------

PAGE_HOOK = """(() => {
  if (window.__podE2E) return;
  const e2e = window.__podE2E = { requests: [], metaAnswered: false };
  const realConnect = chrome.runtime.connect.bind(chrome.runtime);
  const fakePort = (name, onMessage) => {
    const messageListeners = [], disconnectListeners = [];
    return {
      name,
      onMessage: { addListener: cb => messageListeners.push(cb), removeListener() {} },
      onDisconnect: { addListener: cb => disconnectListeners.push(cb), removeListener() {} },
      // A disconnect the page initiates does not fire the page's own
      // onDisconnect listeners — as with a real port.
      disconnect() {},
      postMessage: msg => { e2e.requests.push({ name, msg }); onMessage(msg, messageListeners); },
    };
  };
  // The ai-chat port is shared with ordinary chat: only the metadata request
  // (JSON mode) is answered from the fixture, anything else goes to the worker.
  const chatPort = info => {
    let real = null;
    const messageListeners = [], disconnectListeners = [];
    const wire = () => { messageListeners.forEach(cb => real.onMessage.addListener(cb)); disconnectListeners.forEach(cb => real.onDisconnect.addListener(cb)); };
    return {
      name: 'ai-chat',
      onMessage: { addListener: cb => { messageListeners.push(cb); if (real) real.onMessage.addListener(cb); }, removeListener() {} },
      onDisconnect: { addListener: cb => { disconnectListeners.push(cb); if (real) real.onDisconnect.addListener(cb); }, removeListener() {} },
      disconnect: () => { if (real) real.disconnect(); },
      postMessage: msg => {
        const isMeta = msg && msg.type === 'chat' && msg.response_format && !e2e.metaAnswered;
        if (isMeta) { e2e.metaAnswered = true; e2e.requests.push({ name: 'ai-chat (metadata)', msg: { type: 'chat' } }); setTimeout(() => e2e.onMeta(messageListeners), 40); return; }
        if (!real) { real = realConnect(info); wire(); }
        real.postMessage(msg);
      },
    };
  };
  chrome.runtime.connect = info => {
    const name = info && info.name;
    if (name === 'podcast-llm') return fakePort(name, (msg, ls) => { if (msg.type === 'generate') setTimeout(() => e2e.onScript(ls), 30); });
    if (name === 'podcast-audio') return fakePort(name, (msg, ls) => { if (msg.type === 'generate') e2e.onAudio(ls); });
    if (name === 'ai-chat') return chatPort(info);
    return realConnect(info);
  };
})();"""

INSTALL = """({ script, meta, audio }) => {
  const e2e = window.__podE2E;
  const to = (ls, m) => ls.forEach(cb => cb(m));
  // The model's answer streams: the thinking at once, the JSON over ~400 ms.
  e2e.onScript = ls => {
    script.filter(m => m.type === 'thinking').forEach(m => to(ls, m));
    script.filter(m => m.type !== 'thinking').forEach((m, i) => setTimeout(() => to(ls, m), 40 + i * 3));
  };
  e2e.onMeta = ls => meta.forEach((m, i) => setTimeout(() => to(ls, m), i * 6));
  const pump = async (ls, fromRound, toRound) => {
    for (const ev of audio) {
      if (ev.round > toRound) break;
      if (ev.round < fromRound) continue;
      if (ev.sleep) await new Promise(r => setTimeout(r, ev.sleep));
      to(ls, ev.msg);
    }
  };
  // Round 0 now — the card can be looked at while the stream is OPEN — the
  // rest (and `done`) when the test asks for it.
  e2e.audioFirst = ls => pump(ls, 0, 0);
  e2e.audioRest = () => pump(e2e.audioListeners, 1, 1e9);
  e2e.onAudio = ls => { e2e.audioListeners = ls; return e2e.audioFirst(ls); };
}"""

SEED = """async ({ history, pageContent }) => {
  await chrome.storage.sync.set({ language: 'zh', suggestQuestions: false, ttsAutoPlay: false, citations: true, themeName: 'sujian', darkMode: false });
  const tab = await chrome.tabs.getCurrent();
  await chrome.storage.session.set({ ['tabState_' + tab.id]: {
    pageContent, pageTitle: '天空为什么是蓝的', pageExcerpt: pageContent.slice(0, 60),
    pageUrl: 'https://example.com/sky', pageParagraphs: [pageContent],
    conversationHistory: history, currentChatId: null, chatTitle: '天空为什么是蓝的', selectedText: '',
    isGenerating: false, isPodcastGenerating: false, imageIndex: 0 } });
  return tab.id;
}"""

STATE = """() => {
  const s = globalThis.__podStore.getState();
  return { status: s.nowPlaying?.status, playing: s.playing, currentTime: +s.currentTime.toFixed(2), duration: +s.duration.toFixed(2),
           bufferedEnd: +s.bufferedEnd.toFixed(2), rounds: s.roundTimings.length, script: s.nowPlaying?.script.length,
           title: s.nowPlaying?.title, emoji: s.nowPlaying?.emoji, rate: s.rate, hasAudio: s.hasAudio };
}"""


def pct(page, selector):
    """An element's width as a percentage of its parent's (0 when absent)."""
    return page.evaluate(f"""() => {{
      const el = document.querySelector({json.dumps(selector)});
      if (!el || !el.parentElement) return 0;
      const pw = el.parentElement.getBoundingClientRect().width;
      return pw > 0 ? 100 * el.getBoundingClientRect().width / pw : 0;
    }}""")


def main():
    os.makedirs(OUT, exist_ok=True)
    fx = load_fixture()
    errors = []
    page = None
    with sync_playwright() as p:
        ctx = launch_extension(p, PROFILE)
        try:
            ext_id = extension_id(ctx)
            page = ctx.new_page()
            page.set_viewport_size({'width': 400, 'height': 860})
            page.add_init_script(PAGE_HOOK)
            patched = expose_podcast_store(page, ext_id)
            page.on('console', lambda m: errors.append(f'[console.{m.type}] {m.text}') if m.type == 'error' else None)
            page.on('pageerror', lambda e: errors.append(f'[pageerror] {e}'))
            page.goto(PANEL_URL.format(ext_id=ext_id))
            page.wait_for_load_state('networkidle')
            origin_tab = page.evaluate(SEED, {'pageContent': fx['passage'], 'history': [
                {'id': 'u1', 'role': 'user', 'content': '天空为什么是蓝色的？', 'meta': {'rawText': '天空为什么是蓝色的？', 'displayText': '天空为什么是蓝色的？'}},
                {'id': 'a1', 'role': 'assistant', 'content': '这是瑞利散射的结果。[#1]'},
            ]})
            page.reload()
            page.wait_for_load_state('networkidle')
            page.wait_for_selector('.action-chip', timeout=15000)
            page.evaluate(INSTALL, {'script': fx['script'], 'meta': fx['meta'], 'audio': fx['audio']})
            S = lambda: page.evaluate(STATE)  # noqa: E731
            text = lambda sel: page.evaluate(f"() => document.querySelector({json.dumps(sel)})?.textContent || ''")  # noqa: E731

            # ---- 1. the real chip, the real click flow --------------------------------
            t0 = time.time()
            page.locator('.action-chip', has_text='播客').click()
            page.wait_for_selector('.podcast-card', timeout=5000)
            check('clicking 播客 opens the card on the origin tab', True)
            page.wait_for_function("() => document.querySelector('.podcast-card .podcast-transcript-toggle')", timeout=15000)
            rounds_n = sum(1 for e in fx['audio'] if e['msg'].get('type') == 'round_start')
            check('the recorded script answer parsed into the recorded rounds', S()['script'] == rounds_n, {'rounds': S()['script'], 'expected': rounds_n})
            page.wait_for_function("title => globalThis.__podStore.getState().nowPlaying?.title === title", arg=fx['title']['title'], timeout=15000)
            check('the card names the episode from the recorded metadata answer (title + cover emoji)',
                  page.locator('.podcast-cover-emoji').inner_text() == fx['title']['emoji'],
                  {'title': S()['title'], 'emoji': page.locator('.podcast-cover-emoji').inner_text()})

            # ---- 2. while the stream is OPEN (round 0 only) ---------------------------
            page.wait_for_function("() => globalThis.__podStore.getState().hasAudio", timeout=15000)
            page.wait_for_function("() => globalThis.__podStore.getState().roundTimings.length === 1", timeout=15000)
            st = S()
            check('audio plays while the API is still synthesizing: status playing, one round of three in', st['status'] == 'playing' and st['playing'] and st['rounds'] == 1, st)
            check('an open MediaSource has no duration (the fact the bar is built on)', st['duration'] == 0, st['duration'])
            check('the status line counts the synthesized rounds', '正在合成音频 1/3 段' in text('.podcast-card [role="status"]'), text('.podcast-card [role="status"]'))
            page.wait_for_function("() => globalThis.__podStore.getState().currentTime > 2.5", timeout=15000)
            fill = pct(page, '.podcast-progress-fill')
            band = pct(page, '.podcast-progress-buffered')
            check('the progress bar moves while the stream is open (it used to sit at 0)', 0 < fill < band, {'played %': round(fill, 1), 'buffered %': round(band, 1)})
            st = S()
            elapsed = text('.podcast-card [role="slider"] + div span')
            check('the elapsed time follows the playhead (it used to be 0:00 / 0:00 all synthesis long)', elapsed == f"{int(st['currentTime']) // 60}:{int(st['currentTime']) % 60:02d}", {'label': elapsed, 'currentTime': st['currentTime']})
            check('the cover shows the equaliser badge while playing', page.locator('.podcast-card .podcast-cover-eq').count() == 1)
            page.screenshot(path=f'{OUT}/01-synthesizing.png')

            # seek by clicking a transcript line, and with the buttons
            page.wait_for_function("() => globalThis.__podStore.getState().currentTime > 3", timeout=10000)
            page.click('.podcast-transcript-toggle')
            page.wait_for_selector('.podcast-row')
            rows = page.locator('.podcast-row')
            check('transcript lines are clickable exactly up to the buffered audio', rows.nth(2).is_disabled() and not rows.nth(0).is_disabled())
            page.locator('.podcast-row').first.click()
            time.sleep(0.4)
            after_row = S()['currentTime']
            check('clicking a buffered transcript line plays it from its start', after_row < 2.0, after_row)
            page.click('.podcast-card button[title="前进 15 秒"]')
            time.sleep(0.3)
            st = S()
            check('+15 s is clamped to the buffered end of the open stream', st['bufferedEnd'] - 0.6 <= st['currentTime'] <= st['bufferedEnd'] + 0.4, {'t': st['currentTime'], 'buffered': st['bufferedEnd']})
            page.click('.podcast-card button[title="后退 15 秒"]')
            time.sleep(0.3)
            check('−15 s never goes below 0', S()['currentTime'] < 1.0, S()['currentTime'])
            page.locator('.podcast-row').first.click()
            time.sleep(0.3)

            # the rate: the label, the flag, and the MEASURED speed at 2×
            page.click('.podcast-rate-btn')
            check('the rate button steps to 1.25×', S()['rate'] == 1.25 and page.locator('.podcast-rate-btn').inner_text() == '1.25×')
            check('a non-default speed is flagged on the button', 'is-fast' in (page.get_attribute('.podcast-rate-btn', 'class') or ''))
            page.click('.podcast-rate-btn')  # 1.5
            page.click('.podcast-rate-btn')  # 2
            time.sleep(0.6)                  # let the playhead settle after the seek, then time it
            a, ta = S(), time.time()
            time.sleep(2.4)
            b, tb = S(), time.time()
            speed = (b['currentTime'] - a['currentTime']) / (tb - ta)
            check('at 2× the audio really runs twice as fast', b['rate'] == 2 and 1.5 < speed < 2.5, {'rate': b['rate'], 'measured': round(speed, 2)})
            page.focus('.podcast-card [role="slider"]')
            before = S()['currentTime']
            page.keyboard.press('ArrowLeft')
            time.sleep(0.2)
            check('the progress bar seeks from the keyboard (← = 5 s back)', 3.5 <= before - S()['currentTime'] <= 5.5, round(before - S()['currentTime'], 2))
            page.click('.podcast-rate-btn')  # back to 1× for the rest
            check('the rate cycles back to 1×', S()['rate'] == 1)

            # ---- 3. the rest of the stream, `done`, the end of the stream -------------
            page.evaluate("() => window.__podE2E.audioRest()")
            page.wait_for_function("() => globalThis.__podStore.getState().duration > 0", timeout=20000)
            st = S()
            check('`done` ends the stream once drained → a finite duration', st['duration'] > 0 and st['rounds'] == len([e for e in fx['audio'] if e['msg'].get('type') == 'round_start']), st)
            check('the synthesizing status line is gone', '正在合成音频' not in text('.podcast-card [role="status"]') and not page.locator('.podcast-card [role="status"]').count())
            with page.expect_download(timeout=10000) as dl:
                page.click('.podcast-card button[title="下载音频"]')
            got = os.path.getsize(dl.value.path())
            check('the download is the whole recorded stream, byte for byte', got == fx['bytes'], {'downloaded': got, 'fixture': fx['bytes']})
            page.screenshot(path=f'{OUT}/02-playing.png')

            # ---- 4. play out → done → replay ------------------------------------------
            bar = page.locator('.podcast-card [role="slider"]').bounding_box()
            page.mouse.click(bar['x'] + bar['width'] * 0.985, bar['y'] + bar['height'] / 2)
            page.wait_for_function("() => globalThis.__podStore.getState().nowPlaying?.status === 'done'", timeout=20000)
            check('playing out to the end turns the main button into replay', page.get_attribute('.podcast-main-btn', 'title') == '重新播放')
            page.screenshot(path=f'{OUT}/03-done.png')
            page.click('.podcast-main-btn')
            time.sleep(0.8)
            st = S()
            check('replay starts the programme over', st['playing'] and st['currentTime'] < 4 and st['status'] == 'playing', st)
            page.click('.podcast-card button[title="暂停"]')
            time.sleep(0.3)
            page.click('.podcast-card [role="slider"]')   # a seek while paused
            time.sleep(0.2)
            check('seeking while paused keeps it paused', not S()['playing'])
            page.click('.podcast-main-btn')

            # ---- 5. another tab: the mini-player, and back ------------------------------
            other = ctx.new_page()
            other.goto('about:blank')
            other.bring_to_front()
            page.wait_for_selector('.podcast-ui.rounded-full', timeout=10000)
            page.wait_for_selector('.podcast-card', state='detached', timeout=10000)
            check('on another tab the card gives way to the mini-player, the audio keeps playing',
                  page.locator('.podcast-ui.rounded-full').inner_text().find(fx['title']['title']) >= 0 and S()['playing'])
            page.screenshot(path=f'{OUT}/04-mini-player.png')
            page.click('.podcast-ui.rounded-full button[title="回到源标签页"]')
            page.wait_for_selector('.podcast-card', timeout=10000)
            check('the mini-player brings its source tab back → the card returns', True)
            other.bring_to_front()
            page.wait_for_selector('.podcast-ui.rounded-full', timeout=10000)
            page.click('.podcast-ui.rounded-full .podcast-main-btn')
            time.sleep(0.4)
            check('the mini-player pauses the background audio', not S()['playing'])
            page.click('.podcast-ui.rounded-full .podcast-main-btn')
            time.sleep(0.6)
            check('…and resumes it', S()['playing'])
            page.click('.podcast-ui.rounded-full button[title="关闭"]')
            page.wait_for_function("() => globalThis.__podStore.getState().nowPlaying === null", timeout=5000)
            check('the mini-player closes the session (nothing keeps playing)', not S()['playing'] and not S()['hasAudio'])
            other.close()

            names = [r['name'] for r in page.evaluate("() => window.__podE2E.requests")]
            check('exactly the recorded round-trips were asked for', names.count('podcast-llm') == 1 and names.count('podcast-audio') == 1 and names.count('ai-chat (metadata)') == 1, names)
            check('the podcast store was exposed through the patched chunk', len(patched) > 0)
            ctx.close()
        except Exception as e:  # noqa: BLE001 — a crash is a failed check, the summary must still print
            check('the run completed without an exception', False, f'{type(e).__name__}: {str(e)[:300]}')
            if page is not None:
                try:
                    page.screenshot(path=f'{OUT}/99-crash.png')
                except Exception:
                    pass
        finally:
            pass
    check('no page errors', not errors, errors[:3])
    with open(f'{OUT}/results.json', 'w', encoding='utf-8') as f:
        json.dump(RESULTS, f, ensure_ascii=False, indent=1)
    failed = [r for r in RESULTS if not r['ok']]
    print(f"\n{len(RESULTS) - len(failed)}/{len(RESULTS)} checks passed → {OUT}")
    sys.exit(1 if failed else 0)


if __name__ == '__main__':
    main()
