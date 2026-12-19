# بيتنا — family app spec (contract between backend and frontend)

Owner: Momen (iPhone 14 Pro Max, iOS 26) and his wife Taqa (same phone, iOS 26). Arabic (Egyptian) RTL UI. Free. One Cloudflare Worker serves everything.

## Layout (folder `bayt/` inside repo MomenFouad93/family-budget)
```
bayt/
  wrangler.jsonc        # name "bayt", main src/worker.js, assets ./public, D1 "DB", KV "FILES", AI "AI", cron hourly
  package.json          # scripts.deploy = "wrangler deploy", devDependencies wrangler ^4.45; cloudflare.bindings descriptions
  src/worker.js         # API + cron + web push. NO npm dependencies (pure JS + WebCrypto).
  public/index.html     # the whole app (HTML+CSS+JS inline). No external CDNs.
  public/sw.js          # service worker: network-first for navigations and /index.html, cache fallback offline; never caches /api
  public/manifest.webmanifest, public/icon-192.png, public/icon-512.png, public/icon-180.png
  build_demo.py         # produces dist/bayt-demo.html = index.html with window.BAYT_DEMO=true (fake backend in localStorage + worked example)
  test/                 # node tests (node:sqlite as D1 mock, Map as KV, stub AI)
  README.md             # Arabic setup steps + Deploy to Cloudflare button
```
wrangler.jsonc bindings have NO ids (Cloudflare auto-provisions D1/KV on deploy):
```
{ "name":"bayt", "main":"src/worker.js", "compatibility_date":"2025-09-01",
  "assets":{"directory":"./public","binding":"ASSETS","not_found_handling":"single-page-application","run_worker_first":["/api/*"]},
  "d1_databases":[{"binding":"DB","database_name":"bayt-db"}],
  "kv_namespaces":[{"binding":"FILES"}],
  "ai":{"binding":"AI"},
  "triggers":{"crons":["*/30 * * * *"]},
  "observability":{"enabled":true} }
```
The worker creates its tables itself on first request (`CREATE TABLE IF NOT EXISTS`, memoised per isolate). No migrations step, no secrets required.

## Auth (no accounts, no passwords)
- `GET /api/state` → `{setup:bool}` (setup=false when no users exist).
- `POST /api/setup {name}` → only if no users. Creates user (role "admin"), returns `{token,user}`.
- `POST /api/invite` (auth) → `{code}` one-time 7-day code. Link is `<origin>/#join=<code>`.
- `POST /api/join {code,name}` → `{token,user}`.
- All other `/api/*` need header `Authorization: Bearer <token>`. Token = 32 random bytes base64url; DB stores SHA-256 hash only. 401 → client shows "this phone is not linked".
- `GET /api/me` → `{user, users:[{id,name}], settings}`.
- A user can create a "recovery code" = their token shown once in settings so they can re-link a new phone (`POST /api/relink {token}` just validates).

