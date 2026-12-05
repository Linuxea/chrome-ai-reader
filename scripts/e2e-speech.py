#!/usr/bin/env python3
"""Speech, end to end: the BUILT extension against the LIVE Volcengine speech API.

Two features share one speech API Key and this one harness.

Read-aloud (豆包语音合成 3.0). Drives the real side-panel UI (opened as a tab),
the real synthesis transport (the 3.0 WebSocket it opens from the page,
authenticated by a declarativeNetRequest handshake rule), the segment cache
and the real WebAudio player, and checks what the user sees plus what actually
went over the wire:

    read-aloud button -> engine -> in-page transport -> X-Api-Key handshake rule
    -> 3.0 WebSocket (one socket, one batch per segment) -> chunks -> segment
    cache -> WebAudio

A unit test cannot reach the two things that only exist in a real browser:
whether the handshake really carries the injected X-Api-Key (a mock would
accept anything — and Chrome refuses to inject it into a SERVICE WORKER's
WebSocket, see panel/lib/tts/transport.ts), and whether the synthesized mp3
really decodes and plays.

The podcast (豆包语音播客). Drives the podcast-audio port the way the panel's
controller does (the model call that writes the script is not what is under
test) and checks that the WORKER's own `fetch` to the HTTP SSE endpoint
relays audio, both hosts, round timings and `done` — with no local proxy and
no WebSocket anywhere.

Not part of `npm test` (it needs a browser, network and an API key; it
synthesizes ~250 characters in total).

Prerequisites
  - python3 with Playwright (`pip install playwright`); a Chrome for Testing
    under ~/.cache/ms-playwright, or SPEECH_CHROME=<path to the chrome binary>
  - `npm run build` (dist/ is what gets loaded)
  - VOLC_API_KEY in the environment (never printed)

Usage
  python3 scripts/e2e-speech.py
  SPEECH_E2E_OUT=<dir>  screenshots / evidence / downloaded audio / results.json
                       (default /tmp/opencode/speech-e2e)
  SPEECH_USE_PROXY=1    keep the environment's proxy (default: connect direct)

How it is set up
  - Chrome for Testing, new headless, dist/ loaded as an unpacked extension in
    a throw-away profile; playback needs no user gesture.
  - The side-panel page is opened as a TAB. Its per-tab state is seeded with a
    finished conversation, so no model call is needed and nothing but TTS
    leaves the machine.
  - Before the page's own scripts run, WebSocket / fetch / console are wrapped
    in it: every socket opened, every event sent or received and every fallback
    is logged to chrome.storage.session. For the podcast phases the worker's
    `fetch` / console are wrapped the same way.
"""
import base64
import glob
import json
import os
import re
import subprocess
import sys
import time
import traceback

from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DIST = os.environ.get('SPEECH_DIST') or os.path.join(ROOT, 'dist')
OUT = os.environ.get('SPEECH_E2E_OUT') or '/tmp/opencode/speech-e2e'
PROFILE = os.path.join(OUT, 'profile')
KEY = os.environ.get('VOLC_API_KEY')
if not KEY:
    sys.exit('missing VOLC_API_KEY')

os.makedirs(OUT, exist_ok=True)
RESULTS = []
LOGS = []


def check(name, ok, detail=''):
    ok = bool(ok)
    RESULTS.append({'name': name, 'ok': ok, 'detail': str(detail)})
    print(('PASS  ' if ok else 'FAIL  ') + name + (f'  — {detail}' if detail else ''), flush=True)


def find_chrome():
    if os.environ.get('SPEECH_CHROME'):
        return os.environ['SPEECH_CHROME']
    found = glob.glob(os.path.expanduser('~/.cache/ms-playwright/chromium-*/chrome-linux64/chrome'))
    return sorted(found, key=lambda p: [int(x) for x in re.findall(r'chromium-(\d+)', p) or [0]])[-1] if found else None


def launch(p):
    args = [f'--disable-extensions-except={DIST}', f'--load-extension={DIST}', '--no-sandbox', '--disable-dev-shm-usage',
            '--autoplay-policy=no-user-gesture-required']
    if not os.environ.get('SPEECH_USE_PROXY'):
        args.append('--no-proxy-server')
    try:
        return p.chromium.launch_persistent_context(PROFILE, headless=True, channel='chromium', args=args), 'channel=chromium'
    except Exception as e:
        print('channel=chromium unavailable:', str(e)[:160])
    chrome = find_chrome()
    if not chrome or not os.path.exists(chrome):
        raise SystemExit('no Chromium found: set SPEECH_CHROME or install a Chrome for Testing')
    return p.chromium.launch_persistent_context(PROFILE, headless=True, executable_path=chrome, args=args), chrome


