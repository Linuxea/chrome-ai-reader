#!/usr/bin/env node
/** Functional smoke test for the built course: drives every interactive element. */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const os = require('node:os');

const CHROME = process.env.CHROME_BIN
  || path.join(os.homedir(), '.cache/ms-playwright/chromium-1248/chrome-linux64/chrome');
const PORT = 9334;
const indexPath = path.resolve(process.argv[2] || 'index.html');

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-smoke-'));
const child = spawn(CHROME, [
  '--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--disable-dev-shm-usage',
  `--remote-debugging-port=${PORT}`, `--user-data-dir=${userDataDir}`, '--window-size=1440,1000', 'about:blank',
], { stdio: ['ignore', 'pipe', 'pipe'] });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const getJSON = (url) => new Promise((resolve, reject) => {
  http.get(url, (res) => { let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } }); }).on('error', reject);
});
async function waitForDevtools() {
  for (let i = 0; i < 100; i++) { try { return await getJSON(`http://127.0.0.1:${PORT}/json/version`); } catch { await sleep(150); } }
  throw new Error('devtools never came up');
}

class CDP {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.errors = []; }
  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    const c = new CDP(ws);
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && c.pending.has(m.id)) {
        const { resolve, reject } = c.pending.get(m.id); c.pending.delete(m.id);
        m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
      } else if (m.method === 'Runtime.exceptionThrown') {
        c.errors.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text);
      } else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') {
        c.errors.push(m.params.entry.text);
      }
    };
    return c;
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params, sessionId }));
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`timeout ${method}`)); } }, 30000);
    });
  }
}

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(ok ? ' ok ' : 'FAIL', name, detail); };

(async () => {
  const version = await waitForDevtools();
  const browser = await CDP.connect(version.webSocketDebuggerUrl);
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
  await browser.send('Page.enable', {}, sessionId);
  await browser.send('Runtime.enable', {}, sessionId);
  await browser.send('Log.enable', {}, sessionId);

  const errors = [];
  browser.ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text);
  });

  await browser.send('Page.navigate', { url: 'file://' + indexPath }, sessionId);
  await sleep(2500);

  const ev = async (expr) => {
    const r = await browser.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, sessionId);
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 400));
    return r.result.value;
  };

  // 1. Group chat: click "下一句" 3 times, expect visible messages to increase.
  const before = await ev(`document.querySelectorAll('.chat-message').length`);
  await ev(`document.querySelector('.chat-next-btn').click(); true`);
  await sleep(1200);
  const after = await ev(`document.querySelectorAll('.chat-message[style*="display: flex"]').length`);
  check('chat: next button reveals a message', after >= 1, `visible=${after}/${before}`);
  const prog = await ev(`document.querySelector('.chat-progress').textContent`);
  check('chat: progress counter advances', /1\s*\//.test(prog), prog);
  await ev(`document.querySelector('.chat-reset-btn').click(); true`);
  await sleep(300);
  const reset = await ev(`document.querySelectorAll('.chat-message[style*="display: flex"]').length`);
  check('chat: reset hides messages again', reset === 0, `visible=${reset}`);

  // 2. Flow animation: click "下一步" and expect the label to change + an actor to go active.
  const l0 = await ev(`document.querySelector('.flow-step-label').textContent`);
  await ev(`document.querySelector('.flow-next-btn').click(); true`);
  await sleep(300);
  const l1 = await ev(`document.querySelector('.flow-step-label').textContent`);
  const active = await ev(`document.querySelectorAll('.flow-actor.active').length`);
  check('flow: next step changes the label', l0 !== l1, `"${l0}" -> "${l1}"`);
  check('flow: an actor is highlighted', active >= 1, `active=${active}`);

  // 3. Quiz: pick a wrong answer, check it, expect an error feedback; then reset and pick the right one.
  const quizRes = await ev(`(function(){
    const c = document.getElementById('quiz-module1');
    const q = c.querySelector('.quiz-question-block');
    const correct = q.dataset.correct;
    const wrongBtn = q.querySelector('.quiz-option:not([data-value="'+correct+'"])');
    wrongBtn.click();
    document.querySelector('#quiz-module1').closest('section').querySelector('.quiz-check-btn').click();
    const fb = q.querySelector('.quiz-feedback');
    const wrongCls = fb.className;
    c.querySelector('.quiz-reset-btn').click();
    q.querySelector('.quiz-option[data-value="'+correct+'"]').click();
    c.querySelector('.quiz-check-btn').click();
    const fb2 = q.querySelector('.quiz-feedback');
    return { wrongCls, rightCls: fb2.className, rightText: fb2.textContent.slice(0,40) };
  })()`);
  check('quiz: wrong answer gives error feedback', /error/.test(quizRes.wrongCls), quizRes.wrongCls);
  check('quiz: right answer gives success feedback', /success/.test(quizRes.rightCls), quizRes.rightCls);

  // 4. Bug challenge: click the correct line, expect a success feedback.
  const bugRes = await ev(`(function(){
    const b = document.querySelector('.bug-challenge');
    const line = b.querySelector('.bug-line[data-line="1"]');
    line.click();
    const fb = b.querySelector('.bug-feedback');
    return { cls: fb.className, txt: fb.textContent.slice(0,60) };
  })()`);
  check('bug challenge: correct line gives success', /success/.test(bugRes.cls), bugRes.cls);

  // 5. Architecture diagram: click a component, expect the description to change.
  const archRes = await ev(`(function(){
    const a = document.querySelector('.arch-diagram');
    const c = a.querySelector('.arch-component');
    const before = a.querySelector('.arch-description').textContent;
    c.click();
    const after = a.querySelector('.arch-description').textContent;
    return { before, after, active: a.querySelectorAll('.arch-component.active').length };
  })()`);
  check('arch diagram: clicking a component updates the description',
    archRes.after !== archRes.before && archRes.after.length > 10, archRes.after.slice(0, 50));

  // 6. Glossary tooltip: hover a term, expect a .term-tooltip in the body with a definition.
  const tipRes = await ev(`(function(){
    const t = document.querySelector('.term');
    t.dispatchEvent(new MouseEvent('mouseenter', {bubbles:true}));
    const tip = document.querySelector('.term-tooltip');
    return { exists: !!tip, inBody: tip ? document.body.contains(tip) : false, len: tip ? tip.textContent.length : 0, pos: tip ? getComputedStyle(tip).position : '' };
  })()`);
  check('tooltip: hovering a term creates a fixed tooltip on body',
    tipRes.exists && tipRes.inBody && tipRes.len > 20 && tipRes.pos === 'fixed',
    `pos=${tipRes.pos} len=${tipRes.len}`);

  // 7. Nav dots: click one, expect a scroll to that module.
  await ev(`document.querySelectorAll('.nav-dot')[4].click(); true`);
  await sleep(3500);
  const navRes = await ev(`(function(){
    const m = document.getElementById('module-5');
    return { top: Math.round(m.getBoundingClientRect().top), y: Math.round(window.scrollY) };
  })()`);
  check('nav: clicking a dot scrolls to its module', Math.abs(navRes.top) < 140, JSON.stringify(navRes));

  // 8. No runtime errors anywhere.
  check('no runtime JS errors', errors.length === 0, errors.slice(0, 3).join(' | '));

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  await browser.send('Target.closeTarget', { targetId });
  child.kill();
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error('FAIL', e); child.kill(); process.exit(1); });
