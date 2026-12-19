"""Independent QA reviewer — END-TO-END REAL MODE.
Runs the real worker (qa/e2e_server.mjs) and drives two separate browser contexts (Momen, Taqa).
Usage: python3 qa/review_e2e.py   (starts/stops its own server on port 8799)"""
import json, pathlib, subprocess, sys, time, csv, io, datetime, urllib.request
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
SHOTS = ROOT / 'qa' / 'shots_review'; SHOTS.mkdir(parents=True, exist_ok=True)
IMPORT = pathlib.Path('/home/claude/private/bayt-import.json')
PORT = 8799; BASE = f'http://127.0.0.1:{PORT}'
fails, passes = [], []
errs = {'momen': [], 'taqa': []}
PAGES = {}


def check(c, m):
    (passes if c else fails).append(m)
    print(('PASS ' if c else 'FAIL ') + m)


def qa(path, body=None):
    req = urllib.request.Request(BASE + path, data=json.dumps(body).encode() if body is not None else None, method='POST' if body is not None or path.startswith('/__qa/cron') else 'GET', headers={'Content-Type': 'application/json'})
    with urllib.request.urlopen(req) as r: return json.loads(r.read())


def http_status(path, body=None, token=None):
    h = {'Content-Type': 'application/json'}
    if token: h['Authorization'] = 'Bearer ' + token
    req = urllib.request.Request(BASE + path, data=json.dumps(body).encode() if body is not None else None, headers=h, method='POST' if body is not None else 'GET')
    try:
        with urllib.request.urlopen(req) as r: return r.status
    except urllib.error.HTTPError as e: return e.code


def db(sql): return qa('/__qa/db?sql=' + urllib.parse.quote(sql))['rows']


import urllib.parse, urllib.error


def utc_ms(y, mo, d, h, mi):  # Cairo wall clock → epoch ms (DST aware)
    from zoneinfo import ZoneInfo
    return int(datetime.datetime(y, mo, d, h, mi, tzinfo=ZoneInfo('Africa/Cairo')).timestamp() * 1000)


def wait_synced(pg, ms=8000):
    pg.evaluate("sync('qa')")
    end = time.time() + ms / 1000
    while time.time() < end:
        if pg.evaluate("S.outbox.size === 0 && !S.syncing"): return True
        pg.wait_for_timeout(150)
    return False


def sync_now(pg):
    pg.evaluate("sync('qa')"); pg.wait_for_timeout(600); pg.evaluate("sync('qa2')"); pg.wait_for_timeout(600)


def add_item(pg, kind, title, f=None, private=False, remind=None, who=None):
    f = f or {}
    pg.click('.fab-add'); pg.click(f'.kinds [data-kind={kind}]'); pg.wait_for_timeout(250)
    sh = '.sheet-wrap:last-child '
    pg.fill(sh + '[name=title]', title)
    for k, v in f.items(): pg.fill(sh + f'[name={k}]', v)
    if who is not None: pg.click(sh + f'[data-pick=for_whom] [data-v="{who}"]')
    if remind is not None:
        for v in remind: pg.click(sh + f'[data-pick=remind] [data-v="{v}"]')
    if private: pg.click(sh + '[data-act=togglePick][data-name=private]')
    pg.click(sh + '[data-act=saveForm]'); pg.wait_for_timeout(250)