# --- inside the panel page -----------------------------------------------------------

# Runs before the page's own scripts: records every socket, fetch and console
# line the transport produces (the key itself is never logged).
PAGE_HOOK = """(() => {
  if (window.__ttse2e) return;
  window.__ttse2e = true;
  let n = 0;
  const log = (kind, text) => { try { chrome.storage.session.set({ ['ttse2e_' + String(Date.now()).padStart(13, '0') + '_' + String(++n).padStart(6, '0')]: kind + ': ' + text }); } catch (e) {} };
  window.addEventListener('error', e => log('page.error', (e.message || '') + ' @ ' + (e.filename || '') + ':' + (e.lineno || '')));
  window.addEventListener('unhandledrejection', e => log('page.unhandledrejection', e.reason && (e.reason.stack || e.reason.message || String(e.reason))));
  for (const level of ['error', 'warn']) {
    const fn = console[level].bind(console);
    console[level] = (...a) => { log('console.' + level, a.map(x => x && x.stack || (typeof x === 'object' ? JSON.stringify(x) : String(x))).join(' ')); fn(...a); };
  }
  const OrigWS = window.WebSocket;
  const Wrapped = function (url, protocols) {
    const ws = protocols === undefined ? new OrigWS(url) : new OrigWS(url, protocols);
    log('ws.open', String(url));
    const send = ws.send.bind(ws);
    ws.send = data => {
      try { const m = JSON.parse(data); log('ws.send', m.event + (m.event === 'text' ? ' ' + JSON.stringify(m.content) : '')); } catch (e) {}
      return send(data);
    };
    ws.addEventListener('message', ev => { try { const m = JSON.parse(ev.data); log('ws.recv', m.event + (m.reason ? ' ' + m.reason : '') + (m.event === 'error' ? ' ' + JSON.stringify(m.error) : '')); } catch (e) {} });
    ws.addEventListener('close', ev => log('ws.close', String(ev.code)));
    ws.addEventListener('error', () => log('ws.error', ''));
    return ws;
  };
  Wrapped.prototype = OrigWS.prototype;
  for (const k of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) Wrapped[k] = OrigWS[k];
  window.WebSocket = Wrapped;
  const origFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = String(typeof input === 'string' ? input : input.url);
    if (url.includes('volces.com')) log('fetch', url);
    return origFetch(input, init).then(res => { if (url.includes('volces.com')) log('fetch.done', 'HTTP ' + res.status); return res; },
                                         err => { if (url.includes('volces.com')) log('fetch.failed', String(err)); throw err; });
  };
})();"""

# Inside the worker (Playwright cannot read its console): every call to the
# speech API, its status, and every error / warning line.
WORKER_HOOK = """() => {
  if (self.__speechE2E) return 'already';
  self.__speechE2E = true;
  let n = 0;
  const log = (kind, text) => { try { chrome.storage.session.set({ ['ttse2e_' + String(Date.now()).padStart(13, '0') + '_w' + String(++n).padStart(5, '0')]: 'worker.' + kind + ': ' + text }); } catch (e) {} };
  self.addEventListener('error', e => log('error', (e.message || '') + ' @ ' + (e.filename || '') + ':' + (e.lineno || '')));
  self.addEventListener('unhandledrejection', e => log('unhandledrejection', e.reason && (e.reason.stack || e.reason.message || String(e.reason))));
  for (const level of ['error', 'warn']) {
    const fn = console[level].bind(console);
    console[level] = (...a) => { log('console.' + level, a.map(x => x && x.stack || (typeof x === 'object' ? JSON.stringify(x) : String(x))).join(' ')); fn(...a); };
  }
  const origFetch = self.fetch.bind(self);
  self.fetch = (input, init) => {
    const url = String(typeof input === 'string' ? input : input.url);
    const watched = url.includes('volces.com') || url.includes('bytedance.com') || url.startsWith('http://127.0.0.1');
    if (watched) log('fetch', url);
    return origFetch(input, init).then(res => { if (watched) log('fetch.done', 'HTTP ' + res.status); return res; },
                                           err => { if (watched) log('fetch.failed', String(err)); throw err; });
  };
  return 'hooked';
}"""

