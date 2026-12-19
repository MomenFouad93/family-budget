"""Full QA of dist/bayt-demo.html at iPhone 14 Pro Max viewport.
Run: python3 qa/run_qa.py   (after python3 build_demo.py)"""
import json, pathlib, sys, tempfile, re
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
URL = (ROOT / 'dist' / 'bayt-demo.html').as_uri()
SHOTS = ROOT / 'qa' / 'shots'; SHOTS.mkdir(parents=True, exist_ok=True)
TMP = pathlib.Path(tempfile.mkdtemp())
errors, fails, passes = [], [], []


def check(cond, msg):
    (passes if cond else fails).append(msg)
    if not cond: print('FAIL:', msg)


def ctx_new(b, scheme='light', fake_mic=True):
    return b.new_context(viewport={'width': 430, 'height': 932}, device_scale_factor=3, is_mobile=True, has_touch=True,
                         locale='ar-EG', timezone_id='Africa/Cairo', color_scheme=scheme, accept_downloads=True)


def wire(pg, tag):
    pg.on('console', lambda m: m.type == 'error' and errors.append(f'[{tag}] console: {m.text}'))
    pg.on('pageerror', lambda e: errors.append(f'[{tag}] pageerror: {e}'))


def shot(pg, name, full=False):
    pg.wait_for_timeout(250)
    pg.screenshot(path=str(SHOTS / f'{name}.png'), full_page=full)


def no_overflow(pg, where):
    w = pg.evaluate('document.documentElement.scrollWidth')
    check(w <= 431, f'no horizontal overflow at {where} (scrollWidth={w})')


def count(pg, js):
    return pg.evaluate(js)


def close_sheets(pg):
    pg.evaluate('closeAllSheets()')
    pg.wait_for_timeout(100)


def save_form(pg):
    pg.click('.sheet-f [data-act=saveForm]')
    pg.wait_for_timeout(250)


