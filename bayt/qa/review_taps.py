"""Independent QA reviewer — TAP EVERY BUTTON in dist/bayt-demo.html.
For every screen (tab × segment) and every sheet opened from it (one level deep), enumerates all visible clickable
elements, clicks each one from a fresh copy of that screen, and flags: exceptions, console errors, dead buttons
(nothing observable changed: DOM, sheet stack, toast, URL, download, file chooser, popup)."""
import pathlib, sys, hashlib, json
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
DEMO = (ROOT / 'dist' / 'bayt-demo.html').as_uri()
SHOTS = ROOT / 'qa' / 'shots_review'; SHOTS.mkdir(exist_ok=True)
SCREENS = [('home', None, None), ('lists', 'listSeg', 'shop'), ('lists', 'listSeg', 'task'), ('money', 'moneySeg', 'exp'), ('money', 'moneySeg', 'debts'),
           ('money', 'moneySeg', 'save'), ('money', 'moneySeg', 'inv'), ('cal', None, None), ('more', 'moreSeg', 'files'), ('more', 'moreSeg', 'settings')]
SEGVAR = {'listSeg': 'listSeg', 'moneySeg': 'moneySeg', 'moreSeg': 'moreSeg'}
CLICKABLE = "button, [data-act], a[href], summary, label.toggle"
SKIP_ACTS = {'reboot'}  # reload only; covered separately
dead, errors, clicked = [], [], [0]
SHEET_SEEN = {}


def sheet_key(pg, t):
    return pg.evaluate("(document.querySelector('.sheet-wrap:last-child h2')||{}).textContent||''") + '|' + (t['act'] if t['act'] not in ('edit', 'toggle') else 'row')
events = {'dl': 0, 'fc': 0, 'popup': 0}


def sig(pg):
    return pg.evaluate("""() => { const strip=h=>h.replace(/ data-qa-idx="[sm][0-9]+"/g,''); const m={innerHTML: strip(document.getElementById('app').innerHTML)}; const sh=[...document.querySelectorAll('.sheet-wrap')].map(x=>strip(x.innerHTML)).join('|');
      const t=document.getElementById('toast'); const ins=[...document.querySelectorAll('input,textarea,select')].map(i=>i.type==='checkbox'?i.checked:i.value).join('|');
      return [m.innerHTML.length, m.innerHTML, sh, t.classList.contains('show')?t.textContent:'', location.href, document.querySelectorAll('.sheet-wrap').length, ins, document.body.className].join('§'); }""") + json.dumps(events)


def goto_screen(pg, tab, segk, segv):
    pg.evaluate("closeAllSheets(); const t=document.getElementById('toast'); t.classList.remove('show'); t.textContent='';")
    js = f"S.tab={json.dumps(tab)};" + (f"S.{segk}={json.dumps(segv)};" if segk else '') + "S.showDone=false; render(); window.scrollTo(0,0);"
    pg.evaluate(js); pg.wait_for_timeout(120)


def targets(pg, scope):
    return pg.evaluate(f"""(scope) => {{ const root = scope ? [...document.querySelectorAll('.sheet-wrap')].pop() : document;
      if (!root) return [];
      const els = [...root.querySelectorAll({json.dumps(CLICKABLE)})].filter(e => {{ if (!scope && e.closest('.sheet-wrap')) return false; const r=e.getBoundingClientRect(); const cs=getComputedStyle(e); return r.width>0 && r.height>0 && cs.visibility!=='hidden' && cs.display!=='none' && !e.disabled; }});
      document.querySelectorAll(scope ? '[data-qa-idx^="s"]' : '[data-qa-idx^="m"]').forEach(x => x.removeAttribute('data-qa-idx'));
      els.forEach((e,i) => e.setAttribute('data-qa-idx', (scope?'s':'m')+i));
      return els.map((e,i) => ({{i, act: e.dataset.act||'', label: (e.getAttribute('aria-label')||e.textContent||'').trim().slice(0,30), tag: e.tagName, type: e.type||''}})); }}""", scope)


def click_nth(pg, scope, i):
    loc = pg.locator(f"[data-qa-idx='{'s' if scope else 'm'}{i}']")
    loc.scroll_into_view_if_needed(timeout=3000)
    loc.click(timeout=3000)


