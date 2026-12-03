#!/usr/bin/env node
/**
 * 豆包语音合成大模型 3.0 — live probe for the facts the docs do NOT state but
 * the extension's TTS transport (src/panel/lib/tts/transport.ts) relies on:
 *
 *   1. every `flush`ed batch comes back as ONE standalone mp3
 *      (the per-segment cache and the WebAudio player both depend on it);
 *   2. one socket takes several batches in a row, and still answers after an
 *      idle gap (consecutive segments of one answer share a socket);
 *   3. how a bad API Key is reported — a refused handshake (a browser WebSocket
 *      never shows why) or an `error` event after connecting.
 *
 * It also tells you whether the default voice id is accepted by the API.
 *
 * NOT part of `npm test`: it needs a real key and costs a few short requests.
 *
 *   VOLC_API_KEY=... node scripts/e2e-tts3-probe.mjs [--voice <id>] [--idle 35]
 *
 * The key is read from the environment and never printed. The audio files land
 * in /tmp/opencode/tts3-probe/ — play them to judge the voice and the batch
 * seams. Needs Node >= 22.18 (it imports the constants from src/ as TypeScript).
 *
 * Node's built-in WebSocket cannot set request headers, so the socket probes
 * use the `ws` package from proxy/node_modules (`cd proxy && npm install`).
 */
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const HOST = 'voice.cn-beijing.volces.com';
const OUT = '/tmp/opencode/tts3-probe';
const FLUSHED = 'TTS_STREAM_FINAL_REASON_FLUSHED';
const CLOSED = 'TTS_STREAM_FINAL_REASON_CLOSED';

const BITRATES = { 3: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320], 2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160] };
const SAMPLE_RATES = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

/**
 * Walk the MPEG frame headers of a buffer: proof that it is a complete mp3 in
 * its own right. (A decoder would also play a mid-stream fragment; this would
 * not.) `version`: 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5; `layer`: 1 = Layer III.
 *
 * `junk` counts bytes found BETWEEN frames (a broken stream); `trailing`
 * counts what follows the last complete frame (an ID3v1 tag, a cut-off final
 * frame — harmless).
 */
export function mpegInfo(buf) {
  const info = { id3: false, startsWithHeader: false, frames: 0, seconds: 0, junk: 0, trailing: 0 };
  let pos = 0;
  if (buf.length > 10 && buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) { // "ID3"
    info.id3 = true;
    pos = 10 + (((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) | ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f));
  }
  const headerAt = i => {
    if (i + 4 > buf.length || buf[i] !== 0xff || (buf[i + 1] & 0xe0) !== 0xe0) return null;
    const version = (buf[i + 1] >> 3) & 3;
    const layer = (buf[i + 1] >> 1) & 3;
    const bitrateIdx = buf[i + 2] >> 4;
    const srIdx = (buf[i + 2] >> 2) & 3;
    if (version === 1 || layer === 0 || bitrateIdx === 0 || bitrateIdx === 15 || srIdx === 3) return null;
    const bitrate = BITRATES[version === 3 ? 3 : 2][bitrateIdx] * 1000;
    const sampleRate = SAMPLE_RATES[version][srIdx];
    const samples = layer === 1 ? (version === 3 ? 1152 : 576) : layer === 2 ? 1152 : 384;
    return { frameLen: Math.floor((samples / 8) * bitrate / sampleRate) + ((buf[i + 2] >> 1) & 1), duration: samples / sampleRate };
  };
  info.startsWithHeader = headerAt(pos) !== null;
  let scanned = 0; // bytes looked at since the last complete frame
  while (pos + 4 <= buf.length) {
    const header = headerAt(pos);
    if (!header) { scanned++; pos++; continue; } // no frame here: scan forward one byte
    if (pos + header.frameLen > buf.length) break; // a cut-off final frame
    info.junk += scanned;
    scanned = 0;
    info.frames++;
    info.seconds += header.duration;
    pos += header.frameLen;
  }
  info.trailing = scanned + (pos + 4 > buf.length ? buf.length - pos : 0);
  return info;
}

/** True when the buffer is a complete mp3 file on its own. */
export const isStandaloneMp3 = buf => {
  const m = mpegInfo(buf);
  return m.startsWithHeader && m.frames > 0 && m.junk === 0 && m.trailing < 4096;
};

