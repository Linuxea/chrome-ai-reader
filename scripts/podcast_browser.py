"""Shared plumbing for the podcast's real-browser scripts (shots-podcast,
record-podcast-fixture, e2e-podcast).

Find a Chromium, load the built dist/ as an unpacked extension in a
throw-away profile, and — where a script needs to read or seed the panel's
state — expose the podcast store on `window` by patching the panel's JS
chunk IN MEMORY (the repo's dist/ is only read).

Environment (all optional):
  PODCAST_DIST        the extension to load (default <repo>/dist)
  PODCAST_CHROME      the Chromium binary (default: newest ~/.cache/ms-playwright/chromium-*)
  PODCAST_LIB_PATH    prepended to LD_LIBRARY_PATH — for a machine without
                      Chromium's system libs (libnss3 …): an extracted
                      root's lib dir
"""
import glob
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DIST = os.environ.get('PODCAST_DIST') or os.path.join(ROOT, 'dist')

BASE_ARGS = ['--no-sandbox', '--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required', '--no-proxy-server']

if os.environ.get('PODCAST_LIB_PATH'):
    os.environ['LD_LIBRARY_PATH'] = os.environ['PODCAST_LIB_PATH'] + (
        ':' + os.environ['LD_LIBRARY_PATH'] if os.environ.get('LD_LIBRARY_PATH') else '')

# The store's initializer as the minifier leaves it: `Xy=create()(e=>({nowPlaying:null,…`
STORE_BINDING = re.compile(r'(\w+)\s*=\s*\w+\(\)\(\s*\w+\s*=>\s*\(\{\s*nowPlaying\s*:\s*null')


def find_chrome():
    if os.environ.get('PODCAST_CHROME'):
        return os.environ['PODCAST_CHROME']
    found = glob.glob(os.path.expanduser('~/.cache/ms-playwright/chromium-*/chrome-linux64/chrome'))
    return sorted(found, key=lambda p: [int(x) for x in re.findall(r'chromium-(\d+)', p) or [0]])[-1] if found else None


def launch_extension(p, profile, extra_args=()):
    """A persistent context (extensions need one) with dist/ loaded unpacked."""
    args = [f'--disable-extensions-except={DIST}', f'--load-extension={DIST}', *BASE_ARGS, *extra_args]
    chrome = find_chrome()
    if chrome and os.path.exists(chrome):
        return p.chromium.launch_persistent_context(profile, headless=True, executable_path=chrome, args=args)
    return p.chromium.launch_persistent_context(profile, headless=True, channel='chromium', args=args)


def extension_id(ctx):
    worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event('serviceworker', timeout=20_000)
    return worker.url.split('/')[2]


def expose_podcast_store(page, ext_id):
    """Serve the panel chunk with one line appended: `globalThis.__podStore = <the store>`."""
    patched = []

    def handle(route):
        body = open(DIST + route.request.url.split(ext_id, 1)[1], encoding='utf-8').read()
        m = STORE_BINDING.search(body)
        if not m:
            print('!! the panel chunk no longer matches STORE_BINDING — update the regex', file=sys.stderr)
            route.continue_()
            return
        patched.append(1)
        route.fulfill(status=200, content_type='text/javascript; charset=utf-8',
                      body=body + f'\nglobalThis.__podStore = {m.group(1)};\n')

    page.route('**/assets/panel-*.js', handle)
    return patched


PANEL_URL = 'chrome-extension://{ext_id}/src/panel/index.html'