def main():
    with sync_playwright() as p:
        b = p.chromium.launch(executable_path='/usr/bin/google-chrome',
                              args=['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'])
        ctx = ctx_new(b); pg = ctx.new_page(); wire(pg, 'demo')
        pg.goto(URL); pg.wait_for_timeout(1200)
        n0 = count(pg, 'all().length')
        check(n0 > 80, f'demo seeded with rich example ({n0} visible items)')
        check(count(pg, "all(it=>it.title==='ملاحظة خاصة بتقى').length") == 0, "Taqa's private note hidden from Momen")
        check(count(pg, "all(it=>it.private&&it.created_by===myId()).length") >= 1, "Momen's own private item visible")
        shot(pg, '01-home'); shot(pg, '01-home-full', True); no_overflow(pg, 'home')

        # ---------- lists ----------
        pg.click('.tab[data-tab=lists]'); shot(pg, '02-lists-shop'); no_overflow(pg, 'lists')
        pg.fill('[data-form=quick] [name=q]', 'زيت 2 لتر'); pg.press('[data-form=quick] [name=q]', 'Enter'); pg.wait_for_timeout(300)
        it = pg.evaluate("all(i=>i.kind==='shop'&&i.title==='زيت')[0]")
        check(it and it['qty'] == 2 and it['unit'] == 'لتر', 'quick-add shop with qty/unit')
        # typing must survive background sync renders
        pg.fill('[data-form=quick] [name=q]', 'زيت'); pg.press('[data-form=quick] [name=q]', 'Enter'); pg.wait_for_timeout(50)
        pg.type('[data-form=quick] [name=q]', 'كمون', delay=30); pg.evaluate("sync('tick')"); pg.wait_for_timeout(1500)
        check(pg.input_value('[data-form=quick] [name=q]') == 'كمون' and pg.evaluate("document.activeElement.name") == 'q', 'quick-add text + focus survive sync re-render')
        check(count(pg, "all(i=>i.title==='زيت').length") == 2, 'second quick-add item listed')
        pg.fill('[data-form=quick] [name=q]', '')
        pg.click('.chips [data-act=listWho][data-v=tia]'); pg.wait_for_timeout(200)
        check(count(pg, "document.querySelectorAll('#main .row').length") >= 1, 'person filter tia shows rows')
        pg.click('.chips [data-act=listWho][data-v=all]')
        first = pg.locator('#main .row .chk').first; first.click(); pg.wait_for_timeout(300)
        pg.click('[data-act=showDone]'); shot(pg, '03-lists-done')
        pg.click('[data-act=clearDone]'); pg.wait_for_timeout(300); shot(pg, '03b-confirm')
        pg.click('#cfOk'); pg.wait_for_timeout(300)
        check(count(pg, "all(i=>i.kind==='shop'&&i.status==='done').length") == 0, 'clear done removes done shop items')
        pg.click('.seg [data-act=listSeg][data-v=task]'); shot(pg, '04-lists-tasks')
        pg.fill('[data-form=quick] [name=q]', 'اتصل بالسباك مستعجل'); pg.press('[data-form=quick] [name=q]', 'Enter'); pg.wait_for_timeout(300)
        check(count(pg, "all(i=>i.kind==='task'&&i.title==='اتصل بالسباك'&&i.priority==='urgent').length") == 1, 'quick task with urgent keyword')
        # edit a task
        pg.locator('#main .row [data-act=edit]').first.click(); pg.wait_for_timeout(300); shot(pg, '05-edit-task')
        pg.fill('.sheet [name=title]', 'مهمة متعدلة'); save_form(pg)
        check(count(pg, "all(i=>i.title==='مهمة متعدلة').length") == 1, 'edit task title saved')

        # ---------- add every kind ----------
        kinds = {
            'shop': lambda: pg.fill('.sheet [name=title]', 'عصير'),
            'task': lambda: (pg.fill('.sheet [name=title]', 'ودّي العربية الصيانة'), pg.fill('.sheet [name=date]', '2027-01-05')),
            'expense': lambda: (pg.fill('.sheet [name=amount]', '٤٥٠'), pg.click('.sheet [data-pick=category] [data-v=food]'), pg.click('.sheet [data-pick=method] [data-v=nbe]')),
            'event': lambda: (pg.fill('.sheet [name=title]', 'عيد ميلاد جدو'), pg.fill('.sheet [name=date]', '1960-03-12'), pg.fill('.sheet [name=d_year]', '1960')),
            'debt': lambda: (pg.fill('.sheet [name=d_party]', 'محمود'), pg.fill('.sheet [name=amount]', '1000'), pg.fill('.sheet [name=d_paid]', '200')),
            'vaccine': lambda: (pg.fill('.sheet [name=title]', 'الجديري'), pg.fill('.sheet [name=date]', '2026-12-01'), pg.click('.sheet [data-pick=for_whom] [data-v=leen]')),
            'med': lambda: (pg.fill('.sheet [name=title]', 'مضاد حيوي'), pg.click('.sheet [data-act=addTime]'), pg.fill('.sheet [name=d_dose]', '5 مل')),
            'saving': lambda: (pg.fill('.sheet [name=title]', 'عربية جديدة'), pg.fill('.sheet [name=d_target]', '400000'), pg.fill('.sheet [name=d_saved]', '25000')),
            'invest': lambda: (pg.fill('.sheet [name=title]', 'دهب جديد'), pg.fill('.sheet [name=d_grams]', '10'), pg.fill('.sheet [name=amount]', '58000')),
            'income': lambda: (pg.fill('.sheet [name=title]', 'مكافأة'), pg.fill('.sheet [name=amount]', '5000')),
            'note': lambda: (pg.fill('.sheet [name=title]', 'رقم السباك'), pg.fill('.sheet [name=notes]', '0100 000 0000')),
        }
        for k, fill in kinds.items():
            before = count(pg, f"all(i=>i.kind==='{k}').length")
            pg.click('.fab-add'); pg.wait_for_timeout(250)
            if k == 'shop': shot(pg, '06-kind-picker')
            pg.click(f'.kinds [data-kind={k}]'); pg.wait_for_timeout(250)
            fill()
            if k in ('expense', 'invest', 'med', 'event', 'debt'): shot(pg, f'07-form-{k}')
            if k == 'note':  # private toggle
                pg.click('.sheet [data-act=togglePick][data-name=private]')
            save_form(pg)
            after = count(pg, f"all(i=>i.kind==='{k}').length")
            check(after == before + 1, f'add {k} via + form ({before}->{after})')
            check(count(pg, 'sheets.length') == 0, f'sheet closed after saving {k}')
        exp = pg.evaluate("all(i=>i.kind==='expense'&&i.amount===450)[0]")
        check(exp and exp['title'] == 'أكل وبقالة' and exp['method'] == 'nbe', 'expense Arabic-Indic amount + default title from category')
        ev = pg.evaluate("all(i=>i.title==='عيد ميلاد جدو')[0]")
        check(ev and ev['repeat'] == 'yearly', 'birthday defaults to yearly')
        med = pg.evaluate("all(i=>i.title==='مضاد حيوي')[0]")
        check(med and len(med['data']['times']) == 3, 'med with 3 times')
        check(count(pg, "all(i=>i.title==='رقم السباك'&&i.private===1).length") == 1, 'private toggle saved')
        # form kind switch inside new form
        pg.click('.fab-add'); pg.click('.kinds [data-kind=task]'); pg.wait_for_timeout(200)
        pg.click('.sheet [data-act=formKind][data-v=invest]'); pg.wait_for_timeout(200)
        pg.click('.sheet [data-pick=d_type] [data-v=certificate]'); pg.wait_for_timeout(200)
        check(pg.locator('.sheet [name=d_maturity]').count() == 1 and pg.locator('.sheet [name=d_bank]').count() == 1, 'invest type switch shows certificate fields')
        shot(pg, '08-form-certificate')
        pg.fill('.sheet [name=title]', ''); save_form(pg)
        check(count(pg, 'sheets.length') == 1, 'validation keeps sheet open when title empty')
        close_sheets(pg)

        # edit + delete per kind
        for k in ['shop', 'task', 'expense', 'event', 'debt', 'vaccine', 'med', 'saving', 'invest', 'income', 'note']:
            iid = pg.evaluate(f"all(i=>i.kind==='{k}').sort((a,b)=>b.created_at-a.created_at)[0].id")
            pg.evaluate(f"openItemForm(S.items.get('{iid}'))"); pg.wait_for_timeout(150)
            pg.fill('.sheet [name=notes]', f'ملاحظة {k}'); save_form(pg)
            check(pg.evaluate(f"S.items.get('{iid}').notes") == f'ملاحظة {k}', f'edit {k} notes')
        iid = pg.evaluate("all(i=>i.title==='عصير')[0].id")
        pg.evaluate(f"openItemForm(S.items.get('{iid}'))"); pg.wait_for_timeout(150)
        pg.click('.sheet [data-act=del]'); pg.wait_for_timeout(200); pg.click('#cfOk'); pg.wait_for_timeout(250)
        check(pg.evaluate(f"S.items.get('{iid}').deleted") == 1, 'delete via form + confirm')

        # ---------- ICS ----------
        bid = pg.evaluate("all(i=>i.title==='عيد ميلاد تيا')[0].id")
        pg.evaluate(f"openItemForm(S.items.get('{bid}'))"); pg.wait_for_timeout(150)
        with pg.expect_download() as dl:
            pg.click('.sheet [data-act=ics]')
        ics = pathlib.Path(dl.value.path()).read_bytes().decode('utf-8')
        check('\r\n' in ics and '\n' not in ics.replace('\r\n', ''), 'ics uses CRLF')
        check(ics.count('BEGIN:VALARM') == 3, f'ics has one VALARM per remind offset ({ics.count("BEGIN:VALARM")})')
        check('RRULE:FREQ=YEARLY' in ics, 'ics yearly RRULE')
        check(re.search(r'DTSTART:\d{8}T070000Z', ics) is not None, 'ics 09:00 Cairo (07:00Z) when no time')
        check('TRIGGER:-PT10080M' in ics and 'TRIGGER:PT0M' in ics, 'ics triggers')
        (TMP / 'tia.ics').write_text(ics)
        close_sheets(pg)
        # debt payment
        did = pg.evaluate("all(i=>i.kind==='debt'&&i.title.includes('B.TECH'))[0].id")
        pg.evaluate(f"openItemForm(S.items.get('{did}'))"); pg.click('.sheet [data-act=debtPay]'); pg.fill('#payAmt', '500'); pg.click('#payGo'); pg.wait_for_timeout(200)
        check(pg.evaluate(f"S.items.get('{did}').data.paid") == 8000, 'debt payment adds to paid')

        # ---------- voice: typed ----------
        pg.click('.fab-mic'); pg.wait_for_timeout(300); shot(pg, '09-voice')
        pg.click('.sheet [data-pick=who] [data-v=leen]')
        pg.fill('#vText', 'اشتري لبن وعيش، ودفعت ٣٥٠ بنزين بالفيزا، وعيد ميلاد تيا يوم 31 ديسمبر، وعلينا 2000 لأحمد، ودوا الكحة 5 مل لمدة 3 أيام، وجدد الرخصة بكرة مستعجل')
        pg.click('[data-act=parseText]'); pg.wait_for_timeout(1200); shot(pg, '10-voice-review'); shot(pg, '10b-voice-review-full', True)
        drafts = pg.evaluate('V.drafts.map(d=>[d.kind,d.title,d.amount,d.date,d.priority,d.for_whom])')
        print('drafts:', drafts)
        kinds_found = [d[0] for d in drafts]
        for k in ['shop', 'expense', 'event', 'debt', 'med', 'task']:
            check(k in kinds_found, f'typed parse produced {k}')
        check(any(d[0] == 'expense' and d[2] == 350 for d in drafts), 'Arabic-Indic ٣٥٠ parsed as 350')
        check(any(d[0] == 'task' and d[4] == 'urgent' for d in drafts), 'مستعجل -> urgent')
        check(sum(1 for d in drafts if d[0] == 'shop') == 2, 'two shop items from "لبن وعيش"')
        pg.locator('.draft [data-df=title]').first.fill('لبن كامل الدسم')
        pg.locator('.draft [data-act=draftPriv]').nth(1).click()
        n_d = len(drafts)
        pg.locator('.draft [data-act=draftRm]').last.click(); pg.wait_for_timeout(150)
        check(pg.evaluate('V.drafts.length') == n_d - 1, 'remove draft card')
        check(pg.evaluate('V.drafts[0].title') == 'لبن كامل الدسم', 'draft edit kept after remove re-render')
        pg.locator('.draft [data-act=draftMore]').first.click(); pg.wait_for_timeout(200)
        pg.fill('.sheet [name=qty]', '3'); save_form(pg)
        check(pg.evaluate('V.drafts[0].qty') == 3, 'draft details form updates draft')
        before = count(pg, 'all().length')
        pg.click('[data-act=saveDrafts]'); pg.wait_for_timeout(500)
        check(count(pg, 'all().length') == before + n_d - 1, 'save all drafts')
        # ---------- voice: record (fake mic) ----------
        pg.click('.fab-mic'); pg.wait_for_timeout(200)
        pg.evaluate('recStart(); recStart();')  # double-tap guard
        pg.wait_for_timeout(1800); shot(pg, '11-recording')
        check(pg.evaluate("V.state") == 'rec', 'recording state with fake mic')
        secs = pg.text_content('#secs'); check(secs and secs.startswith('0:0') and secs != '0:00', f'seconds counter running ({secs})')
        pg.click('.recbig [data-act=recStop] >> nth=1'); pg.wait_for_timeout(1800); shot(pg, '12-recorded-review')
        check(pg.evaluate("V.state") == 'review' and pg.evaluate('V.drafts.length') >= 3, 'recorded audio -> demo voice -> review')
        pg.click('[data-act=voiceAgain]'); pg.wait_for_timeout(150)
        pg.click('[data-act=recStart]'); pg.wait_for_timeout(800); pg.click('[data-act=recCancel]'); pg.wait_for_timeout(500)
        check(pg.evaluate("V.state") == 'idle', 'cancel recording returns to idle')
        close_sheets(pg)

        # ---------- money ----------
        pg.click('.tab[data-tab=money]'); shot(pg, '13-money-exp'); no_overflow(pg, 'money')
        for by in ['person', 'card', 'of', 'cat']:
            pg.click(f'[data-act=expBy][data-v={by}]'); pg.wait_for_timeout(120)
            if by == 'card': shot(pg, '14-money-by-card')
        pg.click('[data-act=month][data-d="-1"]'); pg.wait_for_timeout(150); shot(pg, '15-money-lastmonth')
        check(count(pg, "document.querySelectorAll('#main .row').length") >= 10, 'last month has expenses')
        pg.click('[data-act=month][data-d="1"]')
        for sgm in ['debts', 'save', 'inv']:
            pg.click(f'[data-act=moneySeg][data-v={sgm}]'); pg.wait_for_timeout(150); shot(pg, f'16-money-{sgm}', True); no_overflow(pg, 'money-' + sgm)
        v_before = pg.evaluate("sum(all(i=>i.kind==='invest'), investValue)")
        pg.fill('#main [data-form=rates] [name=gold21]', '6000'); pg.click('#main [data-form=rates] button[type=submit]'); pg.wait_for_timeout(250)
        check(pg.evaluate('rates().gold21') == 6000 and pg.evaluate("sum(all(i=>i.kind==='invest'), investValue)") > v_before, 'rates edit revalues investments')

        # ---------- calendar ----------
        pg.click('.tab[data-tab=cal]'); shot(pg, '17-cal'); shot(pg, '17b-cal-full', True); no_overflow(pg, 'cal')
        pg.click('[data-act=calMonth][data-d="1"]'); pg.wait_for_timeout(150); shot(pg, '18-cal-next')
        pg.locator('.cal button:not(.out)').nth(14).click(); pg.wait_for_timeout(120)
        pg.click('[data-act=calMonth][data-d="-1"]'); pg.click('[data-act=calMonth][data-d="-1"]'); pg.wait_for_timeout(120)
        pg.click('[data-act=calMonth][data-d="1"]'); pg.wait_for_timeout(120)
        pg.click('[data-act=addOnDay]'); pg.click('.kinds [data-kind=event]'); pg.wait_for_timeout(150)
        check(pg.input_value('.sheet [name=date]') != '', 'add-on-day pre-fills date')
        close_sheets(pg)
        up = pg.evaluate("agenda(today(), addDays(today(),60), i=>i.kind==='event'&&i.data.type==='birthday').map(x=>[x.it.title, ageOn(x.it,x.d)])")
        check(any(t == 'عيد ميلاد تيا' and a == 2 for t, a in up), f'birthday projection with age turning ({up})')
        check(count(pg, "document.querySelectorAll('#main .row.overdue').length") >= 1, 'overdue vaccine marked red')

        # ---------- more: files ----------
        pg.click('.tab[data-tab=more]'); shot(pg, '19-files')
        pg.locator('.fcard').first.click(); pg.wait_for_timeout(250); shot(pg, '20-file-view')
        with ctx.expect_page() as pop:
            pg.click('[data-act=openFileExt]')
        pop.value.close(); close_sheets(pg)
        pg.set_input_files('#fileIn', str(ROOT / 'public' / 'icon-512.png')); pg.wait_for_timeout(300); shot(pg, '21-upload')
        nf = count(pg, "all(i=>i.kind==='file').length")
        pg.click('#upGo'); pg.wait_for_timeout(800)
        check(count(pg, "all(i=>i.kind==='file').length") == nf + 1, 'upload photo adds file')
        pdf = TMP / 'test.pdf'; pdf.write_bytes(b'%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n')
        pg.set_input_files('#fileIn', str(pdf)); pg.wait_for_timeout(200); pg.click('#upGo'); pg.wait_for_timeout(600)
        check(count(pg, "all(i=>i.kind==='file').length") == nf + 2, 'upload PDF adds file')
        shot(pg, '22-files-after')

        # ---------- settings ----------
        pg.click('[data-act=moreSeg][data-v=settings]'); shot(pg, '23-settings', True); no_overflow(pg, 'settings')
        for act in ['setInvite', 'setNotif', 'setPeople', 'setCats', 'setMethods', 'setRates', 'setExport', 'setRecovery', 'setGroq', 'setPrivate', 'setAbout']:
            pg.click(f'[data-act={act}]'); pg.wait_for_timeout(400)
            shot(pg, f'24-{act}')
            check(count(pg, 'sheets.length') == 1, f'settings sheet {act} opens')
            if act == 'setInvite':
                link = pg.text_content('.sheet .code') or ''
                check('#join=' in link, f'invite link generated ({link})'); pg.click('#cpL')
            if act == 'setNotif':
                pg.click('[data-act=pushOn]'); pg.click('[data-act=pushTest]'); pg.wait_for_timeout(300)
            if act == 'setPeople':
                pg.click('#addRow'); pg.locator('.sheet [name=name]').last.fill('تيتة'); pg.locator('.sheet [name=emoji]').last.fill('👵'); pg.click('#saveRows'); pg.wait_for_timeout(300)
                check(any(x['name'] == 'تيتة' for x in pg.evaluate('people()')), 'add person'); continue
            if act == 'setMethods':
                pg.click('#addRow'); pg.locator('.sheet [name=name]').last.fill('ميزة'); pg.click('#saveRows'); pg.wait_for_timeout(300)
                check(any(x['name'] == 'ميزة' for x in pg.evaluate('methods()')), 'add card'); continue
            if act == 'setCats':
                pg.locator('.sheet [data-act=rmRow]').last.click(); pg.click('#saveRows'); pg.wait_for_timeout(300); continue
            if act == 'setRates':
                pg.fill('.sheet [name=usd]', '55'); pg.click('.sheet button[type=submit]'); pg.wait_for_timeout(300)
                check(pg.evaluate('rates().usd') == 55, 'rates sheet save'); continue
            if act == 'setExport':
                for sec in ['money', 'lists', 'debts', 'savings', 'dates', 'all']:
                    with pg.expect_download() as dl:
                        pg.click(f'[data-act=csv][data-sec={sec}]')
                    raw = pathlib.Path(dl.value.path()).read_bytes()
                    check(raw.startswith(b'\xef\xbb\xbf') and 'العنوان'.encode() in raw, f'CSV {sec} has BOM + Arabic header')
                with pg.expect_download() as dl:
                    pg.click('[data-act=json]')
                bk = json.loads(pathlib.Path(dl.value.path()).read_text(encoding='utf-8'))
                check(len(bk['items']) > 80 and bk['version'], 'JSON backup')
            if act == 'setRecovery':
                pg.click('#showRec'); check(len(pg.text_content('.sheet .code') or '') > 10, 'recovery code shown'); pg.click('#cpRec')
            if act == 'setGroq':
                pg.fill('#gk', 'gsk_test'); pg.click('#gkSave'); pg.wait_for_timeout(300)
                check(pg.evaluate('S.settings.groq') is True, 'groq key saved flag'); continue
            if act == 'setAbout':
                pg.click('[data-act=checkUpdate]')
            close_sheets(pg)
        # import 150 items
        imp = TMP / 'notion.json'
        imp.write_text(json.dumps({'items': [{'kind': 'task', 'title': f'مهمة مستوردة {i}'} for i in range(150)] + [{'kind': 'expense', 'title': 'مصروف مستورد', 'amount': 99, 'date': '2026-11-03'}]}, ensure_ascii=False), encoding='utf-8')
        pg.set_input_files('#importIn', str(imp)); pg.wait_for_timeout(2500)
        check(count(pg, "all(i=>i.title.startsWith('مهمة مستوردة')).length") == 150, 'import 150 tasks')
        check(pg.evaluate('S.outbox.size') == 0, 'import flushed to (fake) server in chunks')
        srv = pg.evaluate("Object.values(JSON.parse(localStorage.getItem('bayt_demo_db_v1')).items).filter(i=>(i.title||'').startsWith('مهمة مستوردة')).length")
        check(srv == 150, f'fake server got all imported items ({srv})')

        # persistence across reload
        n_before = count(pg, 'all().length')
        pg.reload(); pg.wait_for_timeout(1500)
        check(count(pg, 'all().length') == n_before, 'data persists across reload')
        # offline: save goes to outbox, then flushes
        ctx.set_offline(True); pg.wait_for_timeout(200)
        pg.click('.tab[data-tab=lists]'); pg.click('.seg [data-act=listSeg][data-v=shop]')
        pg.fill('[data-form=quick] [name=q]', 'حاجة أوفلاين'); pg.press('[data-form=quick] [name=q]', 'Enter'); pg.wait_for_timeout(800)
        check(pg.evaluate('S.outbox.size') >= 1, 'offline save queued in outbox'); shot(pg, '25-offline')
        ctx.set_offline(False); pg.wait_for_timeout(1500)
        check(pg.evaluate('S.outbox.size') == 0, 'outbox flushed after online')

        # demo reset
        pg.click('[data-act=demoReset]'); pg.wait_for_timeout(200); pg.click('#cfOk'); pg.wait_for_timeout(1800)
        rc = (count(pg, "all(i=>i.title.startsWith('مهمة مستوردة')).length"), count(pg, 'all().length')); check(rc[0] == 0 and rc[1] > 80, f'demo reset restores worked example {rc}')
        shot(pg, '26-after-reset')
        ctx.close()

        # mic denied fallback
        ctx2 = ctx_new(b); ctx2.add_init_script("navigator.mediaDevices.getUserMedia = () => Promise.reject(Object.assign(new Error('denied'), {name:'NotAllowedError'}));")
        pg2 = ctx2.new_page(); wire(pg2, 'nomic'); pg2.goto(URL); pg2.wait_for_timeout(1000)
        pg2.click('.fab-mic'); pg2.click('[data-act=recStart]'); pg2.wait_for_timeout(400)
        check(pg2.evaluate("document.activeElement && document.activeElement.id") == 'vText', 'mic denied -> focus text box')
        check('المايك' in (pg2.text_content('#toast') or ''), 'mic denied toast')
        shot(pg2, '27-mic-denied'); ctx2.close()

        # localStorage unavailable (sandboxed webview): demo still saves (in memory)
        ctx4 = ctx_new(b); ctx4.add_init_script("Object.defineProperty(window, 'localStorage', {get(){ throw new DOMException('denied','SecurityError'); }});")
        pg4 = ctx4.new_page(); wire(pg4, 'nols'); pg4.goto(URL); pg4.wait_for_timeout(1500)
        check(count(pg4, 'all().length') > 80, 'demo works with localStorage blocked')
        pg4.evaluate("upsert(newItem('task',{title:'بدون تخزين'}))"); pg4.wait_for_timeout(1200)
        check(pg4.evaluate('S.outbox.size') == 0, 'saves flush to in-memory fake when storage blocked'); ctx4.close()

        # dark mode
        ctx3 = ctx_new(b, 'dark'); pg3 = ctx3.new_page(); wire(pg3, 'dark'); pg3.goto(URL); pg3.wait_for_timeout(1200)
        for t in ['home', 'lists', 'money', 'cal', 'more']:
            pg3.click(f'.tab[data-tab={t}]'); shot(pg3, f'30-dark-{t}')
        pg3.click('.fab-add'); shot(pg3, '31-dark-picker'); pg3.click('.kinds [data-kind=expense]'); shot(pg3, '32-dark-form')
        ctx3.close(); b.close()

    print(f'\nPASS {len(passes)}  FAIL {len(fails)}  ERRORS {len(errors)}')
    for e in errors: print(' ', e)
    for f in fails: print('  FAIL', f)
    return 1 if fails or errors else 0


if __name__ == '__main__':
    sys.exit(main())
