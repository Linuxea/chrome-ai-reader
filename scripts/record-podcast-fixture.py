#!/usr/bin/env python3
"""Record the podcast fixture (tests/fixtures/podcast/) — what the panel's
podcast controller replays in tests and in e2e-podcast.py.

NOT part of `npm test`. Loads the built dist/ as an unpacked extension in a
headless Chromium (throw-away profile), seeds the two keys from the
environment (never printed, never written anywhere) and drives the three port
round-trips the controller makes, exactly as it makes them:

  podcast-llm    → the script (JSON)                 → script.json
  podcast-audio  → the synthesized mp3 event stream  → audio.json + stream.mp3
  ai-chat        → title / description / emoji       → meta.json

Every message is written down with its offset from the request (ms). The
audio is ONE continuous mp3: the bytes of every `audio_chunk` go into
stream.mp3 in order, and audio.json records where each chunk starts and how
long it is — the replay side slices the file back into the same chunks.

  VOLC_API_KEY=… DEEPSEEK_API_KEY=… python scripts/record-podcast-fixture.py
  DEEPSEEK_API_KEY=… python scripts/record-podcast-fixture.py --standin-audio   # no speech key at hand

--standin-audio skips the speech API: script and title are still recorded
live, the audio is synthesized locally by ffmpeg (a tone per speaker) and
cut into chunks the way the worker relays them. audio.json then says
`"provenance": "stand-in"` — re-run without the flag to replace it with a
real capture.

The fixture stays small on purpose: the script port is asked for THREE rounds
(it takes the caller's prompt) on a short passage. The wire shape is the same
for three rounds as for twenty-five.

Environment: (PODCAST_DIST / PODCAST_CHROME / PODCAST_LIB_PATH — see podcast_browser.py)
Options: --out DIR (default tests/fixtures/podcast), --model NAME (default deepseek-flash —
        the setting has no default of its own), --standin-audio
"""
import base64
import datetime
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile

from playwright.sync_api import sync_playwright

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from podcast_browser import PANEL_URL, ROOT, extension_id, launch_extension  # noqa: E402

DEFAULT_OUT = os.path.join(ROOT, 'tests', 'fixtures', 'podcast')
OUT = DEFAULT_OUT
STANDIN = '--standin-audio' in sys.argv
MODEL = sys.argv[sys.argv.index('--model') + 1] if '--model' in sys.argv else 'deepseek-flash'  # has no default in settings
if '--out' in sys.argv:
    OUT = os.path.abspath(sys.argv[sys.argv.index('--out') + 1])

# --- what is asked for -----------------------------------------------------------

PASSAGE = (
    '瑞利散射：太阳光进入大气层后，会被空气分子向四面八方散射。波长较短的蓝光被散射的程度大约是红光的五倍以上，'
    '所以当我们仰望天空时，看到的是被散射到各地的蓝光。日出日落时阳光斜穿过更厚的大气层，蓝光在途中已被散射殆尽，'
    '剩下的红光和橙光才染红了天边。'
)

# The recorder's own script prompt (the port takes the caller's): three
# rounds keep the fixture small. The panel sends prompts.ts `podcast.system`.
SCRIPT_PROMPT = (
    '你是一位播客制作人。请把下面给出的材料改写成一期简短的双人对谈脚本，正好 3 轮：'
    'A 是主持人（好奇、提问、引导），B 是嘉宾（讲解、给例子）。每轮 40 到 60 个汉字，口语化，忠实材料，不要编造数据。'
    '只返回一个 JSON 对象，不要代码块，不要任何解释，格式：'
    '{"rounds":[{"speaker":"A","text":"…"},{"speaker":"B","text":"…"},{"speaker":"A","text":"…"}]}\n\n材料：\n' + PASSAGE
)

# Copied from panel/lib/podcast-controller.ts (the script's A/B → voice ids).
SPEAKER_MAP = {
    'A': 'zh_male_dayixiansheng_v2_saturn_bigtts',
    'B': 'zh_female_mizaitongxue_v2_saturn_bigtts',
}
DEFAULT_SPEAKER = SPEAKER_MAP['B']


def meta_prompt():
    """prompts.ts `podcast.meta`, verbatim — the recorder must not drift from the panel."""
    src = open(os.path.join(ROOT, 'src', 'shared', 'prompts.ts'), encoding='utf-8').read()
    m = re.search(r"'podcast\.meta':\s*'((?:[^'\\]|\\.)*)'", src)
    if not m:
        sys.exit('podcast.meta prompt not found in src/shared/prompts.ts')
    return m.group(1).replace("\\'", "'")