def run_mode(b, scheme):
    ctx = b.new_context(viewport={'width': 430, 'height': 932}, device_scale_factor=3, is_mobile=True, has_touch=True, locale='ar-EG', timezone_id='Africa/Cairo', color_scheme=scheme, accept_downloads=True)
    pg = ctx.new_page()
    pg.on('pageerror', lambda e: errors.append(f'[{scheme}] pageerror {e}'))
    pg.on('console', lambda m: m.type == 'error' and errors.append(f'[{scheme}] console {m.text}'))
    pg.on('download', lambda d: events.__setitem__('dl', events['dl'] + 1))
    pg.on('filechooser', lambda f: events.__setitem__('fc', events['fc'] + 1))
    ctx.on('page', lambda p: (events.__setitem__('popup', events['popup'] + 1), p.close()))
    pg.goto(DEMO); pg.wait_for_selector('nav.tabs'); pg.wait_for_timeout(800)
    for tab, segk, segv in SCREENS:
        goto_screen(pg, tab, segk, segv)
        name = f'{scheme}-{tab}' + (f'-{segv}' if segv else '')
        pg.screenshot(path=str(SHOTS / f'tap-{name}.png'), full_page=(scheme == 'light'))
        tl = targets(pg, False)
        seen = {}
        print(f'{name}: {len(tl)} targets', flush=True)
        for t in tl:
            if t['act'] in SKIP_ACTS: continue
            k = t['act'] or t['label']
            seen[k] = seen.get(k, 0) + 1
            if seen[k] > (2 if t['act'] in ('edit', 'toggle', 'calDay', 'openFile', 'listWho') else 4): continue
            goto_screen(pg, tab, segk, segv)
            now = targets(pg, False)
            if t['i'] >= len(now) or now[t['i']]['label'] != t['label']: continue
            before = sig(pg)
            try:
                click_nth(pg, False, t['i']); clicked[0] += 1
            except Exception as e:
                errors.append(f'[{scheme}] {name} click fail {t}: {str(e).splitlines()[0]}'); continue
            pg.wait_for_timeout(220)
            if sig(pg) == before:
                dead.append(f'[{scheme}] {name}: {t}')
            # one level into a freshly opened sheet
            if scheme == 'light' and t['act'] and pg.locator('.sheet-wrap').count() == 1 and t['act'] not in ('closeSheet',) and SHEET_SEEN.setdefault(sheet_key(pg, t), 0) == 0:
                SHEET_SEEN[sheet_key(pg, t)] = 1
                sheet_name = name + '>' + (t['act'] or t['label'])
                if scheme == 'light': pg.screenshot(path=str(SHOTS / f"tap-sheet-{name}-{t['act']}-{t['i']}.png"))
                st = targets(pg, True)
                sseen = {}
                for s in st:
                    if s['act'] in SKIP_ACTS: continue
                    kk = s['act'] or s['label']
                    sseen[kk] = sseen.get(kk, 0) + 1
                    if sseen[kk] > 3: continue
                    # reopen the same sheet from scratch
                    goto_screen(pg, tab, segk, segv); targets(pg, False)
                    try: click_nth(pg, False, t['i']); pg.wait_for_timeout(300)
                    except Exception: break
                    cur = targets(pg, True)
                    if s['i'] >= len(cur) or cur[s['i']]['label'] != s['label']: continue
                    before = sig(pg)
                    try:
                        click_nth(pg, True, s['i']); clicked[0] += 1
                    except Exception as e:
                        errors.append(f'[{scheme}] {sheet_name} click fail {s}: {str(e).splitlines()[0]}'); continue
                    pg.wait_for_timeout(220)
                    if sig(pg) == before:
                        dead.append(f'[{scheme}] {sheet_name}: {s}')
    ctx.close()


with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome')
    run_mode(b, 'light')
    run_mode(b, 'dark')
    b.close()
print(f'clicked {clicked[0]} elements; downloads={events["dl"]} filechoosers={events["fc"]} popups={events["popup"]}')
print(f'DEAD ({len(dead)}):'); [print(' ', d) for d in dead]
print(f'ERRORS ({len(errors)}):'); [print(' ', e) for e in errors[:60]]
sys.exit(1 if dead or errors else 0)
