#!/usr/bin/env node
/**
 * 豆包语音播客 (`POST /api/v3/podcast/sse`) — live probe for the one thing
 * the docs do not settle: WHICH voice ids the podcast endpoint synthesizes,
 * and how it reports one it does not.
 *
 * The podcast doc names four podcast-exclusive voices (two series) and then
 * links the general TTS voice list — the 2.0 one. Read-aloud in this
 * extension runs on 3.0 voices, and the doc does not mention 3.0 at all:
 * nothing says whether a 3.0 id (or any 2.0 `uranus` / `ICL_` id) is
 * accepted here, nor whether `speaker_info.speakers` has to be sent. A voice
 * picker cannot ship on a guess, so each case below speaks two short lines
 * with a different pair / request shape and records:
 *
 *   - the terminal event (152 finished / 153 failed / 151 canceled) + code,
 *   - the `speaker` the API ECHOES on each `360` — an id that comes back
 *     different from the one sent was silently substituted,
 *   - the audio bytes and the per-round durations the API reports,
 *   - for a rejected pair, the API's own code + message (→ error mapping).
 *
 * Every case speaks the SAME two lines, so the audio of two cases is
 * comparable (byte length + duration per round). That is a hint, not proof:
 * PLAY THE FILES — a pair that sounds exactly like the control is a silent
 * fallback the event stream does not show.
 *
 * NOT part of `npm test`: it needs a real key and costs ~300 characters.
 *
 *   VOLC_API_KEY=... node scripts/probe-podcast-voices.mjs [--only 0,4,9] [--list]
 *   VOLC_API_KEY=... node scripts/probe-podcast-voices.mjs --pair <hostId>,<guestId> [--no-speakers]
 *   VOLC_API_KEY=... node scripts/probe-podcast-voices.mjs --catalog
 *
 * `--pair` runs one custom pair (a cloned voice id, one the list below lacks)
 * — `--no-speakers` leaves `speaker_info.speakers` out of the request.
 *
 * `--catalog` re-verifies the shipped catalogue — every id in
 * src/shared/podcast-voice-catalog.ts, two per request, in the shape the
 * extension sends — and writes catalog.json in the shape of
 * tests/fixtures/podcast/voice-catalog.json. Run it after editing the
 * catalogue, and commit the file it writes: a test fails an id that was
 * never seen accepted. It imports the catalogue as TypeScript, so it needs
 * Node >= 22.18 (type stripping) like scripts/e2e-tts3-probe.mjs.
 *
 * The key is read from the environment and never printed. Results and one mp3
 * per case land in /tmp/opencode/podcast-voice-probe/.
 *
 * Exit status: 2 = usage (no key, bad arguments); 1 = the control (case 0)
 * did not synthesize — the key / resource id / service activation is the
 * problem, so the other rows mean nothing — or, with `--catalog`, a
 * catalogue id was rejected; 0 = the probe ran. A REJECTED row is a result,
 * not a failure.
 *
 * `PODCAST_PROBE_URL` overrides the endpoint (a local mock — used to test
 * this script itself). Needs Node >= 18 (global fetch).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const ENDPOINT = 'https://openspeech.bytedance.com/api/v3/podcast/sse';
const RESOURCE_ID = 'volc.service_type.10050';
const OUT = '/tmp/opencode/podcast-voice-probe';
/** A whole case: the API streams while it synthesizes; two short lines are seconds. */
const TOTAL_TIMEOUT_MS = 180_000;
/** No bytes at all for this long — the endpoint keep-alives about every 15s. */
const IDLE_TIMEOUT_MS = 60_000;

/** Spoken by every case — the same words, so the audio of two cases is comparable. */
const HOST_LINE = '大家好，欢迎收听今天的节目。';
const GUEST_LINE = '谢谢主持人，我们直接开始吧。';