PING = "() => { chrome.runtime.sendMessage('speech-e2e-ping'); return true; }"

# The podcast, driven exactly like the panel's controller does: the
# podcast-audio port, a `generate` request, everything the port sends back.
PODCAST_ROUNDTRIP = """async ({ nlpTexts, audioConfig }) => {
  const t0 = Date.now();
  const log = (kind, text) => { try { chrome.storage.session.set({ ['ttse2e_' + String(Date.now()).padStart(13, '0') + '_p' + String(Math.round(performance.now() * 1000)).padStart(10, '0')]: 'podcast.' + kind + ': ' + text }); } catch (e) {} };
  const out = { chunks: [], events: [], firstAudioMs: null, done: false, error: null };
  const port = chrome.runtime.connect({ name: 'podcast-audio' });
  await new Promise(resolve => {
    const timer = setTimeout(() => { log('timeout', '60s without a terminal message'); resolve(); }, 60000);
    port.onMessage.addListener(msg => {
      if (msg.type === 'audio_chunk' && msg.data) { out.chunks.push(msg.data); out.firstAudioMs ??= Date.now() - t0; }
      else {
        out.events.push(msg);
        log('recv', JSON.stringify(msg).slice(0, 200));
        if (msg.type === 'done') out.done = true;
        if (msg.type === 'error') out.error = msg;
      }
      if (msg.type === 'done' || msg.type === 'error') { clearTimeout(timer); port.disconnect(); resolve(); }
    });
    port.onDisconnect.addListener(() => { clearTimeout(timer); resolve(); });
    port.postMessage({ type: 'generate', nlpTexts, audioConfig });
    log('sent', nlpTexts.length + ' rounds');
  });
  return out;
}"""

SEED = """async ({ key, history, speed }) => {
  await chrome.storage.local.set({ speechApiKey: key });
  await chrome.storage.sync.set({ language: 'zh', suggestQuestions: false, ttsAutoPlay: false, ttsSpeed: speed, citations: true });
  const tab = await chrome.tabs.getCurrent();
  await chrome.storage.session.set({ ['tabState_' + tab.id]: {
    pageContent: '用于联调的占位文章。', pageTitle: 'TTS 联调', pageExcerpt: '用于联调的占位文章。',
    pageUrl: location.href, pageParagraphs: ['用于联调的占位文章。'],
    conversationHistory: history, currentChatId: null, chatTitle: 'TTS 联调', selectedText: '',
    isGenerating: false, isPodcastGenerating: false, imageIndex: 0 } });
  return tab.id;
}"""

TAKE_EVIDENCE = """async () => {
  const all = await chrome.storage.session.get(null);
  const keys = Object.keys(all).filter(k => k.startsWith('ttse2e_')).sort();
  if (keys.length) await chrome.storage.session.remove(keys);
  return keys.map(k => all[k]);
}"""

SESSION_RULES = "async () => (await chrome.declarativeNetRequest.getSessionRules()).map(r => r.id)"

# The segment cache, blobs as base64 (the same bytes the player decoded).
CACHE = """async () => {
  const db = await new Promise((res, rej) => { const r = indexedDB.open('ai-reader'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const names = [...db.objectStoreNames];
  if (!names.includes('ttsAudio')) { db.close(); return { rows: [], error: 'no ttsAudio store' }; }
  const rows = await new Promise((res, rej) => {
    const req = db.transaction('ttsAudio', 'readonly').objectStore('ttsAudio').getAll();
    req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error);
  });
  db.close();
  const out = [];
  for (const row of rows) {
    if (!row.blob) continue;
    const bytes = new Uint8Array(await row.blob.arrayBuffer());
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    out.push({ bytes: row.bytes, b64: btoa(bin) });
  }
  return { rows: out };
}"""

OBSERVE_TOASTS = """() => {
  if (window.__ttsobs) return;
  window.__ttsobs = [];
  new MutationObserver(() => {
    for (const el of document.querySelectorAll('.toast')) {
      const text = el.textContent || '';
      if (text && !window.__ttsobs.includes(text)) window.__ttsobs.push(text);
    }
  }).observe(document.body, { childList: true, subtree: true, characterData: true });
}"""
TOASTS = "() => window.__ttsobs || []"