# --- inside the extension page ----------------------------------------------------

SEED = """async ({ deepseek, volc, model }) => {
  await chrome.storage.local.set({ apiKey: deepseek, ...(volc ? { speechApiKey: volc } : {}) });
  await chrome.storage.sync.set({ language: 'zh', provider: 'openai', apiBase: 'https://api.deepseek.com', webSearch: false,
                                  ...(model ? { modelName: model } : {}) });
  return navigator.userAgent;
}"""

# One port round-trip, recorded: every message with its offset from the request.
# `done` ends it. An `error` may be the runner's own automatic retry (it posts
# `error`, then `retry`, then streams the same request again) — so an `error`
# only ends the round-trip when nothing follows it.
ROUNDTRIP = """async ({ name, request, timeoutMs }) => {
  const port = chrome.runtime.connect({ name });
  const t0 = performance.now();
  const messages = [];
  let finish;
  const ended = new Promise(resolve => { finish = resolve; });
  let errorTimer = null;
  port.onMessage.addListener(msg => {
    const rec = { t: Math.round(performance.now() - t0) };
    if (msg && msg.type === 'audio_chunk' && typeof msg.data === 'string') rec.audio = msg.data;
    rec.msg = msg;
    messages.push(rec);
    if (msg && msg.type === 'done') finish('terminal');
    else if (msg && msg.type === 'retry') { if (errorTimer) clearTimeout(errorTimer); }
    else if (msg && msg.type === 'error') errorTimer = setTimeout(() => finish('error'), 2500);
  });
  port.onDisconnect.addListener(() => finish('disconnect'));
  port.postMessage(request);
  const outcome = await Promise.race([ended, new Promise(r => setTimeout(() => r('timeout'), timeoutMs))]);
  const elapsedMs = Math.round(performance.now() - t0);
  try { port.disconnect(); } catch (e) {}
  return { outcome, elapsedMs, messages, request };
}"""


def now_iso():
    return datetime.datetime.now(datetime.timezone.utc).astimezone().isoformat(timespec='seconds')


def compact_thinking(messages):
    """Runs of consecutive `thinking` deltas → one record (first offset, joined
    text). The podcast controller never reads them; kept for shape, dropped
    for bulk — the same trim the web-search fixture got."""
    out = []
    for m in messages:
        prev = out[-1] if out else None
        if m['msg'].get('type') == 'thinking' and prev and prev['msg'].get('type') == 'thinking':
            prev['msg']['content'] = (prev['msg'].get('content') or '') + (m['msg'].get('content') or '')
        else:
            out.append(m)
    return out


def parse_rounds(text):
    """The script JSON out of the model's answer (fences and prose tolerated)."""
    m = re.search(r'\{[\s\S]*\}', text)
    if not m:
        sys.exit('no JSON object in the script answer:\n' + text[:500])
    try:
        obj = json.loads(m.group(0))
    except json.JSONDecodeError as e:
        sys.exit(f'script JSON does not parse ({e}):\n' + text[:500])
    rounds = obj.get('rounds')
    if not isinstance(rounds, list) or not rounds:
        sys.exit('script JSON has no rounds:\n' + text[:500])
    return [{'speaker': str(r.get('speaker', '')).upper(), 'text': str(r.get('text', ''))} for r in rounds]


def standin_audio(rounds, request):
    """A local stand-in for the speech API's stream: one continuous mp3, a tone
    per speaker, cut into chunks and framed by the events the worker relays."""
    if not shutil.which('ffmpeg'):
        sys.exit('--standin-audio needs ffmpeg (with libmp3lame) on PATH')
    pieces, durations = [], []
    with tempfile.TemporaryDirectory() as tmp:
        for i, r in enumerate(rounds):
            dur = round(max(6.0, 0.22 * len(r['text'])) + 0.35, 2)
            freq = 330 if r['speaker'] == 'A' else 520
            path = os.path.join(tmp, f'r{i}.mp3')
            subprocess.run(
                ['ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi',
                 '-i', f'sine=frequency={freq}:sample_rate=24000:duration={dur}', '-ac', '1',
                 '-codec:a', 'libmp3lame', '-b:a', '48k', '-write_xing', '0', '-id3v2_version', '0', path],
                check=True)
            pieces.append(open(path, 'rb').read())
            durations.append(dur)
    data = b''.join(pieces)

    # The worker's relay order per round (background/sw-podcast.ts):
    # round_start → audio_chunk* → round_end; `done` after the last one.
    CHUNK = 8192          # bytes per chunk — a guess at the API's granularity, see README
    SPEED = 4.0           # the stand-in "synthesizes" at 4× real time (a synthetic schedule)
    events, offset, start = [], 0, 0.0
    for i, r in enumerate(rounds):
        lo = sum(len(p) for p in pieces[:i])
        hi = lo + len(pieces[i])
        events.append({'t': int(start * 1000 / SPEED), 'msg': {'type': 'round_start', 'idx': i, 'speaker': request[i]['speaker']}})
        pos = lo
        n = 0
        while pos < hi:
            end = min(hi, pos + CHUNK)
            events.append({'t': int((start + (pos - lo) / len(pieces[i]) * durations[i]) * 1000 / SPEED),
                           'type': 'audio_chunk', 'offset': pos, 'length': end - pos})
            pos = end
            n += 1
        start += durations[i]
        events.append({'t': int(start * 1000 / SPEED),
                       'msg': {'type': 'round_end', 'audioDuration': durations[i],
                               'startTime': round(start - durations[i], 3), 'endTime': round(start, 3)}})
    events.append({'t': int(start * 1000 / SPEED) + 40, 'msg': {'type': 'done'}})
    return data, events