// ---------------------------------------------------------------------------
// 1. HTTP streaming — plain fetch with the key in a header
// ---------------------------------------------------------------------------
async function httpProbe({ apiKey, voice, initParams, report, note }) {
  console.log('\n== HTTP streaming endpoint ==');
  const url = `https://${HOST}/api/v3/text-to-speech/${encodeURIComponent(voice)}/streaming`;
  const text = '这是一次连通性测试，用来确认语音合成三点零接口可以正常返回音频。';
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Api-Key': apiKey },
    body: JSON.stringify({ ...initParams, text }),
    signal: AbortSignal.timeout(30_000),
  });
  note(`POST …/api/v3/text-to-speech/{voice_id}/streaming → HTTP ${response.status} (${response.headers.get('content-type') ?? 'no content-type'})`);
  const body = await response.text();
  if (!response.ok) {
    note(`error body: ${body.slice(0, 400)}`);
    report(false, 'HTTP: the request was accepted');
    return;
  }
  const events = body.split('\n').filter(Boolean).map(line => JSON.parse(line));
  const error = events.find(e => e.event === 'error');
  if (error) {
    note(`error event: ${JSON.stringify(error.error ?? error)}`);
    report(false, 'HTTP: the request was accepted');
    return;
  }
  note(`events: ${events.map(e => e.event).join(', ')}`);
  const chunks = events.filter(e => e.event === 'audio');
  const audio = Buffer.concat(chunks.map(e => Buffer.from(e.audio, 'base64')));
  const final = events.find(e => e.event === 'final');
  writeFileSync(`${OUT}/http.mp3`, audio);
  const m = mpegInfo(audio);
  note(`audio: ${audio.length} bytes, ${m.frames} MPEG frames ≈ ${m.seconds.toFixed(1)}s`);
  report(chunks.length > 0 && final?.reason === CLOSED, `HTTP: key + model + voice accepted (${chunks.length} audio events, final ${final?.reason})`);
  report(isStandaloneMp3(audio), 'HTTP: the audio is a complete mp3');
}

// ---------------------------------------------------------------------------
// 2 + 3. The socket
// ---------------------------------------------------------------------------
async function socketProbes(WebSocket, { apiKey, voice, initParams, idleSeconds, report, note }) {
  const url = `wss://${HOST}/api/v3/text-to-speech/${encodeURIComponent(voice)}/streaming-input`;

  /** Open a socket. Resolves with an event reader, or rejects with why the handshake was refused. */
  const connect = headers => new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers, handshakeTimeout: 15_000 });
    const queue = [];
    const waiters = [];
    const next = what => {
      const event = queue.length ? Promise.resolve(queue.shift()) : new Promise((res, rej) => waiters.push({ resolve: res, reject: rej }));
      return Promise.race([
        event,
        new Promise((_, rej) => setTimeout(() => rej(new Error(`timed out after 30s waiting for ${what}`)), 30_000)),
      ]);
    };
    ws.on('message', data => {
      const event = JSON.parse(String(data));
      const waiter = waiters.shift();
      if (waiter) waiter.resolve(event); else queue.push(event);
    });
    ws.on('close', (code, reason) => {
      for (const waiter of waiters.splice(0)) waiter.reject(new Error(`socket closed (${code}) ${reason}`));
    });
    ws.on('unexpected-response', (_request, res) => reject(new Error(`handshake refused: HTTP ${res.statusCode}`)));
    ws.on('error', err => reject(err));
    ws.on('open', () => resolve({ ws, next }));
  });

  /** One batch: text + flush → everything up to final(FLUSHED). Returns whether it is a standalone mp3. */
  const runBatch = async (io, text, file) => {
    const t0 = Date.now();
    let firstAudioMs = null;
    const chunks = [];
    io.ws.send(JSON.stringify({ event: 'text', content: text }));
    io.ws.send(JSON.stringify({ event: 'flush' }));
    for (;;) {
      const event = await io.next(`batch ${file}`);
      if (event.event === 'audio') {
        chunks.push(Buffer.from(event.audio, 'base64'));
        firstAudioMs ??= Date.now() - t0;
      } else if (event.event === 'error') {
        throw new Error(`error event: ${JSON.stringify(event.error)}`);
      } else if (event.event === 'final' && event.reason === FLUSHED) {
        break;
      } else if (event.event === 'final') {
        throw new Error(`the session ended (${event.reason}) before the batch's final(FLUSHED)`);
      }
    }
    const audio = Buffer.concat(chunks);
    writeFileSync(`${OUT}/${file}`, audio);
    const m = mpegInfo(audio);
    note(`${file}: ${audio.length} bytes, ${m.frames} MPEG frames ≈ ${m.seconds.toFixed(1)}s, first audio after ${firstAudioMs} ms, ${chunks.length} chunks`);
    return isStandaloneMp3(audio);
  };

  console.log('\n== WebSocket: one session, several batches ==');
  let io;
  try {
    io = await connect({ 'X-Api-Key': apiKey });
  } catch (e) {
    report(false, `socket: handshake failed — ${e.message}`);
    return;
  }
  const t0 = Date.now();
  io.ws.send(JSON.stringify({ event: 'init', ...initParams }));
  const first = await io.next('ready').catch(e => ({ event: 'error', error: { message: e.message } }));
  if (first.event !== 'ready') {
    note(`expected ready, got: ${JSON.stringify(first)}`);
    report(false, 'socket: the session reached ready');
    io.ws.close();
    return;
  }
  report(true, `socket: ready after ${Date.now() - t0} ms (session ${first.session_id ?? '-'})`);

  try {
    const a = await runBatch(io, '合成语音三点零的第一批文本，用来检查每一批是否都是一个独立的音频文件。', 'batch1.mp3');
    const b = await runBatch(io, '这是同一连接上的第二批文本。', 'batch2.mp3');
    report(a && b, 'each flushed batch is ONE standalone mp3 (a frame header at byte 0, frames parse to the end)');
    report(true, 'one socket took two batches in a row');

    if (idleSeconds > 0) {
      console.log(`\n(idle for ${idleSeconds}s on the same socket…)`);
      await new Promise(resolve => setTimeout(resolve, idleSeconds * 1000));
      const c = await runBatch(io, '空闲一段时间之后，这是同一连接上的第三批文本。', 'batch3.mp3');
      report(c, `the session still answered after ${idleSeconds}s idle`);
    }
    io.ws.send(JSON.stringify({ event: 'close' }));
    const last = await io.next('final(CLOSED)').catch(e => ({ event: 'error', reason: e.message }));
    report(last.event === 'final' && last.reason === CLOSED, `close was answered with final(${last.reason ?? last.event})`);
  } catch (e) {
    report(false, `socket batch: ${e.message}`);
  }
  io.ws.close();

  console.log('\n== WebSocket: a bad API Key ==');
  try {
    const bad = await connect({ 'X-Api-Key': 'invalid-key-probe' });
    const event = await bad.next('an event after connecting with a bad key').catch(e => ({ event: 'error', error: { message: e.message } }));
    note(`connected, then: ${JSON.stringify(event)}`);
    report(true, 'a bad key is reported as an event after connecting (the extension maps its code)');
    bad.ws.close();
  } catch (e) {
    note(`${e.message}`);
    report(true, 'a bad key refuses the handshake — a browser would only see "connection failed", so the extension falls back to HTTP, where the reason is readable');
  }
}