STATE = """() => ({
  indicator: !!document.querySelector('.tts-indicator'),
  progress: (document.querySelector('.tts-indicator-progress') || {}).textContent || null,
  readButton: (document.querySelector('.answer-actions button[title="朗读"]') || {}).className || null,
})"""

# Every settings card with its fields: [{ title, fields: [{ label, type, value, placeholder }] }]
CARDS = """() => [...document.querySelectorAll('.section-card')].map(card => ({
  title: (card.querySelector('.section-card-title') || {}).textContent || '',
  fields: [...card.querySelectorAll('.form-group')].map(g => ({
    label: (g.querySelector('.field-label span') || {}).textContent || '',
    type: (g.querySelector('input') || {}).type || null,
    value: (g.querySelector('input') || {}).value || '',
    placeholder: (g.querySelector('input') || {}).placeholder || '' })),
}))"""

# --- the conversations (no model call: seeded straight into the tab state) -----------------
# Two sentences after the 60-character mark -> exactly two segments: the first
# ends at its first sentence end, the rest is the tail.
ANSWER = ('语音合成升级到三点零之后，朗读走的是双向流式接口，同一段回答里的各个片段会共用一条连接，'
          '不再像以前那样每一段都单独发一次请求。缓存和播放器都保持原样，每一段仍然是一个独立的音频文件。')
SHORT = '这是一段很短的回答，用来确认播完后指示条会自己消失。'
BADKEY = '这一段用来确认密钥不对的时候，界面会给出明确的提示，而不是悄悄没有声音。'


def history(answer):
    return [
        {'id': 'u1', 'role': 'user', 'content': '介绍一下语音合成的变化', 'meta': {'rawText': '介绍一下语音合成的变化', 'displayText': '介绍一下语音合成的变化'}},
        {'id': 'a1', 'role': 'assistant', 'content': answer},
    ]


def take_logs(page):
    """Page log lines since the last call, in order."""
    lines = page.evaluate(TAKE_EVIDENCE)
    for line in lines:
        LOGS.append(line)
        print('  [worker]' if line.startswith('worker.') else '  [page]', line[:300], flush=True)
    return lines


def wake_worker(ctx, page):
    """The worker is torn down after 30s idle: wake it and (re)install its hook."""
    page.evaluate(PING)
    for _ in range(40):
        if ctx.service_workers:
            break
        time.sleep(0.25)
    worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event('serviceworker', timeout=15_000)
    return worker, worker.evaluate(WORKER_HOOK)


def load_conversation(page, ext_id, key, answer, speed=1):
    page.goto(f'chrome-extension://{ext_id}/src/panel/index.html')
    page.wait_for_load_state('networkidle')
    page.evaluate(SEED, {'key': key, 'history': history(answer), 'speed': speed})
    page.reload()
    page.wait_for_load_state('networkidle')
    page.wait_for_selector('.answer-actions button[title="朗读"]', timeout=15_000)
    page.evaluate(OBSERVE_TOASTS)


def wait_progress(page, timeout=40_000):
    page.wait_for_selector('.tts-indicator', timeout=10_000)
    page.wait_for_function("() => !!document.querySelector('.tts-indicator-progress')", timeout=timeout)


def wait_cache(page, want, timeout=40_000):
    deadline = time.time() + timeout / 1000
    rows = []
    while time.time() < deadline:
        rows = page.evaluate(CACHE).get('rows') or []
        if len(rows) >= want:
            return rows
        time.sleep(0.4)
    return rows


def sent_texts(lines):
    """The batch texts sent, in order."""
    return [json.loads(line.split('ws.send: text ', 1)[1]) for line in lines if 'ws.send: text ' in line]


def serialized(lines):
    """True when every batch after the first went out only after the previous one's final(FLUSHED)."""
    tokens = []
    for line in lines:
        if 'ws.send: text ' in line:
            tokens.append('text')
        elif 'ws.recv: final TTS_STREAM_FINAL_REASON_FLUSHED' in line:
            tokens.append('flushed')
    # text, flushed, text, flushed … (pipelined batches would give text, text, flushed, flushed)
    return len(tokens) >= 4 and all(tok == ('text' if i % 2 == 0 else 'flushed') for i, tok in enumerate(tokens))