/** Voice ids, as the docs spell them. */
const V = {
  dayi: 'zh_male_dayixiansheng_v2_saturn_bigtts', // podcast-exclusive ("dayi"), the default host
  mizai: 'zh_female_mizaitongxue_v2_saturn_bigtts', // podcast-exclusive ("mizai", 黑猫侦探社咪仔 series), the default guest
  liufei: 'zh_male_liufei_v2_saturn_bigtts', // 刘飞 — podcast-exclusive (刘飞和潇磊 series)
  xiaolei: 'zh_male_xiaolei_v2_saturn_bigtts', // 潇磊 — podcast-exclusive (刘飞和潇磊 series)
  shenye20: 'zh_male_shenyeboke_uranus_bigtts', // 深夜播客 2.0 — the general 2.0 list
  zhixing20: 'zh_female_zhixingnv_uranus_bigtts', // 知性女声 2.0
  ruyagongzi20: 'ICL_uranus_zh_male_ruyagongzi_tob', // 儒雅公子 2.0
  zhixingwenwan20: 'ICL_uranus_zh_female_zhixingwenwan_tob', // 知性温婉 2.0
  shenye30: 'multi_male_shenyeboke_v3_uranus_bigtts', // 深夜播客 3.0
  zhixing30: 'multi_female_zhixingnv_v3_uranus_bigtts', // 知性女声 3.0
  readAloud: 'ICL_uranus_female_zh_wumeikeren_tob_v3', // this extension's read-aloud default
  bogus: 'zh_female_not_a_voice_probe',
};

/**
 * `speakers: null` leaves `speaker_info.speakers` out — exactly what
 * background/sw-podcast.ts sends today (`random_order` only).
 */
const CASES = [
  {
    title: 'control: default pair, speakers omitted (= what the extension sends)',
    host: V.dayi,
    guest: V.mizai,
    speakers: null,
  },
  {
    title: 'podcast-exclusive series 2 (刘飞 × 潇磊), speakers omitted',
    host: V.liufei,
    guest: V.xiaolei,
    speakers: null,
  },
  {
    title: '2.0 general voices (深夜播客 × 知性女声), speakers omitted',
    host: V.shenye20,
    guest: V.zhixing20,
    speakers: null,
  },
  { title: '2.0 general voices + speakers', host: V.shenye20, guest: V.zhixing20, speakers: 'pair' },
  {
    title: '2.0 ICL voices (儒雅公子 × 知性温婉) + speakers',
    host: V.ruyagongzi20,
    guest: V.zhixingwenwan20,
    speakers: 'pair',
  },
  {
    title: '3.0 voices (深夜播客 3.0 × 知性女声 3.0) + speakers',
    host: V.shenye30,
    guest: V.zhixing30,
    speakers: 'pair',
  },
  { title: "read-aloud's default voice as host + speakers", host: V.readAloud, guest: V.mizai, speakers: 'pair' },
  {
    title: 'cross-series pair (dayi × 知性女声 2.0), speakers omitted',
    host: V.dayi,
    guest: V.zhixing20,
    speakers: null,
  },
  { title: 'the same voice twice (dayi × dayi) + speakers', host: V.dayi, guest: V.dayi, speakers: 'pair' },
  { title: 'invalid voice id (→ how a rejected voice is reported)', host: V.bogus, guest: V.mizai, speakers: 'pair' },
];

// --- SSE ------------------------------------------------------------------------------------

/**
 * Line-based SSE: `event:` names the event, one or more `data:` lines are
 * joined with `\n`, a blank line dispatches, `:`-lines are keep-alives.
 */
