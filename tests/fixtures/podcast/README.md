# Podcast fixture

What the panel's podcast controller replays — in `tests/panel/podcast-fixture.test.ts`
(through the real controller, in `npm test`) and in `scripts/e2e-podcast.py`
(the real card, controller and MediaSource in a real Chromium, NOT in `npm test`).

Captured 2026-12-04 (thinking deltas merged, see below) with `scripts/record-podcast-fixture.py`.

| file | what it is | provenance |
|------|------------|------------|
| `script.json` | the `podcast-llm` round-trip: the request and every `chunk` / `done` message with its offset (ms) | live (the configured chat model) |
| `meta.json` | the `ai-chat` round-trip for the title / description / emoji | live |
| `audio.json` + `stream.mp3` | the `podcast-audio` round-trip: 211968 bytes of mp3 in ONE file, and where every `audio_chunk` starts and how long it is | stand-in (ffmpeg tone), not an API capture |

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

## The voice catalogue check — `voice-catalog.json`

Not a replay fixture: the RECORD of a live run that vouches for every voice id
in `src/shared/podcast-voice-catalog.ts`, read by
`tests/shared/podcast-voices.test.ts`. Captured 2026-12-05 with

    VOLC_API_KEY=… node scripts/probe-podcast-voices.mjs --catalog

which sends each catalogue id to the podcast endpoint (two per request, in the
shape the extension sends) and writes this file. It is the tool output as it
came: `accepted` is every id that was synthesized, `rejected` the one id of the
vendor's 2.0 list the podcast refused (团子 2.0, left out of the catalogue for
it), `substituted` the ids the API echoed back as a different voice (none).

A test fails a catalogue id that is not in `accepted`, so after editing the
catalogue: run the probe again and commit the file it writes.