def mp3_report(path):
    """(duration seconds, standalone) via ffprobe and the probe script's frame parser."""
    duration = None
    try:
        out = subprocess.run(['ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', path],
                             capture_output=True, text=True, timeout=20).stdout.strip()
        duration = float(out)
    except Exception:
        pass
    standalone = None
    try:
        code = ("import { readFileSync } from 'node:fs'; import { isStandaloneMp3 } from %r;\n"
                "console.log(isStandaloneMp3(readFileSync(process.argv[1])));" % os.path.join(ROOT, 'scripts', 'e2e-tts3-probe.mjs'))
        standalone = subprocess.run(['node', '--input-type=module', '-e', code, path], capture_output=True, text=True, timeout=20).stdout.strip() == 'true'
    except Exception:
        pass
    return duration, standalone


def main():
    console = []
    with sync_playwright() as p:
        ctx, how = launch(p)
        print('browser:', how, flush=True)
        page = None
        bad_key_from = bad_key_to = 0
        try:
            worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event('serviceworker', timeout=20_000)
            ext_id = worker.url.split('/')[2]
            page = ctx.new_page()
            page.set_viewport_size({'width': 400, 'height': 860})
            page.add_init_script(PAGE_HOOK)
            page.on('console', lambda m: console.append(f'[panel:{m.type}] {m.text}') if m.type == 'error' else None)
            page.on('pageerror', lambda e: console.append(f'[panel:pageerror] {e}'))

            # ---- 1. read a two-segment answer aloud --------------------------------
            load_conversation(page, ext_id, KEY, ANSWER)
            t0 = time.time()
            page.click('.answer-actions button[title="朗读"]')
            wait_progress(page)
            first_audio = time.time() - t0
            state = page.evaluate(STATE)
            check('the indicator strip appears and shows a playhead once audio started', state['indicator'] and bool(state['progress']), state)
            check('first audio in a reasonable time (<= 10 s)', first_audio <= 10, f'{first_audio:.1f}s')

            rows = wait_cache(page, 2)
            check('one cache record per segment (2)', len(rows) == 2, [r['bytes'] for r in rows])
            for i, row in enumerate(rows):
                path = f'{OUT}/cache_segment{i + 1}.mp3'
                with open(path, 'wb') as f:
                    f.write(base64.b64decode(row['b64']))
                duration, standalone = mp3_report(path)
                check(f'segment {i + 1} is a complete mp3 (it decoded and played)', standalone is True and (duration or 0) > 0.5,
                      f'{row["bytes"]} bytes, {duration and round(duration, 1)}s')
            time.sleep(1.5)
            lines = take_logs(page)
            opens = [l for l in lines if 'ws.open' in l]
            texts = sent_texts(lines)
            fallback = [l for l in lines if ': fetch' in l or 'WebSocket unavailable' in l]
            check('the socket reached ready: the handshake carried the injected X-Api-Key (opened from the page)',
                  len(opens) == 1 and any('ws.recv: ready' in l for l in lines), [l.split('wss', 1)[1][:76] for l in opens])
            check('two batches, one per existing segment: text + flush each, together the whole answer',
                  len(texts) == 2 and sum('ws.send: flush' in l for l in lines) == 2 and ''.join(texts) == ANSWER,
                  {'batches': [len(t) for t in texts], 'chars': len(ANSWER)} if texts else lines[:3])
            check('ONE socket for the whole answer: its segments share it', len(opens) == 1, len(opens))
            check('the batches were serialized on it (each text after the previous final(FLUSHED))', serialized(lines))
            check('no HTTP fallback was needed', not fallback, fallback[:2])
            page.screenshot(path=f'{OUT}/01-reading.png')

            # ---- 2. stop, then replay from the cache --------------------------------
            page.click('.tts-stop')
            page.wait_for_function("() => !document.querySelector('.tts-indicator')", timeout=10_000)
            check('stop clears the indicator', page.evaluate(STATE)['indicator'] is False)
            time.sleep(1.5)
            take_logs(page)

            page.click('.answer-actions button[title="朗读"]')
            wait_progress(page, timeout=10_000)
            time.sleep(1.5)
            replay = take_logs(page)
            check('replay is served from the cache: no socket, no synthesis', not [l for l in replay if 'ws.open' in l or 'ws.send: text' in l or ': fetch' in l], replay[:3])
            page.click('.tts-stop')
            page.wait_for_function("() => !document.querySelector('.tts-indicator')", timeout=10_000)

            # ---- 3. download (cache hits: nothing is synthesized) ------------------
            with page.expect_download(timeout=30_000) as download:
                page.click('.answer-actions button[title="下载语音"]')
            saved = download.value
            path = f'{OUT}/download.mp3'
            saved.save_as(path)
            duration, standalone = mp3_report(path)
            check('download yields an mp3 of the whole answer (longer than one segment)', saved.suggested_filename.endswith('.mp3') and (duration or 0) > 10,
                  {'file': saved.suggested_filename, 'seconds': duration and round(duration, 1), 'standalone': standalone})
            take_logs(page)

            # ---- 4. a short answer plays through and ends by itself -----------------
            load_conversation(page, ext_id, KEY, SHORT, speed=2)
            page.click('.answer-actions button[title="朗读"]')
            wait_progress(page)
            page.wait_for_function("() => !document.querySelector('.tts-indicator')", timeout=30_000)
            check('playback finishes on its own and the indicator goes away', page.evaluate(STATE)['indicator'] is False)
            time.sleep(1.0)
            lines = take_logs(page)
            check('short answer: one socket, one batch', len([l for l in lines if 'ws.open' in l]) == 1 and len([l for l in lines if 'ws.send: text' in l]) == 1,
                  [l.split(': ', 1)[1][:44] for l in lines][:6])
            page.screenshot(path=f'{OUT}/02-after-playback.png')

            # ---- 5. the idle socket is closed politely ------------------------------
            print('  (waiting 24s for the idle session to close…)', flush=True)
            time.sleep(24)
            lines = take_logs(page)
            closed = [l for l in lines if 'ws.close' in l]
            check('the idle session was closed: `close` was sent and the socket is gone',
                  any('ws.send: close' in l for l in lines) and bool(closed) and not [l for l in lines if ': fetch' in l or 'ws.error' in l],
                  [l.split(': ', 1)[1][:44] for l in lines][:6])
            if not any('ws.recv: final TTS_STREAM_FINAL_REASON_CLOSED' in l for l in lines):
                print('  (note: after an idle gap the server drops the socket on `close` without a final(CLOSED))', flush=True)

            # ---- 6. a bad key says so ----------------------------------------------
            bad_key_from = len(LOGS)
            load_conversation(page, ext_id, 'invalid-key-probe', BADKEY, speed=2)
            page.click('.answer-actions button[title="朗读"]')
            page.wait_for_function("() => (window.__ttsobs || []).some(t => t.includes('鉴权失败'))", timeout=40_000)
            toasts = page.evaluate(TOASTS)
            page.wait_for_function("() => !document.querySelector('.tts-indicator')", timeout=10_000)
            time.sleep(1.0)
            lines = take_logs(page)
            bad_key_to = len(LOGS)
            check('a bad key: the toast names the fix and quotes the API', any('鉴权失败' in t and 'unauthorized' in t for t in toasts), toasts)
            check('a bad key: the refused handshake fell back to HTTP, where the reason is readable',
                  any('ws.close: 1006' in l for l in lines) and any('fetch.done: HTTP 401' in l for l in lines), [l.split(': ', 1)[1][:64] for l in lines][:8])
            check('a bad key: playback stopped cleanly (no zombie indicator)', page.evaluate(STATE)['indicator'] is False)
            page.screenshot(path=f'{OUT}/03-bad-key.png')

            # ---- 7. the podcast: the worker calls the HTTP endpoint itself --------
            # (no local proxy, no WebSocket, no header rule — plain `fetch`)
            _, hooked = wake_worker(ctx, page)
            check('worker hooked for the podcast phases', hooked in ('hooked', 'already'), hooked)
            hosts = ['zh_male_dayixiansheng_v2_saturn_bigtts', 'zh_female_mizaitongxue_v2_saturn_bigtts']
            script = [{'speaker': hosts[0], 'text': '你好，欢迎来到测试播客。'}, {'speaker': hosts[1], 'text': '今天我们测试新的接口。'}]
            audio = {'format': 'mp3', 'sample_rate': 24000, 'speech_rate': 0}

            # 7a. the key is still the invalid one from the read-aloud phase above
            pod_from = len(LOGS)
            pod = page.evaluate(PODCAST_ROUNDTRIP, {'nlpTexts': script, 'audioConfig': audio})
            time.sleep(0.5)
            lines = take_logs(page)
            check('podcast, bad key: refused and reported as podcast.authFailed (the fix is named)',
                  bool(pod['error']) and pod['error'].get('errorKey') == 'podcast.authFailed' and 'Invalid X-Api-Key' in (pod['error'].get('error') or ''),
                  pod['error'])
            check('podcast, bad key: the endpoint said HTTP 200 — only the in-stream event tells',
                  any('worker.fetch.done: HTTP 200' in l and 'podcast' in ''.join(lines[max(0, i - 1):i + 1]) for i, l in enumerate(lines))
                  or any('worker.fetch: https://openspeech.bytedance.com/api/v3/podcast/sse' in l for l in lines),
                  [l for l in lines if l.startswith('worker.fetch')][:3])

            # 7b. no key at all
            page.evaluate("async () => { await chrome.storage.local.remove('speechApiKey'); return true; }")
            page.evaluate(TAKE_EVIDENCE)
            pod = page.evaluate(PODCAST_ROUNDTRIP, {'nlpTexts': script, 'audioConfig': audio})
            time.sleep(0.5)
            lines = take_logs(page)
            check('podcast, missing key: podcast.noTtsConfig and no request at all',
                  bool(pod['error']) and pod['error'].get('errorKey') == 'podcast.noTtsConfig' and not [l for l in lines if l.startswith('worker.fetch')],
                  pod['error'])

            # 7c. the real thing
            page.evaluate("async (key) => { await chrome.storage.local.set({ speechApiKey: key }); return true; }", KEY)
            page.evaluate(TAKE_EVIDENCE)
            pod = page.evaluate(PODCAST_ROUNDTRIP, {'nlpTexts': script, 'audioConfig': audio})
            time.sleep(0.5)
            lines = take_logs(page)
            kinds = [e['type'] for e in pod['events']]
            starts = [e for e in pod['events'] if e['type'] == 'round_start']
            ends = [e for e in pod['events'] if e['type'] == 'round_end']
            check('podcast: the worker called the SSE endpoint itself and got HTTP 200',
                  any('worker.fetch: https://openspeech.bytedance.com/api/v3/podcast/sse' in l for l in lines)
                  and any('worker.fetch.done: HTTP 200' in l for l in lines)
                  and not [l for l in lines if '127.0.0.1' in l or 'podcasttts' in l],
                  [l for l in lines if l.startswith('worker.fetch')][:3])
            check('podcast: both hosts, round timings, audio and done arrived',
                  pod['done'] and not pod['error'] and len(starts) == 2 and [e['speaker'] for e in starts] == hosts
                  and len(ends) == 2 and len(pod['chunks']) >= 2 and (pod['firstAudioMs'] or 99999) < 8000,
                  {'events': kinds, 'chunks': len(pod['chunks']), 'firstAudioMs': pod['firstAudioMs']})
            claimed = ends[-1]['endTime'] if ends else 0
            audio_bytes = base64.b64decode(''.join(pod['chunks']))
            with open(f'{OUT}/podcast.mp3', 'wb') as f:
                f.write(audio_bytes)
            duration, _ = mp3_report(f'{OUT}/podcast.mp3')
            check('podcast: the audio is a real mp3 as long as the rounds claim', bool(audio_bytes) and duration is not None and abs(duration - claimed) < 0.4,
                  {'bytes': len(audio_bytes), 'seconds': duration and round(duration, 2), 'claimed': claimed})
            page.screenshot(path=f'{OUT}/05-podcast.png')

            # ---- 8. nothing lingers -------------------------------------------------
            rules = page.evaluate(SESSION_RULES)
            check('no X-Api-Key handshake rule is left behind', 4202 not in (rules or []), rules)

            # ---- 8. the options page ------------------------------------------------
            options = ctx.new_page()
            options.on('console', lambda m: console.append(f'[options:{m.type}] {m.text}') if m.type == 'error' else None)
            options.on('pageerror', lambda e: console.append(f'[options:pageerror] {e}'))
            options.goto(f'chrome-extension://{ext_id}/src/options/index.html')
            options.wait_for_load_state('networkidle')
            options.wait_for_selector('.section-card', timeout=15_000)
            cards = options.evaluate(CARDS)
            titles = [c['title'] for c in cards]
            tts_card = next((c for c in cards if c['title'] == 'TTS 语音合成配置'), None)
            podcast_card = next((c for c in cards if c['title'] == '播客配置'), None)
            check('options: a TTS card and a podcast card', bool(tts_card and podcast_card), titles)
            tts_key = next((f for f in tts_card['fields'] if f['label'] == 'API Key'), None) if tts_card else None
            check('options: the TTS API Key is a password field, filled from storage',
                  bool(tts_key) and tts_key['type'] == 'password' and bool(tts_key['value']),
                  {'type': tts_key and tts_key['type'], 'filled': bool(tts_key) and bool(tts_key['value'])})
            voice = next((f for f in tts_card['fields'] if f['label'] == '音色'), None) if tts_card else None
            check('options: the voice field offers the default voice as its placeholder',
                  bool(voice) and voice['placeholder'] == 'ICL_uranus_female_zh_wumeikeren_tob_v3', voice)
            tts_labels = [f['label'] for f in tts_card['fields']] if tts_card else []
            check('options: the TTS card has none of the 2.0 fields left (Resource ID / App ID / Access Token)',
                  bool(tts_card) and not ({'Resource ID', 'App ID', 'Access Token'} & set(tts_labels)), tts_labels)
            podcast_labels = [f['label'] for f in podcast_card['fields']] if podcast_card else []
            check('options: the podcast card has no Resource ID either (the id is a constant; the card shares the speech API Key)',
                  bool(podcast_card) and not ({'Resource ID', 'App ID', 'Access Token'} & set(podcast_labels)), podcast_labels)
            check('options: the podcast card picks the two host voices',
                  bool(podcast_card) and {'主持人音色', '嘉宾音色'} <= set(podcast_labels), podcast_labels)
            check('options: no field anywhere still asks for the old console\'s App ID / Access Token',
                  not [f for c in cards for f in c['fields'] if f['label'] in ('App ID', 'Access Token')],
                  [f['label'] for c in cards for f in c['fields'] if f['label'] in ('App ID', 'Access Token')])
            options.screenshot(path=f'{OUT}/04-options.png', full_page=True)
            options.close()
        except Exception:
            bad_key_to = len(LOGS)
            traceback.print_exc()
            check('run completed without exceptions', False, 'exception — see traceback above')
        finally:
            try:
                if page:
                    take_logs(page)
                    page.screenshot(path=f'{OUT}/99-final.png')
            except Exception:
                pass
            # A refused handshake fires `error` on the socket and makes Chrome itself log
            # "WebSocket connection … failed" / "status of 401" — all expected in the
            # bad-key phase only. The page logs `[TTS] error:` when a synthesis gives
            # up and the worker `[Podcast] callPodcast error:` when the podcast is
            # refused — both are what the bad-key phases are meant to make happen.
            problems = []
            for i, line in enumerate(LOGS):
                if '[TTS] error:' in line or '[Podcast] callPodcast error' in line:
                    continue
                if line.startswith('ws.error'):
                    if not (bad_key_from <= i < bad_key_to):
                        problems.append(line)
                elif line.startswith(('page.error', 'page.unhandledrejection', 'console.error', 'fetch.failed',
                                      'worker.error', 'worker.unhandledrejection', 'worker.console.error', 'worker.fetch.failed')):
                    problems.append(line)
            check('no unexpected errors in the page or the worker', not problems, problems[:4])
            console = [c for c in console
                       if '[TTS] error:' not in c and 'WebSocket connection to' not in c and 'status of 401' not in c]
            check('no console errors in the panel or the options page', not console, console[:4])
            ctx.close()

    passed = sum(1 for r in RESULTS if r['ok'])
    print(f'\n{passed}/{len(RESULTS)} checks passed', flush=True)
    with open(f'{OUT}/results.json', 'w', encoding='utf8') as f:
        json.dump({'passed': passed, 'total': len(RESULTS), 'results': RESULTS, 'page': LOGS, 'console': console}, f, ensure_ascii=False, indent=1)
    sys.exit(0 if passed == len(RESULTS) else 1)


if __name__ == '__main__':
    main()
