#!/usr/bin/env node
/**
 * Screenshot the built course with Chrome via the DevTools Protocol.
 * Usage: node shoot.js <index.html> <outDir> [modules...]
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const os = require('node:os');

const CHROME = process.env.CHROME_BIN
  || path.join(os.homedir(), '.cache/ms-playwright/chromium-1248/chrome-linux64/chrome');
const PORT = 9333;

const indexPath = path.resolve(process.argv[2] || 'index.html');
const outDir = path.resolve(process.argv[3] || '/tmp/opencode/course-shots');
const modules = process.argv.slice(4);
fs.mkdirSync(outDir, { recursive: true });

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-profile-'));
const child = spawn(CHROME, [
  '--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars',
  '--disable-dev-shm-usage', '--force-device-scale-factor=1',
  `--remote-debugging-port=${PORT}`, `--user-data-dir=${userDataDir}`,
  '--window-size=1440,1000', 'about:blank',
], { stdio: ['ignore', 'pipe', 'pipe'] });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getJSON(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
}

async function waitForDevtools() {
  for (let i = 0; i < 100; i++) {
    try { return await getJSON(`http://127.0.0.1:${PORT}/json/version`); }
    catch { await sleep(150); }
  }
  throw new Error('devtools never came up');
}

class CDP {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.events = []; }
  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    const c = new CDP(ws);
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && c.pending.has(msg.id)) {
        const { resolve, reject } = c.pending.get(msg.id);
        c.pending.delete(msg.id);
        msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
      } else if (msg.method) c.events.push(msg);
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

(async () => {
  const version = await waitForDevtools();
  const browser = await CDP.connect(version.webSocketDebuggerUrl);
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });

  await browser.send('Page.enable', {}, sessionId);
  await browser.send('Runtime.enable', {}, sessionId);
  await browser.send('Emulation.setDeviceMetricsOverride',
    { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false }, sessionId);

  const fileUrl = 'file://' + indexPath;
  await browser.send('Page.navigate', { url: fileUrl }, sessionId);
  await sleep(2500);

  const evalJs = async (expr) => {
    const r = await browser.send('Runtime.evaluate', { expression: expr, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
    return r.result.value;
  };

  const diag = await evalJs(`JSON.stringify({
    h: document.documentElement.scrollHeight,
    w: document.documentElement.scrollWidth,
    mods: [...document.querySelectorAll('.module')].map(m => ({id: m.id, top: m.offsetTop, h: m.offsetHeight})),
    terms: document.querySelectorAll('.term').length,
    chats: document.querySelectorAll('.chat-window').length,
    flows: document.querySelectorAll('.flow-animation').length,
    archs: document.querySelectorAll('.arch-diagram').length,
    bugs: document.querySelectorAll('.bug-challenge').length,
    quizzes: document.querySelectorAll('.quiz-container').length,
    visible: document.querySelectorAll('.animate-in.visible').length,
    total: document.querySelectorAll('.animate-in').length,
    errs: window.__errs || []
  })`);
  console.log('DIAG', diag);

  // Force the reveal + disable smooth scroll, then shoot each module.
  await evalJs(`document.documentElement.style.scrollBehavior='auto';
    document.querySelectorAll('.animate-in').forEach(e=>e.classList.add('visible')); true`);

  const targets = modules.length ? modules : ['top'].concat((JSON.parse(diag).mods).map((m) => m.id));
  for (const t of targets) {
    let y = 0;
    if (t !== 'top') {
      // A target starting with "." or "#" is treated as a CSS selector.
      // "text=..." scrolls to the first element whose text contains the string.
      if (t.startsWith('text=')) {
        const needle = t.slice(5).replace(/'/g, "\\'");
        y = await evalJs(`(function(){
          const el = [...document.querySelectorAll('h2,h3,p,strong')].find(e => e.textContent.includes('${needle}'));
          if (!el) return 0;
          const sec = el.closest('section') || el;
          return sec.getBoundingClientRect().top + window.scrollY;
        })()`);
      } else if (/^[.#]/.test(t)) {
        y = await evalJs(`(function(){const el=document.querySelector('${t.replace(/'/g, "\\'")}');return el?el.getBoundingClientRect().top+window.scrollY:0})()`);
      } else {
        y = await evalJs(`(function(){const el=document.getElementById('${t}');return el?el.offsetTop:0})()`);
      }
    }
    await evalJs(`window.scrollTo(0, ${y}); true`);
    await sleep(900);
    const { data } = await browser.send('Page.captureScreenshot', { format: 'png' }, sessionId);
    const out = path.join(outDir, `${t.replace(/[^\w.-]/g, '_')}.png`);
    fs.writeFileSync(out, Buffer.from(data, 'base64'));
    console.log('shot', out, fs.statSync(out).size);
  }

  await browser.send('Target.closeTarget', { targetId });
  child.kill();
  process.exit(0);
})().catch((e) => { console.error('FAIL', e); child.kill(); process.exit(1); });