function createSseParser(onEvent) {
  let pending = '';
  let event = '';
  let dataLines = [];
  const dispatch = () => {
    if (dataLines.length > 0) onEvent(event, dataLines.join('\n'));
    event = '';
    dataLines = [];
  };
  const take = (line) => {
    if (line === '') dispatch();
    else if (line.startsWith(':'))
      return; // keep-alive comment
    else if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
  };
  return {
    push(text) {
      pending += text;
      for (;;) {
        const nl = pending.indexOf('\n');
        if (nl === -1) return;
        let line = pending.slice(0, nl);
        pending = pending.slice(nl + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        take(line);
      }
    },
    flush() {
      if (pending) take(pending);
      pending = '';
      dispatch();
    },
  };
}

// --- one case -------------------------------------------------------------------------------

/** POST one pair to the endpoint and describe what came back. Never throws. */
async function runCase(apiKey, url, id, c, { saveMp3 = true } = {}) {
  const nlpTexts = [
    { speaker: c.host, text: HOST_LINE },
    { speaker: c.guest, text: GUEST_LINE },
  ];
  const speakerInfo = { random_order: true };
  if (c.speakers) speakerInfo.speakers = [c.host, c.guest];
  // The body background/sw-podcast.ts builds, with `action: 3` (synthesize
  // the script that is sent — the API must not re-summarize).
  const body = {
    action: 3,
    nlp_texts: nlpTexts,
    use_head_music: false,
    use_tail_music: false,
    speaker_info: speakerInfo,
    audio_config: { format: 'mp3', sample_rate: 24000, speech_rate: 0 },
  };

  const rec = {
    id,
    title: c.title,
    requested: { host: c.host, guest: c.guest },
    speakersSent: speakerInfo.speakers ?? null,
    httpStatus: null,
    contentType: null,
    events: [],
    terminal: null,
    code: null,
    message: null,
    reqid: null,
    rounds: [],
    audioBytes: 0,
    audioChunks: 0,
    usage: null,
    error: null,
    mp3: null,
    ms: 0,
  };
  /** The voice asked for each line — a round is matched by the text the API echoes. */
  const askedByText = new Map([
    [HOST_LINE, c.host],
    [GUEST_LINE, c.guest],
  ]);
  const chunks = [];
  let finished = false;
  let rawHead = '';

  const handle = (ev, data) => {
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      rec.events.push(`${ev}(non-JSON)`);
      return;
    }
    rec.events.push(ev);
    const payload = msg.payload ?? {};
    switch (ev) {
      case '360': {
        const byIndex = nlpTexts[Number(payload.round_id)];
        const asked = askedByText.get(String(payload.text ?? '')) ?? byIndex?.speaker ?? '(unmatched)';
        rec.rounds.push({
          roundId: Number(payload.round_id ?? rec.rounds.length),
          asked,
          echoed: String(payload.speaker ?? ''),
          bytes: 0,
          duration: null,
          isError: Boolean(payload.is_error),
        });
        return;
      }
      case '361': {
        if (typeof msg.data !== 'string' || !msg.data) return;
        const chunk = Buffer.from(msg.data, 'base64');
        chunks.push(chunk);
        rec.audioChunks++;
        rec.audioBytes += chunk.length;
        const round = rec.rounds[rec.rounds.length - 1];
        if (round) round.bytes += chunk.length;
        return;
      }
      case '362': {
        const round = rec.rounds[rec.rounds.length - 1];
        if (round) {
          if (typeof payload.audio_duration === 'number') round.duration = payload.audio_duration;
          round.isError ||= Boolean(payload.is_error);
        }
        return;
      }
      case '154':
        rec.usage = payload.usage ?? rec.usage;
        return;
      case '152':
      case '153':
      case '151':
        finished = true;
        rec.terminal = ev;
        rec.code = msg.code ?? null;
        rec.message = msg.message ?? null;
        rec.reqid = msg.reqid ?? null;
        return;
      default:
        return; // 150 session started, 363 podcast end
    }
  };

  const started = Date.now();
  const abort = new AbortController();
  let idle;
  const arm = () => {
    clearTimeout(idle);
    idle = setTimeout(() => abort.abort(new Error(`no bytes for ${IDLE_TIMEOUT_MS / 1000}s`)), IDLE_TIMEOUT_MS);
  };
  const total = setTimeout(
    () => abort.abort(new Error(`over the ${TOTAL_TIMEOUT_MS / 1000}s limit`)),
    TOTAL_TIMEOUT_MS
  );

  try {
    // Armed before the request goes out: a connection that never answers is
    // as silent as one that stops mid-stream.
    arm();
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'x-api-key': apiKey,
        'x-api-resource-id': RESOURCE_ID,
      },
      body: JSON.stringify(body),
      signal: abort.signal,
    });
    rec.httpStatus = response.status;
    rec.contentType = response.headers.get('content-type');
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      rec.error = `HTTP ${response.status}: ${detail.slice(0, 300)}`;
      return rec;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const parser = createSseParser(handle);
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      arm();
      const text = decoder.decode(value, { stream: true });
      // What came back when it was not an event stream (a JSON body, a HTML
      // error page) — the first bytes say more than "no terminal event".
      rawHead ||= text.slice(0, 200);
      parser.push(text);
      if (finished) {
        // The session is over; the stream may stay open — the worker does the same.
        await reader.cancel().catch(() => {});
        break;
      }
    }
    if (!finished) parser.push(decoder.decode());
    parser.flush();
    if (!finished) rec.error = `stream ended before a terminal event${rawHead ? ` (first bytes: ${rawHead})` : ''}`;
  } catch (e) {
    rec.error = abort.signal.aborted ? String(abort.signal.reason?.message ?? abort.signal.reason) : e.message;
  } finally {
    clearTimeout(idle);
    clearTimeout(total);
  }
  rec.ms = Date.now() - started;

  if (saveMp3 && rec.audioBytes > 0) {
    rec.mp3 = `${OUT}/${String(id).padStart(2, '0')}-${slug(c.title)}.mp3`;
    writeFileSync(rec.mp3, Buffer.concat(chunks));
  }
  return rec;
}