## Data model (D1)
```
users(id TEXT PK, name, token_hash UNIQUE, role, created_at)
invites(code PK, created_by, expires_at, used_by)
items(id TEXT PK, kind, title, for_whom, amount REAL, currency, qty REAL, unit,
      date TEXT, time TEXT, repeat TEXT, remind TEXT, status TEXT, priority TEXT,
      category, method, paid_by, money_of, notes, data TEXT, private INTEGER DEFAULT 0,
      created_by, created_at INTEGER, updated_at INTEGER, deleted INTEGER DEFAULT 0)
settings(key PK, value TEXT)          -- JSON values: people, cats, methods, rates, groq_key, vapid
push_subs(endpoint PK, user_id, keys TEXT, created_at)
push_log(key PK, sent_at)             -- key = itemId|occurrenceDate|offsetMinutes
```
Item fields (all strings unless noted; ids are client-generated `crypto.randomUUID()`):
- `kind`: `shop` (to buy), `task` (to do / pending), `expense`, `income`, `debt`, `saving`, `invest`, `event` (birthday/anniversary/appointment/bill), `vaccine`, `med`, `note`, `file`.
- `for_whom`: person id from settings.people (default people: `home` البيت 🏠, `momen` مؤمن, `taqa` تقى, `leen` لين, `tia` تيا). Admin can add people.
- `date` YYYY-MM-DD (expense date, due date, event date, vaccine due, med start, invest buy date, saving deadline). `time` HH:MM optional.
- `repeat`: `none|daily|weekly|monthly|yearly`.
- `remind`: JSON array of minutes before the occurrence, e.g. `[20160,10080,4320,1440,0]`. For items without time, occurrence = 09:00 Africa/Cairo on that date.
- `status`: `open|done`. `priority`: `normal|important|urgent`.
- Money: `amount`, `currency` (`EGP` default, `USD`, `EUR`, `SAR`, `g` for gold grams), `category`, `method` (card/cash from settings.methods), `paid_by` (person id), `money_of` (`personal|home|outside`).
- `data` JSON extras by kind:
  - debt: `{dir:"we_owe"|"owed_to_us", party:"name", paid:number}`
  - saving: `{target:number, saved:number}`
  - invest: `{type:"gold"|"usd"|"certificate"|"savings"|"stocks"|"other", grams, karat, rate, maturity:"YYYY-MM-DD", bank, returnPct}`
  - vaccine: `{dose:"", card_date:""}` (for_whom = child)
  - med: `{dose:"", times:["08:00","20:00"], until:"YYYY-MM-DD"}` (repeat daily, reminders at each time)
  - event: `{type:"birthday"|"anniversary"|"appointment"|"bill"|"other", year:1996}` (year of birth → age)
  - file: `{key, name, mime, size}`
- `private=1` → only `created_by` ever receives it (server filters in sync and push). UI label "خاص بيا".

## Sync API
- `GET /api/sync?since=<ms>` → `{now, items:[...changed since, incl. deleted tombstones], settings}`. Server excludes private items of other users.
- `POST /api/items {items:[...]}` → upsert; last write wins on `updated_at`; server sets created_by on insert, ignores attempts to edit others' private items. Returns `{ok, now}`.
- Delete = upsert with `deleted:1`.
- `POST /api/settings {key,value}` (admin or any user for people/cats/methods/rates; `groq_key` write-only, never returned, `me.settings.groq=true/false`).
- Client keeps a full local copy (IndexedDB, fallback localStorage) + outbox queue; works offline; syncs on open, every 20 s while visible, on `online`, after each save.

## Files
- `POST /api/files` (multipart `file`, fields `title, for_whom, private`) → stores bytes in KV `FILES` under `f/<uuid>` (max 20 MB, metadata mime/name) and creates item kind=file. Returns item.
- `GET /api/files/<key>?t=<token>` streams it with Content-Type (token in query so <img>/<a> work).
- Export: client builds CSV (Excel-openable, UTF-8 BOM) per section and a full JSON backup; JSON import (used for the one-time Notion import file).

## Voice / smart input
- `POST /api/voice` (body = audio blob, header `X-Who: <personId optional>`) → transcribe → parse. Returns `{text, items:[draft items]}`.
- `POST /api/parse {text, who}` → `{text, items}`.
- Transcription: if settings.groq_key → Groq `whisper-large-v3` (language ar). Else Workers AI `@cf/openai/whisper-large-v3-turbo` with `{audio: base64, language:"ar"}`; fallback `@cf/openai/whisper` with `{audio:[...bytes]}`.
- Parsing: if groq_key → Groq `openai/gpt-oss-120b` with `response_format` json_schema. Else Workers AI `@cf/openai/gpt-oss-120b`, fallback `@cf/meta/llama-3.3-70b-instruct-fp8-fast`; ask for JSON only and extract the JSON robustly (strip think blocks/fences, balanced brace scan).
- Prompt gives today's date (Africa/Cairo), weekday, people ids+names, categories, methods, and the item schema. Understands mixed Egyptian Arabic/English, Arabic/Eastern digits, "بكرة/بعد بكرة/الخميس الجاي/أول الشهر", "اشتري" → shop, "دفعت/صرفت" → expense, "علينا/استلفت" → debt we_owe, "ليا عند/سلفت" → owed_to_us, "حوش" → saving, "جرام دهب/شهادة" → invest, "عيد ميلاد" → event yearly, "دوا/حباية" → med, "مستعجل/ضروري" → priority urgent. Several items in one sentence → several drafts. If the user chose a person ("لمين") before recording, default for_whom = that person.
- Server sanitises every draft: whitelist kinds/enums, numbers parsed, dates validated, max 15 items. Nothing is saved until the user taps save on the review cards.