def main():
    deepseek = os.environ.get('DEEPSEEK_API_KEY')
    volc = os.environ.get('VOLC_API_KEY')
    if not deepseek:
        sys.exit('missing DEEPSEEK_API_KEY')
    if not volc and not STANDIN:
        sys.exit('missing VOLC_API_KEY (or pass --standin-audio)')

    os.makedirs(OUT, exist_ok=True)
    profile = tempfile.mkdtemp(prefix='podcast-rec-')
    captured = now_iso()
    try:
        with sync_playwright() as p:
            ctx = launch_extension(p, profile)
            try:
                ext_id = extension_id(ctx)
                page = ctx.new_page()
                page.goto(PANEL_URL.format(ext_id=ext_id))
                page.wait_for_load_state('networkidle')
                ua = page.evaluate(SEED, {'deepseek': deepseek, 'volc': volc, 'model': MODEL})

                # 1. the script
                print('podcast-llm …', flush=True)
                script = page.evaluate(ROUNDTRIP, {'name': 'podcast-llm',
                                                   'request': {'type': 'generate', 'prompt': SCRIPT_PROMPT, 'text': PASSAGE},
                                                   'timeoutMs': 120_000})
                full = ''.join(m['msg'].get('content', '') for m in script['messages'] if m['msg'].get('type') == 'chunk')
                kinds = [m['msg'].get('type') for m in script['messages']]
                print(f"  {script['outcome']} in {script['elapsedMs']} ms — {len(kinds)} messages {sorted(set(kinds))}", flush=True)
                if script['outcome'] != 'terminal' or kinds[-1] != 'done':
                    sys.exit('the script round-trip failed: ' + json.dumps(script['messages'][-1], ensure_ascii=False)[:400])
                rounds = parse_rounds(full)
                print(f"  {len(rounds)} rounds: " + ' | '.join(f"{r['speaker']} {len(r['text'])}字" for r in rounds), flush=True)
                script['messages'] = compact_thinking(script['messages'])
                with open(os.path.join(OUT, 'script.json'), 'w', encoding='utf-8') as f:
                    json.dump({'captured': captured, 'userAgent': ua, 'provenance': 'live', **script}, f, ensure_ascii=False, indent=1)

                # 2. the audio
                nlp = [{'speaker': SPEAKER_MAP.get(r['speaker'], DEFAULT_SPEAKER), 'text': r['text']} for r in rounds]
                audio_request = {'type': 'generate', 'nlpTexts': nlp,
                                 'audioConfig': {'format': 'mp3', 'sample_rate': 24000, 'speech_rate': 0}}
                if STANDIN:
                    print('podcast-audio … stand-in (ffmpeg)', flush=True)
                    data, events = standin_audio(rounds, nlp)
                    audio = {'outcome': 'stand-in', 'elapsedMs': events[-1]['t'], 'provenance': 'stand-in'}
                else:
                    print('podcast-audio … (the API synthesizes the whole programme)', flush=True)
                    audio = page.evaluate(ROUNDTRIP, {'name': 'podcast-audio', 'request': audio_request, 'timeoutMs': 600_000})
                    kinds = [m['msg'].get('type') for m in audio['messages']]
                    print(f"  {audio['outcome']} in {audio['elapsedMs']} ms — {len(kinds)} messages {sorted(set(kinds))}", flush=True)
                    if audio['outcome'] != 'terminal' or kinds[-1] != 'done':
                        sys.exit('the audio round-trip failed: ' + json.dumps(audio['messages'][-1], ensure_ascii=False)[:400])
                    data, events = b'', []
                    for m in audio['messages']:
                        if 'audio' in m:
                            raw = base64.b64decode(m.pop('audio'))
                            events.append({'t': m['t'], 'type': 'audio_chunk', 'offset': len(data), 'length': len(raw)})
                            data += raw
                        else:
                            events.append({'t': m['t'], 'msg': m['msg']})
                    audio['provenance'] = 'live'
                with open(os.path.join(OUT, 'stream.mp3'), 'wb') as f:
                    f.write(data)
                with open(os.path.join(OUT, 'audio.json'), 'w', encoding='utf-8') as f:
                    json.dump({'captured': captured, 'userAgent': ua, 'request': audio_request,
                               'mp3': 'stream.mp3', 'bytes': len(data), 'events': events, **audio}, f, ensure_ascii=False, indent=1)
                print(f"  {len(data)} bytes, {sum(1 for e in events if e.get('type') == 'audio_chunk')} chunks, "
                      f"{sum(1 for e in events if e.get('msg', {}).get('type') == 'round_end')} rounds", flush=True)

                # 3. title / description / emoji
                print('ai-chat (metadata) …', flush=True)
                meta = page.evaluate(ROUNDTRIP, {'name': 'ai-chat', 'timeoutMs': 120_000, 'request': {
                    'type': 'chat',
                    'messages': [{'role': 'system', 'content': meta_prompt()}, {'role': 'user', 'content': full[:4000]}],
                    'response_format': {'type': 'json_object'},
                }})
                kinds = [m['msg'].get('type') for m in meta['messages']]
                print(f"  {meta['outcome']} in {meta['elapsedMs']} ms — {kinds}", flush=True)
                if meta['outcome'] != 'terminal' or kinds[-1] != 'done':
                    sys.exit('the metadata round-trip failed: ' + json.dumps(meta['messages'][-1], ensure_ascii=False)[:400])
                meta['messages'] = compact_thinking(meta['messages'])
                with open(os.path.join(OUT, 'meta.json'), 'w', encoding='utf-8') as f:
                    json.dump({'captured': captured, 'userAgent': ua, 'provenance': 'live', **meta}, f, ensure_ascii=False, indent=1)
                ctx.close()
            finally:
                pass
    finally:
        shutil.rmtree(profile, ignore_errors=True)

    with open(os.path.join(OUT, 'README.md'), 'w', encoding='utf-8') as f:
        f.write(README.format(captured=captured, audio_provenance='stand-in (ffmpeg tone), not an API capture' if STANDIN else 'captured live from the speech API',
                              bytes=len(data)))
    print(f'→ {OUT}')
    print(json.dumps({'rounds': rounds, 'meta': ''.join(m['msg'].get('content', '') for m in meta['messages'])[:300]}, ensure_ascii=False, indent=1))