function slug(s) {
  return (
    s
      .split(':')[0]
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 40) || 'case'
  );
}

/** Did the session end the way a podcast player needs it to? */
function verdict(rec) {
  if (rec.error) return 'ERROR';
  if (rec.terminal === '152' && (rec.code === 20000000 || rec.code === 0)) return 'OK';
  return 'REJECTED';
}

/** Rounds whose echoed speaker is not the one that was asked for. */
function substitutions(rec) {
  return rec.rounds.filter((r) => r.echoed && r.echoed !== r.asked);
}

/** Per round: decoded bytes + the duration the API reported. */
function fingerprint(rec) {
  return JSON.stringify(rec.rounds.map((r) => [r.bytes, r.duration]));
}

const pad = (s, n) => String(s).padEnd(n);
/** Width of the columns before `terminal` — where a detail line is indented to. */
const INDENT = 13;

function print(rec) {
  const rounds = rec.rounds.length;
  const seconds = rec.rounds.reduce((sum, r) => sum + (r.duration ?? 0), 0);
  const swapped = substitutions(rec);
  const echoed = rounds === 0 ? '-' : swapped.length === 0 ? 'yes' : `NO → ${swapped.map((r) => r.echoed).join(', ')}`;
  console.log(
    `${pad(rec.id, 3)}${pad(verdict(rec), 10)}${pad(rec.terminal ?? '-', 10)}${pad(rec.code ?? '-', 11)}${pad(
      `${rounds}/2`,
      10
    )}${pad(seconds ? `${seconds.toFixed(2)}s` : '-', 10)}${pad(rec.audioBytes, 10)}${echoed}`
  );
  const why = rec.error ?? (verdict(rec) === 'OK' ? '' : rec.message);
  if (why) console.log(`${' '.repeat(INDENT)}${why}${rec.reqid ? ` (reqid ${rec.reqid})` : ''}`);
}

/**
 * The cases to run, each with the id it reports and saves under. `custom` is
 * a `--pair` run: one case, id 0, and NOT a control.
 */