## Notifications (cron every 30 min)
- VAPID keys generated on first use (ECDSA P-256, stored in settings.vapid as JWK). `GET /api/push/key` → base64url public key. `POST /api/push/subscribe {subscription}` / `POST /api/push/unsubscribe`.
- Web Push payload encryption: RFC 8291 aes128gcm, VAPID JWT ES256 (RFC 8292). Pure WebCrypto. Remove subs that return 404/410.
- Cron: for every non-deleted open item with remind offsets (and every med time), compute occurrences in a window (now-35 min, now]; for each (occurrence - offset) in window not in push_log → send to all subscriptions of users allowed to see the item (private → creator only). Title: emoji + title; body: "النهارده"/"بكرة"/"بعد 3 أيام" + who + amount.
- Daily digest at 09:00 Cairo: "النهارده: …" listing urgent tasks, items due today, birthdays today.
- Timezone: Africa/Cairo via Intl (Egypt has DST). 
- `POST /api/push/test` sends a test notification to the caller.
- iPhone: push works only after "Add to Home Screen" and opening from the icon; permission asked from a button tap. Client shows that guidance.
- Per-item "📅 ضيفه لتقويم الآيفون" downloads a one-event .ics with VALARMs (native alarm-grade alert) for must-not-miss items.

## UI (public/index.html)
Arabic RTL, system font, warm clean look, large touch targets, dark mode via prefers-color-scheme. Bottom tabs:
1. **الرئيسية** — greeting; cards: مستعجل، النهارده، الأسبوع ده (from all kinds with dates), قايمة المشتريات (top), مصروف الشهر vs last month, علينا/لينا totals, next birthdays.
2. **القوائم** — segmented: مشتريات / مهام. Filter chips by person (الكل، البيت، مؤمن، تقى، لين، تيا). Check to mark done (done items fold down, "مسح المنتهي"). Swipe-free: tap opens edit sheet.
3. **الفلوس** — segmented: المصاريف (month picker, totals by category/person/card/money_of, list), علينا ولينا, الحوشات (progress bars), الاستثمارات (total value in EGP using settings.rates {usd, eur, sar, gold24, gold21, gold18}, editable rates card, maturity dates).
4. **المواعيد** — month calendar grid with colored dots (birthdays, vaccines, meds, bills, tasks with dates, invest maturity); tap a day → list. Below: upcoming list (next 60 days, yearly items projected) + sections التطعيمات (per child, overdue in red) and الأدوية.
5. **المزيد** — الملفات (upload photo/PDF, grid, open), الإعدادات (people, categories, cards, rates, notifications enable/test, invite Taqa link + QR-free copy button, recovery code, Groq key optional, export CSV/JSON, import JSON, "خاص بيا" explanation, about/version).
Global: big round mic button (bottom center, above tabs) → sheet: "لمين؟" chips → hold-to-talk or tap-to-start/stop (MediaRecorder, prefer audio/mp4 on iOS), also a text box ("أو اكتب"). Shows transcript + review cards (kind icon, title, لمين, amount, date, priority, private toggle; each editable; remove card) → "سجّل الكل". "+" add button opens manual form with kind picker. Every form has a "خاص بيا 🔒" toggle.
Toasts, empty states with helpful examples, skeleton while first sync. Update check: on load and every 30 min compare `/api/version` with built-in VERSION; if different, `location.reload()` once (sw is network-first so new version loads). Version string injected by worker? → Keep `const VERSION` in index.html and `/api/version` returns worker constant; both bumped together on every release.

## Demo (dist/bayt-demo.html)
Same index.html with `window.BAYT_DEMO=true`: a fake API in localStorage seeded with a full worked example (family of 5, a month of expenses, shopping lists, tasks incl. urgent, debts both ways, 2 savings goals, gold/usd/certificate investments, birthdays, لين/تيا vaccines, a medicine, 2 files as data-URL images). Voice in demo uses a canned parse of the typed text (simple keyword rules) so the flow can be tried. A banner "نسخة تجريبية" + "ابدأ من جديد" reset button.