def main():
    srv = subprocess.Popen(['node', str(ROOT / 'qa' / 'e2e_server.mjs'), str(PORT)], stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    time.sleep(1.2)
    try:
        run()
    except Exception as e:
        fails.append('CRASH: ' + str(e).split('\n')[0])
        import traceback; traceback.print_exc(limit=2)
        for k, pg in PAGES.items():
            try: pg.screenshot(path=str(SHOTS / f'crash-{k}.png'))
            except Exception: pass
    finally:
        srv.terminate()
        out = srv.stdout.read().decode(errors='replace')
        if 'error' in out.lower(): print('SERVER LOG:\n' + out[-3000:])
    print(f'\n{len(passes)} passed, {len(fails)} failed')
    for f in fails: print('  FAIL', f)
    for who, e in errs.items():
        for x in e: print(f'  CONSOLE/PAGE ERROR [{who}]', x[:300])
    sys.exit(1 if fails or any(errs.values()) else 0)


def run():
    with sync_playwright() as p:
        b = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'])

        def newctx(who):
            c = b.new_context(viewport={'width': 430, 'height': 932}, device_scale_factor=3, is_mobile=True, has_touch=True, locale='ar-EG',
                              timezone_id='Africa/Cairo', service_workers='allow', accept_downloads=True, permissions=['microphone'],
                              user_agent='Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36')
            pg = c.new_page()
            pg.on('pageerror', lambda e: errs[who].append('pageerror: ' + str(e)))
            pg.on('console', lambda m: m.type == 'error' and errs[who].append('console: ' + m.text))
            return c, pg

        cm, M = newctx('momen'); ct, T = newctx('taqa'); PAGES.update(M=M, T=T)
        try:

            # ---------- setup + invite + join ----------
            M.goto(BASE + '/'); M.wait_for_selector('form[data-form=setup]')
            M.fill('[data-form=setup] [name=name]', 'مؤمن'); M.click('[data-form=setup] button[type=submit]')
            M.wait_for_selector('nav.tabs'); M.wait_for_timeout(600)
            check(db('SELECT COUNT(*) n FROM users')[0]['n'] == 1, 'setup created exactly one user')
            M.click('[data-act=tab][data-tab=more]'); M.click('[data-act=moreSeg][data-v=settings]'); M.click('[data-act=setInvite]')
            M.wait_for_selector('.sheet .code'); link = M.inner_text('.sheet .code').strip()
            check(link.startswith(BASE + '/#join='), f'invite link uses real origin: {link}')
            M.screenshot(path=str(SHOTS / 'e2e-01-invite.png'))
            M.click('.sheet [data-act=closeSheet]')
            T.goto(link); T.wait_for_selector('form[data-form=join]')
            T.fill('[data-form=join] [name=name]', 'تقى'); T.click('[data-form=join] button[type=submit]')
            T.wait_for_selector('nav.tabs'); T.wait_for_timeout(600)
            check(T.evaluate("S.me.user.name") == 'تقى' and T.evaluate("S.me.user.role") == 'member', 'Taqa joined as member')
            check('#join' not in T.url, 'join code removed from URL after join')
            # second use of the same invite must fail
            r = http_status('/api/join', {'code': link.split('=')[1], 'name': 'x'})
            check(r == 410, 'invite code is one-time')

            # ---------- Momen adds every kind ----------
            M.click('[data-act=tab][data-tab=lists]'); M.fill('[data-form=quick] [name=q]', 'لبن 2 لتر'); M.press('[data-form=quick] [name=q]', 'Enter'); M.wait_for_timeout(300)
            M.fill('[data-form=quick] [name=q]', 'عيش'); M.press('[data-form=quick] [name=q]', 'Enter'); M.wait_for_timeout(300)
            add_item(M, 'task', 'مهمة مشتركة QA', {'date': '2026-12-25', 'time': '10:00'}, remind=[0])
            add_item(M, 'task', 'مفاجأة سرية QA', {'date': '2026-12-25', 'time': '10:00'}, private=True, remind=[0])
            add_item(M, 'expense', 'سوبر ماركت QA', {'amount': '450'})
            add_item(M, 'income', 'مرتب QA', {'amount': '30000'})
            add_item(M, 'debt', 'سلفة QA', {'amount': '2000', 'd_party': 'أحمد'})
            add_item(M, 'saving', 'مصيف QA', {'d_target': '30000', 'd_saved': '5000'})
            add_item(M, 'invest', 'دهب QA', {'d_grams': '10', 'amount': '45000'})
            add_item(M, 'event', 'عيد ميلاد QA', {'date': '2020-12-27', 'd_year': '2020'})
            add_item(M, 'vaccine', 'تطعيمة QA', {'date': '2026-12-01'}, who='tia')
            add_item(M, 'med', 'دوا QA', {'d_dose': '5 مل'})
            add_item(M, 'note', 'ملحوظة QA <b>bold</b>', {'notes': '<img src=x onerror="window.__xss=2">'})
            check(wait_synced(M), 'Momen outbox flushed')
            rows = db("SELECT kind, private, title FROM items")
            kinds = {r['kind'] for r in rows}
            check(kinds >= {'shop', 'task', 'expense', 'income', 'debt', 'saving', 'invest', 'event', 'vaccine', 'med', 'note'}, f'server has every kind: {sorted(kinds)}')
            check(sum(r['private'] for r in rows) == 1, 'exactly one private item on server')

            # ---------- Taqa sees shared, not private ----------
            sync_now(T)
            tt = T.evaluate("all().map(i=>i.title)")
            check('مهمة مشتركة QA' in tt and 'لبن' in tt and 'دوا QA' in tt, 'Taqa sees shared items')
            check('مفاجأة سرية QA' not in tt and not T.evaluate("Array.from(S.items.values()).some(i=>i.title==='مفاجأة سرية QA')"), 'Taqa never receives the private item (not even in local store)')
            check(T.evaluate("window.__xss") is None and M.evaluate("window.__xss") is None, 'HTML in titles/notes not executed')
            T.click('[data-act=tab][data-tab=lists]'); T.wait_for_timeout(300)
            T.screenshot(path=str(SHOTS / 'e2e-02-taqa-lists.png'))
            # Taqa checks off "لبن"
            row = T.locator('.row', has=T.locator('.t', has_text='لبن')).first
            row.locator('[data-act=toggle]').click(); T.wait_for_timeout(200)
            check(wait_synced(T), 'Taqa outbox flushed')
            sync_now(M)
            st = M.evaluate("all(i=>i.title==='لبن')[0].status")
            check(st == 'done', f'Momen sees Taqa\'s check-off (status={st})')

            # ---------- private item flipped shared → private later ----------
            M.evaluate("(()=>{const it=all(i=>i.title==='ملحوظة QA <b>bold</b>')[0]; upsert(Object.assign({},it,{private:1}));})()")
            wait_synced(M); sync_now(T)
            check(not T.evaluate("all().some(i=>i.title.startsWith('ملحوظة QA'))"), 'item made private later disappears from Taqa')
            leaked = T.evaluate("Array.from(S.items.values()).filter(i=>i.title && i.title.startsWith('ملحوظة QA')).length")
            check(leaked == 0, 'no content of now-private item kept on Taqa\'s phone')

            # ---------- Taqa edits a private item id of Momen (must be rejected) ----------
            pid = db("SELECT id FROM items WHERE private=1 AND title='مفاجأة سرية QA'")[0]['id']
            res = T.evaluate(f"api('POST','/api/items',{{items:[{{id:'{pid}',kind:'task',title:'hacked',updated_at:Date.now()+1000}}]}})")
            check(db(f"SELECT title FROM items WHERE id='{pid}'")[0]['title'] == 'مفاجأة سرية QA', f'Taqa cannot overwrite Momen\'s private item ({res})')

            # ---------- conflict: stale write from a phone with a slow clock ----------
            sid = db("SELECT id FROM items WHERE title='عيش'")[0]['id']
            M.evaluate(f"(()=>{{const it=S.items.get('{sid}'); upsert(Object.assign({{}},it,{{title:'عيش فينو'}}));}})()"); wait_synced(M)
            sync_now(T); T.wait_for_timeout(11000); sync_now(T)  # move Taqa's `since` past the server's 10 s overlap
            T.evaluate(f"(()=>{{const it=S.items.get('{sid}'); const o=Object.assign({{}},it,{{title:'عيش بلدي'}}); o.updated_at=it.updated_at-120000; S.items.set(o.id,o); S.outbox.set(o.id,o);}})()")
            wait_synced(T); sync_now(T)
            srvt = db(f"SELECT title FROM items WHERE id='{sid}'")[0]['title']; loct = T.evaluate(f"S.items.get('{sid}').title")
            check(srvt == loct, f'after a rejected stale write Taqa converges to the server copy (server={srvt}, taqa={loct})')

            # ---------- typed smart input → review → save ----------
            M.click('.fab-mic'); M.wait_for_selector('#vText')
            M.click('.sheet [data-pick=who] [data-v=tia]')
            M.fill('#vText', 'اشتري لبن وعيش لتيا ضروري، ودفعت 350 بنزين بالكاش'); M.click('[data-act=parseText]')
            M.wait_for_selector('.draft', timeout=8000)
            n = M.locator('.draft').count()
            check(n == 3, f'review shows 3 draft cards (got {n})')
            M.screenshot(path=str(SHOTS / 'e2e-03-review.png'))
            M.fill('.draft[data-i="0"] [data-df=title]', 'لبن كامل الدسم')
            M.click('.sheet-f [data-act=saveDrafts]'); M.wait_for_timeout(400)
            check(wait_synced(M), 'drafts flushed')
            check(len(db("SELECT id FROM items WHERE title='لبن كامل الدسم'")) == 1, 'edited draft title saved to server')
            check(len(db("SELECT id FROM items WHERE kind='expense' AND amount=350")) == 1, 'parsed expense 350 saved')
            # XSS via AI output
            M.click('.fab-mic'); M.fill('#vText', '<script>alert(1)</script>'); M.click('[data-act=parseText]'); M.wait_for_selector('.draft', timeout=8000)
            M.click('.sheet-f [data-act=saveDrafts]'); M.wait_for_timeout(500)
            M.click('[data-act=tab][data-tab=home]'); M.wait_for_timeout(300)
            check(M.evaluate("window.__xss") is None, 'AI-returned HTML title rendered inert')

            # ---------- real voice recording (fake mic) ----------
            M.click('.fab-mic'); M.click('[data-act=recStart]'); M.wait_for_timeout(2200)
            recording = M.locator('.recbtn.on').count() == 1
            check(recording, 'recording UI shown with fake mic')
            if recording:
                M.click('.recbig .btn.pri[data-act=recStop]'); M.wait_for_selector('.draft', timeout=10000)
                check('بنزين' in M.inner_text('.transcript'), 'voice → whisper stub → transcript + drafts')
                ai = qa('/__qa/ai')['calls']
                check(any('whisper' in c['model'] for c in ai), 'server used Workers AI whisper')
                M.click('.sheet .x'); M.wait_for_timeout(200)

            # ---------- files ----------
            png = ROOT / 'public' / 'icon-192.png'
            M.click('[data-act=tab][data-tab=more]'); M.click('[data-act=moreSeg][data-v=files]')
            M.evaluate("document.getElementById('fileIn').value=''"); M.set_input_files('#fileIn', str(png)); M.wait_for_selector('#upGo')
            M.fill('.sheet [name=title]', 'كارت التطعيم QA'); M.click('#upGo'); M.wait_for_timeout(800)
            M.evaluate("document.getElementById('fileIn').value=''"); M.set_input_files('#fileIn', str(png)); M.wait_for_selector('#upGo')
            M.fill('.sheet [name=title]', 'ملف خاص QA'); M.click('.sheet [data-act=togglePick][data-name=private]'); M.click('#upGo'); M.wait_for_timeout(800)
            sync_now(T); T.click('[data-act=tab][data-tab=more]'); T.click('[data-act=moreSeg][data-v=files]'); T.wait_for_timeout(800)
            names = T.locator('.fcard .fn').all_inner_texts()
            check(any('كارت التطعيم QA' in x for x in names) and not any('ملف خاص QA' in x for x in names), f'Taqa sees shared file only: {names}')
            ok = T.evaluate("(()=>{const i=document.querySelector('.fcard img'); return i && i.complete && i.naturalWidth>0})()")
            check(ok, 'thumbnail of Momen\'s upload loads for Taqa')
            T.screenshot(path=str(SHOTS / 'e2e-04-taqa-files.png'))
            fid = T.evaluate("all(i=>i.kind==='file')[0].id")
            T.click(f'.fcard[data-id="{fid}"]'); T.wait_for_timeout(500)
            hdr = T.evaluate(f"fetch(fileUrl(S.items.get('{fid}'))).then(r=>[r.status,r.headers.get('content-type'),r.headers.get('x-content-type-options')])")
            fu = T.evaluate(f"fileUrl(S.items.get('{fid}'))")
            check('?f=' in fu and T.evaluate('S.token') not in fu, f'file URL carries read-only file token, not the account token ({fu[:40]}…)')
            check(hdr[0] == 200 and hdr[1] == 'image/png' and hdr[2] == 'nosniff', f'file served with right headers {hdr}')
            T.click('.sheet .x')
            pkey = db("SELECT data FROM items WHERE title='ملف خاص QA'")[0]['data']; pkey = json.loads(pkey)['key']
            st = http_status(f'/api/files/{pkey}', token=T.evaluate('S.token'))
            check(st == 404, f'Taqa cannot download Momen\'s private file (status {st})')
            st = http_status(f'/api/files/{pkey}')
            check(st == 401, 'file download without token is 401')

            # ---------- export ----------
            M.click('[data-act=moreSeg][data-v=settings]'); M.click('[data-act=setExport]')
            with M.expect_download() as d: M.click('.sheet [data-act=csv][data-sec=all]')
            raw = open(d.value.path(), 'rb').read()
            check(raw.startswith(b'\xef\xbb\xbf'), 'CSV has UTF-8 BOM')
            rows = list(csv.reader(io.StringIO(raw.decode('utf-8-sig'))))
            check(len(rows) - 1 == M.evaluate("all().length"), f'CSV has one row per visible item ({len(rows) - 1})')
            check(any('مفاجأة سرية QA' in ','.join(r) for r in rows), 'Momen\'s own CSV includes his private item')
            with M.expect_download() as d: M.click('.sheet [data-act=json]')
            j = json.load(open(d.value.path(), encoding='utf-8'))
            check(j.get('app') == 'bayt' and len(j['items']) == M.evaluate("all().length"), 'JSON backup has all visible items')
            M.click('.sheet .x')
            with T.expect_download() as d:
                T.click('[data-act=moreSeg][data-v=settings]'); T.click('[data-act=setExport]'); T.click('.sheet [data-act=csv][data-sec=all]')
            traw = open(d.value.path(), 'rb').read().decode('utf-8-sig')
            check('مفاجأة سرية QA' not in traw, 'Taqa\'s export does not contain Momen\'s private item')
            T.click('.sheet .x')

            # ---------- import 85 items ----------
            before = M.evaluate("all().length")
            M.set_input_files('#importIn', str(IMPORT)); M.wait_for_timeout(2500)
            check(wait_synced(M, 15000), 'import flushed to server')
            after = M.evaluate("all().length")
            check(after - before == 85, f'import added 85 items locally ({after - before})')
            cnt = {r['kind']: r['n'] for r in db("SELECT kind, COUNT(*) n FROM items WHERE id IN (" + ','.join("'" + i['id'] + "'" for i in json.load(open(IMPORT))['items']) + ") GROUP BY kind")}
            check(cnt == {'vaccine': 66, 'event': 15, 'task': 4}, f'server has imported counts {cnt}')
            sync_now(T)
            check(T.evaluate("all(i=>i.kind==='vaccine').length") >= 66, 'Taqa receives imported vaccines')
            # calendar birthdays + ages
            M.click('[data-act=tab][data-tab=cal]'); M.wait_for_timeout(300)
            for _ in range(4): M.click('[data-act=calMonth][data-d="1"]')  # → April 2027
            M.click('.cal [data-d="2027-04-29"]'); M.wait_for_timeout(200)
            day = M.locator('#main .card').nth(1).inner_text()
            check('عيد ميلاد لين' in day and '3 سنين' in day, f'calendar 29 Apr 2027 shows Leen\'s birthday with age 3')
            M.screenshot(path=str(SHOTS / 'e2e-05-cal-apr.png'))
            dots = M.locator('.cal [data-d="2027-04-29"] .dot.d-birthday').count()
            check(dots == 1, 'birthday dot on calendar cell')
            ages = M.evaluate("agenda('2027-01-01','2027-12-31',i=>i.kind==='event'&&i.data.type==='birthday').map(x=>[x.it.title,ageOn(x.it,x.d)])")
            amap = dict(ages)
            check(amap.get('🎂 عيد ميلاد مؤمن') == 31 and amap.get('🎂 عيد ميلاد تيا') == 1 and amap.get('🎂 عيد ميلاد ماما') is None, f'ages from data.year only: {ages[:5]}')
            # vaccines
            M.click('[data-act=calMonth][data-d="-1"]')
            M.evaluate("S.cal=today().slice(0,7); S.calDay=today(); render()")
            heads = M.locator('#main .card h3').all_inner_texts()
            check(any('لين' in h for h in heads) and any('تيا' in h for h in heads), 'vaccines section has لين and تيا cards')
            over = M.evaluate("(()=>{const t=today(); const past=all(i=>i.kind==='vaccine'&&i.status!=='done'&&i.date&&i.date<t).length; const rows=[...document.querySelectorAll('#main .row.overdue')].filter(r=>r.querySelector('.dt')).length; return [past, rows, getComputedStyle(document.querySelector('#main .row.overdue .dt')||document.body).color]})()")
            check(over[0] > 0 and over[1] >= over[0], f'overdue vaccine rows styled (past={over[0]} rows={over[1]} color={over[2]})')
            M.locator('.sec-t', has_text='التطعيمات').scroll_into_view_if_needed(); M.wait_for_timeout(200)
            M.screenshot(path=str(SHOTS / 'e2e-06-vaccines.png'))

            # ---------- cron / push ----------
            mt = M.evaluate("S.token"); tk = T.evaluate("S.token")
            M.evaluate("api('GET','/api/push/key')")  # the client always fetches the VAPID key before subscribing
            qa('/__qa/sub', {'token': mt, 'name': 'momen'}); qa('/__qa/sub', {'token': tk, 'name': 'taqa'})
            dl = qa(f'/__qa/cron?t={utc_ms(2026, 12, 25, 10, 0)}')['deliveries']
            by = {}
            for x in dl: by.setdefault(x['user'], []).append((x['payload'] or {}).get('title', 'ERR ' + str(x['err'])))
            print('cron 10:00 deliveries:', json.dumps(by, ensure_ascii=False))
            check(any('مهمة مشتركة QA' in t for t in by.get('momen', [])) and any('مهمة مشتركة QA' in t for t in by.get('taqa', [])), 'shared reminder to both users')
            check(any('مفاجأة سرية QA' in t for t in by.get('momen', [])) and not any('مفاجأة سرية QA' in t for t in by.get('taqa', [])), 'private reminder only to its creator')
            check(all(x['err'] is None and x['enc'] == 'aes128gcm' for x in dl), 'every push decrypts (aes128gcm)')
            again = qa(f'/__qa/cron?t={utc_ms(2026, 12, 25, 10, 0) + 60000}')['deliveries']
            check(not any('QA' in ((x['payload'] or {}).get('title') or '') for x in again), 'no duplicate pushes on the next run')
            dg = qa(f'/__qa/cron?t={utc_ms(2026, 12, 25, 9, 5)}')['deliveries']
            digs = {x['user']: x['payload'] for x in dg if (x['payload'] or {}).get('tag', '').startswith('digest')}
            print('digest:', json.dumps(digs, ensure_ascii=False)[:600])
            check('momen' in digs and 'taqa' in digs, 'morning digest to both users at 09:00 Cairo')
            check('مفاجأة سرية' in digs.get('momen', {}).get('body', '') and 'مفاجأة سرية' not in digs.get('taqa', {}).get('body', ''), 'digest respects private items')
            # birthday in import: Momen 1 Oct → week-before reminder (20160 min = 14 days) fires 17 Sep 09:00
            bd = qa(f'/__qa/cron?t={utc_ms(2027, 9, 17, 9, 0)}')['deliveries']
            bt = [(x['user'], x['payload']['title'], x['payload']['body']) for x in bd if 'عيد ميلاد مؤمن' in x['payload']['title']]
            print('birthday reminder:', json.dumps(bt, ensure_ascii=False))
            check(len(bt) == 2 and 'هيكمل 31 سنة' in bt[0][2], 'imported birthday reminder 14 days before with age, to both')

            # ---------- service worker: update path ----------
            M.reload(); M.wait_for_timeout(1500)
            ctl = M.evaluate("!!navigator.serviceWorker.controller")
            check(ctl, 'page controlled by SW after reload')
            m1 = M.evaluate("window.__qaServe")
            M.reload(); M.wait_for_timeout(1500)
            m2 = M.evaluate("window.__qaServe")
            check(m1 is not None and m2 is not None and m2 > m1, f'SW navigation is network-first (serve counter {m1} → {m2})')
            # new deploy: server reports a new version → installed copy reloads once (also when coming back to foreground)
            qa('/__qa/version', {'v': '2099.01.01-1'})
            M.evaluate("window.__beforeReload = 1; checkVersion.last = Date.now() - 5 * 60000")  # app was in background for a while
            M.evaluate("Object.defineProperty(document,'visibilityState',{value:'hidden',configurable:true}); document.dispatchEvent(new Event('visibilitychange'));")
            M.evaluate("Object.defineProperty(document,'visibilityState',{value:'visible',configurable:true}); document.dispatchEvent(new Event('visibilitychange'));")
            M.wait_for_timeout(2500)
            check(M.evaluate("window.__beforeReload") is None, 'returning to foreground picks up a new deploy (page reloaded)')
            qa('/__qa/version', {'v': ''})

            T.screenshot(path=str(SHOTS / 'e2e-07-taqa-end.png'))
            M.click('[data-act=tab][data-tab=home]'); M.wait_for_timeout(400); M.screenshot(path=str(SHOTS / 'e2e-08-momen-home.png'), full_page=True)
        except Exception as e:
            for k, pg in PAGES.items():
                try: pg.screenshot(path=str(SHOTS / f"crash-{k}.png"))
                except Exception: pass
            raise
        b.close()


if __name__ == '__main__':
    main()