function selectCases(args) {
  const at = (flag) => {
    const i = args.indexOf(flag);
    return i === -1 ? undefined : args[i + 1];
  };
  const pair = at('--pair');
  if (pair) {
    const [host, guest] = pair.split(',').map((s) => s?.trim());
    if (!host || !guest) {
      console.error('--pair takes two comma-separated voice ids');
      process.exit(2);
    }
    const speakers = args.includes('--no-speakers') ? null : 'pair';
    return { custom: true, runs: [{ id: 0, c: { title: 'custom pair', host, guest, speakers } }] };
  }
  let runs = CASES.map((c, id) => ({ id, c }));
  const only = at('--only');
  if (only) {
    const keep = new Set(only.split(',').map(Number));
    runs = runs.filter((r) => keep.has(r.id));
  }
  return { custom: false, runs };
}

// --- the shipped catalogue -------------------------------------------------------------------

/**
 * Every catalogue id, two per request. A rejected pair says nothing about
 * which half is at fault, so each half is then retried next to a default
 * voice. Returns the accepted / rejected / substituted ids.
 */
async function verifyCatalog(apiKey, url) {
  const [{ PODCAST_VOICE_CATALOG }, { PODCAST_DEFAULT_VOICES }] = await Promise.all([
    import(new URL('../src/shared/podcast-voice-catalog.ts', import.meta.url).href),
    import(new URL('../src/shared/podcast-voices.ts', import.meta.url).href),
  ]);
  const ids = PODCAST_VOICE_CATALOG.map((voice) => voice.id);
  const { host: defaultHost, guest: defaultGuest } = PODCAST_DEFAULT_VOICES;

  /** One request; `null` when the pair synthesized, else the API's reason. */
  const attempt = async (host, guest) => {
    const rec = await runCase(
      apiKey,
      url,
      null,
      { title: `${host} × ${guest}`, host, guest, speakers: null },
      { saveMp3: false }
    );
    for (const round of substitutions(rec)) report.substituted[round.asked] = round.echoed;
    if (verdict(rec) === 'OK') return null;
    return rec.error ?? rec.message ?? `event ${rec.terminal}, code ${rec.code}`;
  };

  const report = { accepted: [], rejected: {}, substituted: {}, pairsRejected: [] };
  for (let i = 0; i < ids.length; i += 2) {
    const first = ids[i];
    const second = ids[i + 1] ?? defaultGuest;
    let failed = await attempt(first, second);
    if (failed === null) {
      report.accepted.push(first, second);
      continue;
    }
    report.pairsRejected.push({ host: first, guest: second, reason: failed });
    // Split the pair: each suspect next to a default voice.
    for (const [id, partner, asHost] of [
      [first, first === defaultGuest ? defaultHost : defaultGuest, first !== defaultGuest],
      [second, second === defaultGuest ? defaultHost : defaultGuest, second !== defaultGuest],
    ]) {
      if (report.accepted.includes(id) || id in report.rejected) continue;
      failed = asHost ? await attempt(id, partner) : await attempt(partner, id);
      if (failed === null) report.accepted.push(id);
      else report.rejected[id] = failed;
    }
  }

  const order = new Map(ids.map((id, i) => [id, i]));
  report.accepted = [...new Set(report.accepted)].sort((a, b) => order.get(a) - order.get(b));
  console.log(
    `\ncatalogue: ${ids.length} ids · accepted ${report.accepted.length} · rejected ${Object.keys(report.rejected).length}`
  );
  for (const [id, reason] of Object.entries(report.rejected)) console.log(`  REJECTED ${id}\n           ${reason}`);
  for (const [asked, echoed] of Object.entries(report.substituted))
    console.log(`  SUBSTITUTED ${asked} → echoed ${echoed}`);
  for (const pair of report.pairsRejected) {
    const both = !pair.reason || (report.accepted.includes(pair.host) && report.accepted.includes(pair.guest));
    if (both) console.log(`  pair refused, each half fine alone: ${pair.host} × ${pair.guest} — ${pair.reason}`);
  }
  writeFileSync(
    `${OUT}/catalog.json`,
    JSON.stringify(
      {
        captured: new Date().toISOString(),
        endpoint: url,
        resourceId: RESOURCE_ID,
        ...report,
      },
      null,
      2
    )
  );
  console.log(`\ncatalogue result: ${OUT}/catalog.json`);
  return Object.keys(report.rejected).length === 0;
}