// ---------------------------------------------------------------------------
async function main() {
  const apiKey = process.env.VOLC_API_KEY;
  if (!apiKey) {
    console.error('VOLC_API_KEY is not set. Example: VOLC_API_KEY=... node scripts/e2e-tts3-probe.mjs');
    process.exit(2);
  }
  const { DEFAULT_TTS_VOICE, TTS_MODEL_ID, TTS_AUDIO_PARAMS } = await import('../src/shared/tts-params.ts');
  const args = process.argv.slice(2);
  const arg = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };
  const voice = arg('--voice', DEFAULT_TTS_VOICE);
  const idleSeconds = Number(arg('--idle', '0'));
  const initParams = {
    model_id: TTS_MODEL_ID,
    language_code: 'zh',
    output_format: {
      format: TTS_AUDIO_PARAMS.format,
      sample_rate: TTS_AUDIO_PARAMS.sampleRate,
      bit_rate: TTS_AUDIO_PARAMS.bitRate,
    },
    text_normalization: true,
    enable_markdown_filter: false,
  };

  const results = [];
  const report = (ok, line) => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${line}`); };
  const note = line => console.log(`      ${line}`);
  const ctx = { apiKey, voice, initParams, idleSeconds, report, note };

  mkdirSync(OUT, { recursive: true });
  console.log(`voice ${voice}\nmodel ${TTS_MODEL_ID}\nidle ${idleSeconds}s`);
  try {
    await httpProbe(ctx);
  } catch (e) {
    report(false, `HTTP: ${e.message}`);
  }
  try {
    const WebSocket = createRequire(new URL('../proxy/package.json', import.meta.url))('ws');
    await socketProbes(WebSocket, ctx);
  } catch (e) {
    if (e.code === 'MODULE_NOT_FOUND') console.log('\n(socket probes skipped: `ws` not found — cd proxy && npm install)');
    else report(false, `socket: ${e.message}`);
  }

  const failed = results.filter(ok => !ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed. Audio files: ${OUT}/`);
  process.exit(failed ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
