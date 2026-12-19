"""Real-mode QA: serves public/ on localhost and stubs /api/** to exercise screens the demo never shows
(first-run setup, #join=code, 401 unlinked + relink, outbox retry, version reload guard, SW registration)."""
import json, pathlib, sys, threading, functools, http.server, socketserver, time
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
SHOTS = ROOT / 'qa' / 'shots'
PORT = 8787
fails, passes, errors = [], [], []


def check(c, m):
    (passes if c else fails).append(m)
    if not c: print('FAIL:', m)


class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass


def serve():
    h = functools.partial(Quiet, directory=str(ROOT / 'public'))
    socketserver.TCPServer.allow_reuse_address = True
    httpd = socketserver.TCPServer(('127.0.0.1', PORT), h)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


class FakeServer:
    def __init__(self):
        self.users = {}; self.items = {}; self.fail_items = 0; self.version = '2026.12.19-1'; self.posted = []; self.version_hits = 0; self.unauth = False

    def handle(self, route):
        if getattr(self, 'down', False): return route.abort('internetdisconnected')
        req = route.request; url = req.url; path = url.split('://', 1)[1].split('/', 1)[1]; path = '/' + path.split('?')[0]
        auth = req.headers.get('authorization', '')
        body = None
        try: body = json.loads(req.post_data) if req.post_data and 'json' in (req.headers.get('content-type') or '') else None
        except Exception: body = None
        J = lambda o, s=200: route.fulfill(status=s, content_type='application/json', body=json.dumps(o, ensure_ascii=False))
        if path == '/api/version': self.version_hits += 1; return J({'version': self.version})
        if path == '/api/state': return J({'setup': bool(self.users)})
        if path == '/api/setup': self.users['T1'] = {'id': 'u1', 'name': body['name']}; return J({'token': 'T1', 'user': {'id': 'u1', 'name': body['name'], 'role': 'admin'}})
        if path == '/api/join':
            if body.get('code') != 'abc123': return J({'error': 'bad'}, 410)
            self.users['T2'] = {'id': 'u2', 'name': body['name']}; return J({'token': 'T2', 'user': {'id': 'u2', 'name': body['name']}})
        if path == '/api/relink': return J({'ok': True, 'user': self.users.get(body['token'])}) if body['token'] in self.users else J({'error': 'no'}, 401)
        tok = auth.replace('Bearer ', '')
        if self.unauth or tok not in self.users: return J({'error': 'unauthorized'}, 401)
        u = self.users[tok]
        if path == '/api/me': return J({'user': u, 'users': [{'id': x['id'], 'name': x['name']} for x in self.users.values()], 'settings': {'groq': False}})
        if path == '/api/sync':
            # backend stores data/remind as TEXT -> return them as JSON strings to test tolerance
            out = [dict(it, data=json.dumps(it.get('data') or {}), remind=json.dumps(it.get('remind') or [])) for it in self.items.values()]
            return J({'now': int(time.time() * 1000), 'items': out, 'settings': {'people': json.dumps([{'id': 'home', 'name': 'البيت', 'emoji': '🏠'}, {'id': 'momen', 'name': 'مؤمن'}, {'id': 'taqa', 'name': 'تقى'}], ensure_ascii=False)}})
        if path == '/api/items':
            if self.fail_items > 0: self.fail_items -= 1; return J({'error': 'boom'}, 500)
            for it in body['items']: self.items[it['id']] = it; self.posted.append(it)
            return J({'ok': True, 'now': int(time.time() * 1000)})
        if path == '/api/invite': return J({'code': 'abc123'})
        if path == '/api/settings': return J({'ok': True})
        if path == '/api/push/key': return route.fulfill(status=200, content_type='text/plain', body='BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U')
        return J({'ok': True})