async function main() {
  const args = process.argv.slice(2);
  const { custom, runs } = selectCases(args);
  if (args.includes('--list')) {
    for (const { id, c } of runs) {
      console.log(`${pad(id, 4)}${c.title}\n     host ${c.host}\n     guest ${c.guest}`);
    }
    return;
  }

  const apiKey = process.env.VOLC_API_KEY;
  if (!apiKey) {
    console.error('VOLC_API_KEY is not set. Example: VOLC_API_KEY=... node scripts/probe-podcast-voices.mjs');
    process.exit(2);
  }
  const url = process.env.PODCAST_PROBE_URL ?? ENDPOINT;
  mkdirSync(OUT, { recursive: true });

  if (args.includes('--catalog')) {
    try {
      process.exit((await verifyCatalog(apiKey, url)) ? 0 : 1);
    } catch (e) {
      console.error(`--catalog could not run: ${e.message}`);
      process.exit(2);
    }
  }

  console.log(`POST ${url}\nresource ${RESOURCE_ID} · ${runs.length} case(s) · "${HOST_LINE}" / "${GUEST_LINE}"\n`);
  console.log(
    `${pad('#', 3)}${pad('verdict', 10)}${pad('terminal', 10)}${pad('code', 11)}${pad('rounds', 10)}${pad(
      'audio',
      10
    )}${pad('bytes', 10)}echoed speaker = asked?`
  );

  // One at a time: the endpoint has a concurrency quota (45000000).
  const results = [];
  for (const { id, c } of runs) {
    const rec = await runCase(apiKey, url, id, c);
    results.push(rec);
    print(rec);
  }

  // The control is case 0 of the built-in list (`--pair` reuses id 0 for its
  // custom pair, `--only` may leave it out). When IT fails, nothing else means
  // anything: the key, the resource id or the service activation is the
  // problem, not the voices — hence the exit status.
  const control = custom ? undefined : results.find((r) => r.id === 0);
  const controlOk = control ? verdict(control) === 'OK' : true;
  if (control && !controlOk) {
    console.log('\nThe control failed — the other rows mean nothing until it passes (key / resource id / activation).');
  }

  // Same words, same size, same durations as the control, for ANOTHER pair of
  // ids: that is what a silent fallback looks like from the outside.
  const controlPrint = control && controlOk ? fingerprint(control) : undefined;
  for (const rec of results) {
    if (rec === control || !controlPrint || fingerprint(rec) !== controlPrint) continue;
    const otherVoices =
      rec.requested.host !== control.requested.host || rec.requested.guest !== control.requested.guest;
    if (otherVoices) {
      console.log(`case ${rec.id}: same size and durations as the control, for other ids — listen to both mp3s.`);
    }
  }

  const ok = results.filter((r) => verdict(r) === 'OK');
  const accepted = [...new Set(ok.flatMap((r) => [r.requested.host, r.requested.guest]))];
  console.log(`\nsynthesized without an error: ${accepted.length} voice id(s)`);
  for (const id of accepted) console.log(`  ${id}`);
  const swapped = results.flatMap((r) => substitutions(r).map((round) => ({ id: r.id, ...round })));
  if (swapped.length > 0) {
    console.log('\nechoed back as ANOTHER id (substituted by the API):');
    for (const r of swapped) console.log(`  case ${r.id}: asked ${r.asked} → echoed ${r.echoed}`);
  }
  writeFileSync(`${OUT}/results.json`, JSON.stringify({ captured: new Date().toISOString(), url, results }, null, 2));
  console.log(`\nresults: ${OUT}/results.json · mp3s: ${OUT}/ — play them before trusting an "OK".`);
  process.exit(controlOk ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
