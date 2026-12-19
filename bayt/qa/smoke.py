import sys, pathlib
from playwright.sync_api import sync_playwright
ROOT = pathlib.Path(__file__).resolve().parent.parent
URL = (ROOT / 'dist' / 'bayt-demo.html').as_uri()
SHOTS = ROOT / 'qa' / 'shots'; SHOTS.mkdir(parents=True, exist_ok=True)
scheme = sys.argv[1] if len(sys.argv) > 1 else 'light'
errs = []
with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'])
    ctx = b.new_context(viewport={'width': 430, 'height': 932}, device_scale_factor=3, is_mobile=True, has_touch=True, locale='ar-EG', timezone_id='Africa/Cairo', color_scheme=scheme)
    pg = ctx.new_page()
    pg.on('console', lambda m: m.type in ('error',) and errs.append('console: ' + m.text))
    pg.on('pageerror', lambda e: errs.append('pageerror: ' + str(e)))
    pg.goto(URL); pg.wait_for_timeout(1200)
    for t in ['home', 'lists', 'money', 'cal', 'more']:
        pg.click(f'.tab[data-tab={t}]'); pg.wait_for_timeout(300)
        pg.screenshot(path=str(SHOTS / f'smoke-{scheme}-{t}.png'), full_page=False)
    b.close()
print('\n'.join(errs) or 'NO ERRORS')