def main():
    httpd = serve(); base = f'http://127.0.0.1:{PORT}'
    srv = FakeServer()
    with sync_playwright() as p:
        b = p.chromium.launch(executable_path='/usr/bin/google-chrome')
        def newctx():
            c = b.new_context(viewport={'width': 430, 'height': 932}, device_scale_factor=3, is_mobile=True, has_touch=True, locale='ar-EG', timezone_id='Africa/Cairo', service_workers='allow')
            c.route('**/api/**', srv.handle); return c
        ctx = newctx(); pg = ctx.new_page()
        pg.on('pageerror', lambda e: errors.append(str(e)))
        pg.on('console', lambda m: m.type == 'error' and 'Failed to load resource' not in m.text and errors.append(m.text))
        pg.goto(base + '/'); pg.wait_for_timeout(1200)
        check(pg.locator('form[data-form=setup]').count() == 1, 'fresh install shows setup screen')
        pg.screenshot(path=str(SHOTS / 'real-01-setup.png'))
        pg.fill('[data-form=setup] [name=name]', 'مؤمن'); pg.click('[data-form=setup] button[type=submit]'); pg.wait_for_timeout(1500)
        check(pg.locator('nav.tabs').count() == 1, 'after setup the app shell shows')
        check(pg.evaluate("localStorage.getItem('bayt_token')") == 'T1', 'token stored')
        check(pg.evaluate("people().length") == 3, 'settings.people as JSON string parsed')
        pg.screenshot(path=str(SHOTS / 'real-02-empty-home.png'))
        # outbox retry
        srv.fail_items = 1
        pg.click('.fab-add'); pg.click('.kinds [data-kind=event]'); pg.fill('.sheet [name=title]', 'عيد ميلاد لين'); pg.fill('.sheet [name=date]', '2021-02-07'); pg.click('.sheet-f [data-act=saveForm]'); pg.wait_for_timeout(1500)
        check(pg.evaluate('S.outbox.size') == 1, 'failed POST keeps item in outbox')
        pg.evaluate("sync('manual')"); pg.wait_for_timeout(1200)
        check(pg.evaluate('S.outbox.size') == 0 and len(srv.items) == 1, 'retry flushes outbox to server')
        wire = srv.posted[-1]
        print('wire item sample:', json.dumps({k: wire[k] for k in ['kind', 'repeat', 'remind', 'data', 'private', 'updated_at']}, ensure_ascii=False))
        check(isinstance(wire['data'], dict) and isinstance(wire['remind'], list), 'client sends data as object, remind as array')
        it = pg.evaluate("all(i=>i.title==='عيد ميلاد لين')[0]")
        check(isinstance(it['data'], dict) and isinstance(it['remind'], list), 'stringified data/remind from server normalised')
        # SW
        reg = pg.evaluate("navigator.serviceWorker.getRegistration().then(r=>!!r)")
        check(reg, 'service worker registered on http(s)')
        # offline reload through the service worker
        pg.evaluate("navigator.serviceWorker.ready.then(()=>1)"); pg.reload(); pg.wait_for_timeout(1500)
        check(pg.evaluate("!!navigator.serviceWorker.controller"), 'SW controls page after reload')
        ctx.set_offline(True); srv.down = True; pg.reload(); pg.wait_for_timeout(1500)
        check(pg.locator('nav.tabs').count() == 1 and pg.evaluate("all(i=>i.title==='عيد ميلاد لين').length") == 1, 'offline reload shows shell + local items (SW cache + IndexedDB)')
        pg.screenshot(path=str(SHOTS / 'real-05-offline.png'))
        pg.evaluate("upsert(newItem('shop',{title:'أوفلاين'}))"); pg.wait_for_timeout(800)
        check(pg.evaluate('S.outbox.size') == 1, 'offline add queued')
        ctx.set_offline(False); srv.down = False; pg.evaluate("window.dispatchEvent(new Event('online'))"); pg.wait_for_timeout(1500)
        check(pg.evaluate('S.outbox.size') == 0 and any(i.get('title') == 'أوفلاين' for i in srv.items.values()), 'back online: outbox flushed to server')
        # version reload once
        srv.version = '2026.12.20-1'; navs = []
        pg.on('framenavigated', lambda f: f == pg.main_frame and navs.append(f.url))
        pg.evaluate('checkVersion()'); pg.wait_for_timeout(2500)
        pg.evaluate('checkVersion()') if pg.evaluate('typeof checkVersion') == 'function' else None; pg.wait_for_timeout(1500)
        check(len(navs) == 1, f'version mismatch reloads exactly once ({len(navs)})')
        srv.version = '2026.12.19-1'
        # invite + join on another phone
        pg.click('.tab[data-tab=more]'); pg.click('[data-act=moreSeg][data-v=settings]'); pg.click('[data-act=setInvite]'); pg.wait_for_timeout(500)
        link = pg.text_content('.sheet .code'); check(link.endswith('/#join=abc123'), f'invite link {link}')
        ctx2 = newctx(); p2 = ctx2.new_page(); p2.on('pageerror', lambda e: errors.append(str(e)))
        p2.goto(base + '/#join=abc123'); p2.wait_for_timeout(1000)
        check(p2.locator('form[data-form=join]').count() == 1, '#join= shows join screen'); p2.screenshot(path=str(SHOTS / 'real-03-join.png'))
        p2.fill('[data-form=join] [name=name]', 'تقى'); p2.click('[data-form=join] button[type=submit]'); p2.wait_for_timeout(1500)
        check(p2.locator('nav.tabs').count() == 1 and '#join' not in p2.url, 'join enters app and clears hash')
        check(p2.evaluate("all(i=>i.title==='عيد ميلاد لين').length") == 1, 'second phone receives shared item')
        # 401 -> unlinked -> relink
        srv.unauth = True; p2.evaluate("sync('manual')"); p2.wait_for_timeout(1000)
        check(p2.locator('form[data-form=relink]').count() == 1, '401 shows "not linked" screen'); p2.screenshot(path=str(SHOTS / 'real-04-unlinked.png'))
        srv.unauth = False
        p2.fill('[data-form=relink] [name=code]', 'T2'); p2.click('[data-form=relink] button[type=submit]'); p2.wait_for_timeout(1500)
        check(p2.locator('nav.tabs').count() == 1, 'relink with recovery code re-enters app')
        # notifications guidance (non-iOS desktop chrome headless: just ensure sheet renders)
        ctx2.close(); ctx.close(); b.close()
    httpd.shutdown()
    print(f'\nREAL PASS {len(passes)} FAIL {len(fails)} ERRORS {len(errors)}')
    for e in errors: print(' ', e)
    return 1 if fails or errors else 0


if __name__ == '__main__':
    sys.exit(main())