README = """# Podcast fixture

What the panel's podcast controller replays — in `tests/panel/podcast-fixture.test.ts`
(through the real controller, in `npm test`) and in `scripts/e2e-podcast.py`
(the real card, controller and MediaSource in a real Chromium, NOT in `npm test`).

Captured {captured} with `scripts/record-podcast-fixture.py`.

| file | what it is | provenance |
|------|------------|------------|
| `script.json` | the `podcast-llm` round-trip: the request and every `chunk` / `done` message with its offset (ms) | live (the configured chat model) |
| `meta.json` | the `ai-chat` round-trip for the title / description / emoji | live |
| `audio.json` + `stream.mp3` | the `podcast-audio` round-trip: {bytes} bytes of mp3 in ONE file, and where every `audio_chunk` starts and how long it is | {audio_provenance} |

The audio stand-in, when that is what `audio.json` says (`"provenance": "stand-in"`),
is a tone per speaker cut into 8 KiB chunks on a synthetic schedule — it exercises
the panel's byte path (queue → SourceBuffer → playback) but proves nothing about
the speech API's chunking or timing. Re-record without `--standin-audio` to
replace it:

    VOLC_API_KEY=… DEEPSEEK_API_KEY=… python scripts/record-podcast-fixture.py

The script has three rounds on purpose (the port takes the caller's prompt): the
wire shape is the same for three rounds as for twenty-five.

Runs of consecutive `thinking` deltas are merged into one record: the podcast
controller never reads them, and they were 90 % of the captured bytes (the
web-search fixture got the same trim). `chunk` / `done` / `retry` / `error`
messages are kept one by one, with their offsets.
"""


if __name__ == '__main__':
    main()
