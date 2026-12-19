// بيتنا — family organizer backend (Cloudflare Worker, ES module, no npm dependencies).
// API (/api/*) + cron reminders + Web Push (RFC 8291 aes128gcm, RFC 8292 VAPID) on D1 + KV + Workers AI.
// Everything else is served from ./public through env.ASSETS.

const VERSION = '2026.12.19-1';
const TZ = 'Africa/Cairo';
const DAY = 86400000;
const MIN = 60000;
const MAX_FILE = 20 * 1024 * 1024;
const MAX_AUDIO = 15 * 1024 * 1024;
const MAX_ITEMS_PER_POST = 500;
const BATCH_CHUNK = 50; // statements per D1 batch call
const SYNC_OVERLAP = 10000; // ms of overlap on incremental sync (covers in-flight writes)
const CRON_WINDOW = 35 * MIN;

const KINDS = ['shop', 'task', 'expense', 'income', 'debt', 'saving', 'invest', 'event', 'vaccine', 'med', 'note', 'file'];
const CURRENCIES = ['EGP', 'USD', 'EUR', 'SAR', 'g'];
const REPEATS = ['none', 'daily', 'weekly', 'monthly', 'yearly'];
const STATUSES = ['open', 'done'];
const PRIORITIES = ['normal', 'important', 'urgent'];
const MONEY_OF = ['personal', 'home', 'outside'];
const DEBT_DIRS = ['we_owe', 'owed_to_us'];
const INVEST_TYPES = ['gold', 'usd', 'certificate', 'savings', 'stocks', 'other'];
const EVENT_TYPES = ['birthday', 'anniversary', 'appointment', 'bill', 'other'];

const DEFAULT_SETTINGS = {
  people: [
    { id: 'home', name: 'البيت', emoji: '🏠' },
    { id: 'momen', name: 'مؤمن', emoji: '👨' },
    { id: 'taqa', name: 'تقى', emoji: '👩' },
    { id: 'leen', name: 'لين', emoji: '👧' },
    { id: 'tia', name: 'تيا', emoji: '👶' },
  ],
  cats: ['أكل وبقالة', 'بيت وفواتير', 'مواصلات وبنزين', 'صحة ودوا', 'أطفال', 'لبس', 'تعليم', 'خروجات', 'هدايا ومناسبات', 'أخرى'],
  methods: ['كاش', 'كريدت', 'ديبت', 'إنستاباي'],
  rates: { usd: 0, eur: 0, sar: 0, gold24: 0, gold21: 0, gold18: 0 },
};
const SHARED_SETTING_KEYS = ['people', 'cats', 'methods', 'rates'];
const EXTRA_SETTING_KEY = /^(ui|pref)_[a-z0-9_]{1,40}$/;

const COLS = ['id', 'kind', 'title', 'for_whom', 'amount', 'currency', 'qty', 'unit', 'date', 'time', 'repeat', 'remind', 'status', 'priority',
  'category', 'method', 'paid_by', 'money_of', 'notes', 'data', 'private', 'created_by', 'created_at', 'updated_at', 'deleted', 'rev'];

/* ============================== helpers ============================== */

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (m) => new HttpError(400, m);

function json(o, status = 200, extra = {}) {
  return new Response(JSON.stringify(o), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra },
  });
}
const enc = new TextEncoder();
const u8 = (x) => (x instanceof Uint8Array ? x : new Uint8Array(x));
function concat(...parts) {
  const arrs = parts.map((p) => (typeof p === 'string' ? enc.encode(p) : u8(p)));
  const out = new Uint8Array(arrs.reduce((n, a) => n + a.length, 0));
  let o = 0;
  for (const a of arrs) { out.set(a, o); o += a.length; }
  return out;
}
function b64(bytes) {
  const u = u8(bytes);
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
  return btoa(s);
}
const b64url = (bytes) => b64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function unb64url(s) {
  const t = String(s).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(t + '='.repeat((4 - (t.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
const randBytes = (n) => crypto.getRandomValues(new Uint8Array(n));
async function sha256hex(s) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s)));
  return [...h].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function parseJSON(s, d) {
  if (s == null || s === '') return d;
  if (typeof s !== 'string') return s;
  try { return JSON.parse(s); } catch { return d; }
}
const str = (v, n = 200) => (typeof v === 'string' ? v.trim().slice(0, n) : typeof v === 'number' && isFinite(v) ? String(v).slice(0, n) : '');
const pick = (v, list, d) => (list.includes(v) ? v : d);
const nul = (v) => (v === undefined ? null : v);
function numOr(v) {
  if (typeof v === 'number') return isFinite(v) ? v : null;
  if (typeof v !== 'string') return null;
  const t = v.replace(/[٠-٩]/g, (c) => '٠١٢٣٤٥٦٧٨٩'.indexOf(c)).replace(/[۰-۹]/g, (c) => '۰۱۲۳۴۵۶۷۸۹'.indexOf(c))
    .replace(/٫/g, '.').replace(/[,٬\s]/g, '');
  if (!/^-?\d*\.?\d+$/.test(t)) return null;
  const n = parseFloat(t);
  return isFinite(n) ? n : null;
}
function isDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  if (y < 1900 || y > 2200) return false;
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}
function normTime(v) {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(v == null ? '' : v).trim());
  return m ? m[1].padStart(2, '0') + ':' + m[2] : '';
}

/* ============================== time (Africa/Cairo, DST aware) ============================== */

const cairoFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
});
// Intl is the expensive part of cron on a 10 ms CPU budget → memoise per isolate (bounded).
const partsCache = new Map();
const utcCache = new Map();
function cairoParts(ms) {
  let c = partsCache.get(ms);
  if (!c) {
    if (partsCache.size > 20000) partsCache.clear();
    c = cairoPartsRaw(ms);
    partsCache.set(ms, c);
  }
  return c;
}
function cairoPartsRaw(ms) {
  const p = {};
  for (const x of cairoFmt.formatToParts(new Date(ms))) p[x.type] = x.value;
  const hour = p.hour === '24' ? '00' : p.hour;
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${hour}:${p.minute}`, y: +p.year, m: +p.month, d: +p.day, h: +hour, mi: +p.minute, s: +p.second };
}
function cairoOffset(ms) { // minutes ahead of UTC at instant ms
  const p = cairoParts(ms);
  const wall = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s);
  return Math.round((wall - Math.floor(ms / 1000) * 1000) / MIN);
}
// Cairo wall-clock date+time → UTC ms. Two-pass offset: non-existent times (spring gap) move forward;
// ambiguous times (autumn repeat) resolve to the later (standard-time) instant.
function cairoToUtc(date, time = '09:00') {
  const k = date + 'T' + time;
  let v = utcCache.get(k);
  if (v === undefined) {
    if (utcCache.size > 20000) utcCache.clear();
    v = cairoToUtcRaw(date, time);
    utcCache.set(k, v);
  }
  return v;
}
function cairoToUtcRaw(date, time) {
  const [y, m, d] = date.split('-').map(Number);
  const [h, mi] = (normTime(time) || '09:00').split(':').map(Number);
  const guess = Date.UTC(y, m - 1, d, h, mi);
  const t1 = guess - cairoOffset(guess) * MIN;
  return guess - cairoOffset(t1) * MIN;
}
const cairoToday = (ms = Date.now()) => cairoParts(ms).date;
function addDays(date, n) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
function daysBetween(a, b) { // b - a in days
  const p = (s) => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d); };
  return Math.round((p(b) - p(a)) / DAY);
}
const dim = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate(); // m: 1..12
const WEEKDAYS = ['الأحد', 'الاتنين', 'التلات', 'الأربع', 'الخميس', 'الجمعة', 'السبت'];
const weekday = (date) => WEEKDAYS[new Date(date + 'T00:00:00Z').getUTCDay()];

/* ============================== recurrence ============================== */

// The date the item's schedule is anchored on (invest → maturity date).
function anchorDate(item) {
  if (item.kind === 'invest') {
    const mt = item.data && item.data.maturity;
    return isDate(mt) ? mt : '';
  }
  return isDate(item.date) ? item.date : '';
}
function effRepeat(item) {
  if (item.kind === 'med' && (!item.repeat || item.repeat === 'none')) return 'daily';
  return pick(item.repeat, REPEATS, 'none');
}
function occursOn(item, date) {
  const start = anchorDate(item);
  if (!start || date < start) return false;
  if (item.kind === 'med') {
    const until = item.data && item.data.until;
    if (isDate(until) && date > until) return false;
  }
  const [sy, sm, sd] = start.split('-').map(Number);
  const [y, m, d] = date.split('-').map(Number);
  switch (effRepeat(item)) {
    case 'none': return date === start;
    case 'daily': return true;
    case 'weekly': return daysBetween(start, date) % 7 === 0;
    case 'monthly': return d === Math.min(sd, dim(y, m));
    case 'yearly': return m === sm && d === Math.min(sd, dim(y, m)); // Feb 29 → Feb 28 in non-leap years
    default: return false;
  }
}
function itemTimes(item) {
  if (item.kind === 'med') {
    const ts = (Array.isArray(item.data && item.data.times) ? item.data.times : []).map(normTime).filter(Boolean);
    if (ts.length) return [...new Set(ts)];
  }
  return [normTime(item.time) || '09:00'];
}
function remindOffsets(item) {
  let r = Array.isArray(item.remind) ? item.remind : parseJSON(item.remind, []);
  if (!Array.isArray(r)) r = [];
  r = [...new Set(r.map(Number).filter((x) => Number.isInteger(x) && x >= 0 && x <= 525600))];
  if (!r.length && item.kind === 'med') r = [0];
  return r;
}
// All reminders of `item` whose fire time (occurrence - offset) is in (lo, hi].
function dueReminders(item, lo, hi) {
  const out = [];
  for (const off of remindOffsets(item)) {
    const a = lo + off * MIN, b = hi + off * MIN; // occurrence instant window
    const dates = new Set([cairoParts(a).date, cairoParts(b).date]); // a 35-min window touches at most 2 local dates
    for (const date of dates) {
      if (!occursOn(item, date)) continue;
      for (const time of itemTimes(item)) {
        const at = cairoToUtc(date, time);
        const fire = at - off * MIN;
        if (fire > lo && fire <= hi) out.push({ date, time, offset: off, at, fire });
      }
    }
  }
  return out;
}

/* ============================== database ============================== */

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT, token_hash TEXT UNIQUE, role TEXT, created_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS invites (code TEXT PRIMARY KEY, created_by TEXT, expires_at INTEGER, used_by TEXT)`,
  `CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, kind TEXT, title TEXT, for_whom TEXT, amount REAL, currency TEXT, qty REAL, unit TEXT,
    "date" TEXT, "time" TEXT, "repeat" TEXT, remind TEXT, status TEXT, priority TEXT, category TEXT, method TEXT, paid_by TEXT, money_of TEXT,
    notes TEXT, data TEXT, private INTEGER DEFAULT 0, created_by TEXT, created_at INTEGER, updated_at INTEGER, deleted INTEGER DEFAULT 0, rev INTEGER DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS items_rev ON items(rev)`,
  `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)`,
  `CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, user_id TEXT, keys TEXT, created_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS push_log (key TEXT PRIMARY KEY, sent_at INTEGER)`,
];
const schemaReady = new WeakMap();
function ensureSchema(env) {
  let p = schemaReady.get(env.DB);
  if (!p) {
    p = env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s))).catch((e) => { schemaReady.delete(env.DB); throw e; });
    schemaReady.set(env.DB, p);
  }
  return p;
}
const q = (env, sql, ...args) => env.DB.prepare(sql).bind(...args.map(nul));
const all = async (env, sql, ...args) => (await q(env, sql, ...args).all()).results || [];
const first = (env, sql, ...args) => q(env, sql, ...args).first();
async function runBatch(env, stmts) {
  const res = [];
  for (let i = 0; i < stmts.length; i += BATCH_CHUNK) res.push(...(await env.DB.batch(stmts.slice(i, i + BATCH_CHUNK))));
  return res;
}
const changes = (r) => (r && r.meta && (r.meta.changes ?? r.meta.rows_written)) || 0;

/* ============================== settings ============================== */

async function readSettings(env) {
  const rows = await all(env, 'SELECT key, value FROM settings');
  const raw = {};
  for (const r of rows) raw[r.key] = parseJSON(r.value, null);
  return raw;
}
function publicSettings(raw) {
  const out = {};
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) out[k] = raw[k] != null ? raw[k] : v;
  for (const [k, v] of Object.entries(raw)) if (EXTRA_SETTING_KEY.test(k)) out[k] = v;
  out.groq = !!(raw.groq_key && String(raw.groq_key).trim());
  return out;
}
const setSetting = (env, key, value) =>
  q(env, 'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, JSON.stringify(value)).run();

/* ============================== auth ============================== */

const userOut = (u) => ({ id: u.id, name: u.name, role: u.role });
function bearer(req) {
  const h = req.headers.get('Authorization') || '';
  const m = /^Bearer\s+(\S+)$/i.exec(h);
  return m ? m[1] : '';
}
async function userByToken(env, token) {
  if (!token || token.length < 20 || token.length > 100) return null;
  return first(env, 'SELECT id, name, role FROM users WHERE token_hash = ?', await sha256hex(token));
}
// Read-only "file token" for <img src>/links: derived from the stored token hash, so a URL that leaks
// (browser history, shared link, request logs) opens files only — it is not the account token.
const fileTokenOf = (tokenHash) => sha256hex('bayt-files|' + tokenHash);
async function userByFileToken(env, f) {
  if (!/^[0-9a-f]{64}$/.test(f || '')) return null;
  for (const u of await all(env, 'SELECT id, name, role, token_hash FROM users')) if ((await fileTokenOf(u.token_hash)) === f) return { id: u.id, name: u.name, role: u.role };
  return null;
}
async function requireUser(env, req, url, allowQuery = false) {
  if (allowQuery && !bearer(req) && url.searchParams.get('f')) {
    const fu = await userByFileToken(env, url.searchParams.get('f'));
    if (!fu) throw new HttpError(401, 'not linked');
    return fu;
  }
  const tok = bearer(req) || (allowQuery ? url.searchParams.get('t') || '' : '');
  const u = await userByToken(env, tok);
  if (!u) throw new HttpError(401, 'not linked');
  return u;
}
async function body(req) {
  try { const o = await req.json(); return o && typeof o === 'object' ? o : {}; } catch { throw bad('invalid JSON'); }
}
const cleanName = (n) => str(n, 40);
const newToken = () => b64url(randBytes(32));
function inviteCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return [...randBytes(12)].map((b) => A[b & 31]).join('');
}

async function apiSetup(env, req) {
  const b = await body(req);
  const name = cleanName(b.name);
  if (!name) throw bad('name required');
  const token = newToken();
  const user = { id: crypto.randomUUID(), name, role: 'admin' };
  const r = await q(env, 'INSERT INTO users (id, name, token_hash, role, created_at) SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM users)',
    user.id, name, await sha256hex(token), 'admin', Date.now()).run();
  if (!changes(r)) throw new HttpError(409, 'already set up');
  return json({ token, user });
}
async function apiInvite(env, user) {
  const code = inviteCode();
  await q(env, 'INSERT INTO invites (code, created_by, expires_at, used_by) VALUES (?, ?, ?, NULL)', code, user.id, Date.now() + 7 * DAY).run();
  return json({ code, expires_at: Date.now() + 7 * DAY });
}
async function apiJoin(env, req) {
  const b = await body(req);
  const code = str(b.code, 40).toUpperCase();
  const name = cleanName(b.name);
  if (!code || !name) throw bad('code and name required');
  const id = crypto.randomUUID();
  const r = await q(env, 'UPDATE invites SET used_by = ? WHERE code = ? AND used_by IS NULL AND expires_at > ?', id, code, Date.now()).run();
  if (!changes(r)) throw new HttpError(410, 'invalid or expired code');
  const token = newToken();
  await q(env, 'INSERT INTO users (id, name, token_hash, role, created_at) VALUES (?, ?, ?, ?, ?)', id, name, await sha256hex(token), 'member', Date.now()).run();
  return json({ token, user: { id, name, role: 'member' } });
}
async function apiRelink(env, req) {
  const b = await body(req);
  const u = await userByToken(env, str(b.token, 200));
  if (!u) throw new HttpError(401, 'not linked');
  return json({ ok: true, user: userOut(u) });
}
async function apiMe(env, req, user) {
  const users = await all(env, 'SELECT id, name, role FROM users ORDER BY created_at');
  const ftok = await fileTokenOf(await sha256hex(bearer(req)));
  return json({ ftok, user: userOut(user), users: users.map((u) => ({ id: u.id, name: u.name, role: u.role })), settings: publicSettings(await readSettings(env)) });
}
async function apiSettings(env, req, user) {
  const b = await body(req);
  const key = String(b.key || '');
  if (key === 'groq_key') {
    if (user.role !== 'admin') throw new HttpError(403, 'admin only');
    const v = str(b.value, 300);
    if (v) await setSetting(env, 'groq_key', v);
    else await q(env, 'DELETE FROM settings WHERE key = ?', 'groq_key').run();
    return json({ ok: true, groq: !!v });
  }
  if (!SHARED_SETTING_KEYS.includes(key) && !EXTRA_SETTING_KEY.test(key)) throw bad('unknown setting');
  const v = b.value;
  if (v === undefined) throw bad('value required');
  if (key === 'people' || key === 'cats' || key === 'methods') { if (!Array.isArray(v)) throw bad(key + ' must be an array'); }
  if (key === 'rates' && (!v || typeof v !== 'object' || Array.isArray(v))) throw bad('rates must be an object');
  if (JSON.stringify(v).length > 65536) throw new HttpError(413, 'too large');
  await setSetting(env, key, v);
  return json({ ok: true, settings: publicSettings(await readSettings(env)) });
}

/* ============================== items & sync ============================== */

function rowOut(r) {
  return {
    id: r.id, kind: r.kind, title: r.title ?? '', for_whom: r.for_whom ?? '', amount: r.amount ?? null, currency: r.currency ?? 'EGP',
    qty: r.qty ?? null, unit: r.unit ?? '', date: r.date ?? '', time: r.time ?? '', repeat: r.repeat || 'none',
    remind: parseJSON(r.remind, []), status: r.status || 'open', priority: r.priority || 'normal', category: r.category ?? '',
    method: r.method ?? '', paid_by: r.paid_by ?? '', money_of: r.money_of ?? '', notes: r.notes ?? '', data: parseJSON(r.data, {}),
    private: r.private ? 1 : 0, created_by: r.created_by ?? '', created_at: r.created_at ?? 0, updated_at: r.updated_at ?? 0, deleted: r.deleted ? 1 : 0,
  };
}
function cleanRemind(v) {
  const a = Array.isArray(v) ? v : parseJSON(v, []);
  if (!Array.isArray(a)) return [];
  return [...new Set(a.map(Number).filter((x) => Number.isInteger(x) && x >= 0 && x <= 525600))].sort((x, y) => y - x).slice(0, 12);
}
function cleanData(v) {
  const o = typeof v === 'string' ? parseJSON(v, {}) : v;
  if (!o || typeof o !== 'object' || Array.isArray(o)) return {};
  return JSON.stringify(o).length > 20000 ? {} : o;
}
// Normalise an incoming item; returns null if unusable.
function normItem(raw, user, now) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(raw.id) ? raw.id : null;
  const kind = pick(raw.kind, KINDS, null);
  if (!id || !kind) return null;
  const n = (v) => numOr(v);
  const ts = (v, d) => (typeof v === 'number' && isFinite(v) && v > 0 ? Math.floor(v) : d);
  return {
    id, kind,
    title: str(raw.title, 300), for_whom: str(raw.for_whom, 40), amount: n(raw.amount), currency: pick(raw.currency, CURRENCIES, 'EGP'),
    qty: n(raw.qty), unit: str(raw.unit, 30), date: isDate(raw.date) ? raw.date : '', time: normTime(raw.time),
    repeat: pick(raw.repeat, REPEATS, 'none'), remind: JSON.stringify(cleanRemind(raw.remind)), status: pick(raw.status, STATUSES, 'open'),
    priority: pick(raw.priority, PRIORITIES, 'normal'), category: str(raw.category, 60), method: str(raw.method, 60), paid_by: str(raw.paid_by, 40),
    money_of: pick(raw.money_of, MONEY_OF, ''), notes: str(raw.notes, 5000), data: JSON.stringify(cleanData(raw.data)),
    private: raw.private === 1 || raw.private === true || raw.private === '1' ? 1 : 0,
    created_by: user.id, created_at: ts(raw.created_at, now),
    updated_at: Math.min(ts(raw.updated_at, now), now + 5 * MIN), // clamp future clocks
    deleted: raw.deleted === 1 || raw.deleted === true || raw.deleted === '1' ? 1 : 0,
    rev: now,
  };
}
// Last-write-wins on updated_at, created_by never changes, others' private items untouchable,
// and only the creator may flip the private flag — all in one atomic statement.
const UPSERT_SQL = `INSERT INTO items (${COLS.map((c) => `"${c}"`).join(', ')}) VALUES (${COLS.map(() => '?').join(', ')})
ON CONFLICT(id) DO UPDATE SET ${COLS.filter((c) => !['id', 'created_by', 'created_at', 'private'].includes(c)).map((c) => `"${c}" = excluded."${c}"`).join(', ')},
  private = CASE WHEN items.created_by = excluded.created_by THEN excluded.private ELSE items.private END
WHERE excluded.updated_at > items.updated_at AND (items.private = 0 OR items.created_by = excluded.created_by)`;
const upsertStmt = (env, it) => q(env, UPSERT_SQL, ...COLS.map((c) => it[c]));

async function apiItems(env, req, user) {
  const b = await body(req);
  const list = Array.isArray(b.items) ? b.items : Array.isArray(b) ? b : null;
  if (!list) throw bad('items array required');
  if (list.length > MAX_ITEMS_PER_POST) throw new HttpError(413, 'too many items (max ' + MAX_ITEMS_PER_POST + ')');
  const now = Date.now();
  const norm = [];
  const rejected = [];
  for (const raw of list) {
    const it = normItem(raw, user, now);
    if (it) norm.push(it); else rejected.push(raw && raw.id ? String(raw.id).slice(0, 80) : null);
  }
  const res = await runBatch(env, norm.map((it) => upsertStmt(env, it)));
  const applied = res.filter((r) => changes(r) > 0).length;
  // Writes that lost last-write-wins (e.g. a phone with a slow clock) never bump `rev`, so incremental sync would
  // never correct the sender's local copy. Return the server's current version of those rows so the client converges.
  const lostIds = norm.filter((it, i) => !(changes(res[i]) > 0)).map((it) => it.id);
  const current = [];
  for (let i = 0; i < lostIds.length; i += 90) {
    const ids = lostIds.slice(i, i + 90);
    const rows = await all(env, `SELECT * FROM items WHERE id IN (${ids.map(() => '?').join(',')})`, ...ids);
    for (const r of rows) current.push(r.private && r.created_by !== user.id ? { id: r.id, deleted: 1, updated_at: r.updated_at ?? 0 } : rowOut(r));
  }
  return json({ ok: true, now, applied, skipped: norm.length - applied, rejected, current });
}
async function apiSync(env, url, user) {
  const now = Date.now();
  const since = Math.max(0, Number(url.searchParams.get('since')) || 0);
  if (since > 0) {
    const rows = await all(env, 'SELECT * FROM items WHERE rev > ? ORDER BY rev', since - SYNC_OVERLAP);
    // Someone else's private item that changed (e.g. a shared item just made private) → id-only tombstone, no content.
    const items = rows.map((r) => (r.private && r.created_by !== user.id ? { id: r.id, deleted: 1, updated_at: r.updated_at ?? 0 } : rowOut(r)));
    return json({ now, items, settings: publicSettings(await readSettings(env)) });
  }
  const rows = await all(env, 'SELECT * FROM items WHERE deleted = 0 AND (private = 0 OR created_by = ?) ORDER BY rev', user.id);
  return json({ now, items: rows.map(rowOut), settings: publicSettings(await readSettings(env)) });
}

/* ============================== files ============================== */

const INLINE_MIME = /^(image\/(png|jpeg|gif|webp|heic|heif|avif)|application\/pdf|audio\/[a-z0-9.+-]+|video\/(mp4|quicktime|webm))$/;

async function apiFileUpload(env, req, user) {
  const len = Number(req.headers.get('Content-Length') || 0);
  if (len > MAX_FILE + 64 * 1024) throw new HttpError(413, 'file too large (max 20 MB)');
  let fd;
  try { fd = await req.formData(); } catch { throw bad('multipart form required'); }
  const file = fd.get('file');
  if (!file || typeof file === 'string') throw bad('file required');
  if (file.size > MAX_FILE) throw new HttpError(413, 'file too large (max 20 MB)');
  const now = Date.now();
  const cid = String(fd.get('id') || '');
  const id = /^[A-Za-z0-9_.:-]{1,80}$/.test(cid) ? cid : crypto.randomUUID();
  const exists = await first(env, 'SELECT id FROM items WHERE id = ?', id);
  if (exists) throw new HttpError(409, 'id exists');
  const key = 'f/' + crypto.randomUUID();
  const name = str(file.name || 'file', 150) || 'file';
  const mime = str(file.type || 'application/octet-stream', 100).toLowerCase();
  await env.FILES.put(key, await file.arrayBuffer(), { metadata: { mime, name, size: file.size, by: user.id, item: id } });
  const it = normItem({
    id, kind: 'file', title: str(fd.get('title'), 300) || name, for_whom: str(fd.get('for_whom'), 40) || 'home',
    private: String(fd.get('private') || '') === '1' || String(fd.get('private')) === 'true' ? 1 : 0,
    notes: str(fd.get('notes'), 2000), date: str(fd.get('date'), 10), updated_at: now, created_at: now,
    data: { key, name, mime, size: file.size },
  }, user, now);
  await upsertStmt(env, it).run();
  const item = rowOut(it);
  return json({ ...item, item });
}
async function apiFileGet(env, req, url, path) {
  const user = await requireUser(env, req, url, true);
  let key = decodeURIComponent(path.slice('/api/files/'.length));
  if (!key.startsWith('f/')) key = 'f/' + key;
  if (!/^f\/[A-Za-z0-9-]{8,64}$/.test(key)) throw new HttpError(404, 'not found');
  const got = await env.FILES.getWithMetadata(key, { type: 'stream' });
  if (!got || got.value == null) throw new HttpError(404, 'not found');
  const meta = got.metadata || {};
  // Access is decided by the item the file was uploaded with (stored in KV metadata), never by client-supplied data.
  const row = meta.item ? await first(env, 'SELECT private, created_by, deleted FROM items WHERE id = ?', meta.item) : null;
  if (!row || row.deleted || (row.private && row.created_by !== user.id)) {
    try { await got.value.cancel(); } catch {}
    throw new HttpError(404, 'not found');
  }
  const mime = String(meta.mime || 'application/octet-stream');
  const inline = INLINE_MIME.test(mime);
  const fname = String(meta.name || 'file');
  return new Response(got.value, {
    headers: {
      'Content-Type': inline ? mime : 'application/octet-stream',
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="file"; filename*=UTF-8''${encodeURIComponent(fname)}`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=3600',
    },
  });
}

/* ============================== voice & smart input ============================== */

async function aiRun(env, model, input) {
  if (!env.AI || typeof env.AI.run !== 'function') throw new Error('Workers AI binding missing');
  return env.AI.run(model, input);
}
function aiText(res) {
  if (res == null) return '';
  if (typeof res === 'string') return res;
  if (typeof res.response === 'string') return res.response;
  if (res.response && typeof res.response === 'object') return res.response; // JSON-mode object
  if (typeof res.output_text === 'string') return res.output_text;
  if (Array.isArray(res.output)) {
    const t = [];
    for (const o of res.output) {
      if (o && o.type === 'reasoning') continue;
      if (typeof o?.content === 'string') t.push(o.content);
      else if (Array.isArray(o?.content)) for (const c of o.content) if (c && typeof c.text === 'string' && c.type !== 'reasoning_text') t.push(c.text);
    }
    if (t.length) return t.join('\n');
  }
  const ch = res.choices && res.choices[0];
  if (ch) return (ch.message && ch.message.content) || ch.text || '';
  if (res.result) return aiText(res.result);
  return '';
}
function extractJson(txt) {
  if (txt && typeof txt === 'object') return txt;
  const t = String(txt || '').replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/^[\s\S]*?<\/think>/i, '').trim();
  const tryP = (x) => { try { return JSON.parse(x); } catch { return undefined; } };
  let o = tryP(t);
  if (o === undefined) { const f = /```(?:json)?\s*([\s\S]*?)```/i.exec(t); if (f) o = tryP(f[1].trim()); }
  if (o === undefined) {
    for (const open of ['{', '[']) {
      const close = open === '{' ? '}' : ']';
      let i = t.indexOf(open);
      while (i >= 0 && o === undefined) {
        let d = 0, inS = false, esc = false;
        for (let k = i; k < t.length; k++) {
          const c = t[k];
          if (inS) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inS = false; continue; }
          if (c === '"') inS = true;
          else if (c === open) d++;
          else if (c === close && --d === 0) { o = tryP(t.slice(i, k + 1)); break; }
        }
        i = o === undefined ? t.indexOf(open, i + 1) : -1;
      }
      if (o !== undefined) break;
    }
  }
  if (o === undefined || o === null || typeof o !== 'object') return null;
  return o;
}

const STT_HINT = 'مؤمن وتقى ولين وتيا. اشتري، دفعت، صرفت، علينا، سلفت، حوشت، دهب عيار 21، شهادة، عيد ميلاد، دوا، تطعيم. credit, debit, cash, InstaPay.';
async function transcribe(env, bytes, mime, groqKey) {
  const errs = [];
  if (groqKey) {
    try {
      const f = new FormData();
      const ext = /webm/.test(mime) ? 'webm' : /ogg/.test(mime) ? 'ogg' : /wav/.test(mime) ? 'wav' : /mpeg|mp3/.test(mime) ? 'mp3' : 'm4a';
      f.append('file', new Blob([bytes], { type: mime || 'audio/mp4' }), 'voice.' + ext);
      f.append('model', 'whisper-large-v3');
      f.append('language', 'ar');
      f.append('temperature', '0');
      f.append('response_format', 'json');
      f.append('prompt', STT_HINT);
      const r = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: 'Bearer ' + groqKey }, body: f });
      if (!r.ok) throw new Error('Groq STT ' + r.status);
      const j = await r.json();
      return String(j.text || '').trim();
    } catch (e) { errs.push(e.message); }
  }
  try {
    const res = await aiRun(env, '@cf/openai/whisper-large-v3-turbo', { audio: b64(bytes), language: 'ar', initial_prompt: STT_HINT });
    if (res && typeof res.text === 'string') return res.text.trim();
    throw new Error('empty turbo result');
  } catch (e) { errs.push('turbo: ' + e.message); }
  try {
    const res = await aiRun(env, '@cf/openai/whisper', { audio: [...u8(bytes)] });
    if (res && typeof res.text === 'string') return res.text.trim();
    throw new Error('empty whisper result');
  } catch (e) { errs.push('whisper: ' + e.message); }
  throw new HttpError(502, 'transcription failed: ' + errs.join(' | ').slice(0, 300));
}

function dayTable(today) {
  const out = [];
  for (let i = -2; i <= 9; i++) {
    const d = addDays(today, i);
    const tag = { '-2': ' (أول امبارح)', '-1': ' (امبارح)', 0: ' (النهارده)', 1: ' (بكرة)', 2: ' (بعد بكرة)' }[i] || '';
    out.push(`${weekday(d)} ${d}${tag}`);
  }
  return out.join('، ');
}
function nextMonthFirst(today) {
  const [y, m, d] = today.split('-').map(Number);
  if (d === 1) return today;
  return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
}
function systemPrompt(ctx) {
  const people = ctx.people.map((p) => `${p.id}=${p.name}`).join('، ');
  const L = (a) => a.map((x) => '«' + x + '»').join('، ');
  return `انت مساعد بيت لعيلة مصرية. بتاخد كلام بالعامية المصرية ممكن يكون مخلوط بإنجليزي، وممكن يكون جاي من تحويل صوت لنص وفيه أخطاء، وبتطلع منه قايمة عناصر (items) تتسجل في تطبيق «بيتنا».
النهارده: ${weekday(ctx.today)} ${ctx.today} (توقيت القاهرة). الأيام: ${dayTable(ctx.today)}.
"الخميس الجاي" = أول خميس بعد النهارده. "أول الشهر" = ${nextMonthFirst(ctx.today)}. "آخر الشهر" = آخر يوم في الشهر ده. الصبح=09:00، الضهر=13:00، العصر=16:00، المغرب=18:00، بالليل=21:00.
الأفراد (for_whom / paid_by بالـ id): ${people}. ${ctx.who ? `المستخدم اختار «لمين» = ${ctx.who}، خليها for_whom الافتراضي.` : 'لو مش واضح لمين: home.'} ${ctx.speaker ? `المتكلم: ${ctx.speaker}.` : ''}
الفئات (category): ${L(ctx.cats)}. طرق الدفع (method): ${L(ctx.methods)}.

أنواع kind:
- shop: حاجة نشتريها ("اشتري/هات/محتاجين/ناقص"). qty و unit لو اتقالوا.
- task: حاجة نعملها/متعلقة. date لو ليها ميعاد.
- expense: فلوس اتصرفت ("دفعت/صرفت/جبت بـ"). amount، category، method، paid_by، money_of (personal لحاجة شخصية، home للبيت، outside لحد من برّه).
- income: فلوس دخلت (مرتب، تحويل).
- debt: دين. dir="we_owe" لو "علينا/استلفت/لازم ندفع لـ"، dir="owed_to_us" لو "ليا عند/سلفت فلان/فلان مديونلي". party = اسم الشخص.
- saving: حوشة/تحويش لهدف ("حوش/نحوش"). target المبلغ المطلوب، date آخر ميعاد.
- invest: استثمار: inv_type gold ("جرام دهب" grams، karat 18/21/24)، usd (دولار)، certificate ("شهادة" bank، return_pct، maturity)، savings، stocks، other. amount = التكلفة بالجنيه لو اتقالت. date = تاريخ الشرا (الافتراضي النهارده).
- event: مناسبة/ميعاد: event_type birthday ("عيد ميلاد" → repeat yearly، year سنة الميلاد لو اتقالت)، anniversary (yearly)، appointment (دكتور/مشوار)، bill (فاتورة/قسط لسه هيتدفع، غالبا monthly)، other.
- vaccine: تطعيم لطفل (for_whom الطفل). dose. date ميعاده.
- med: دوا/حباية/شراب. dose، times ["08:00","20:00"] من "مرتين في اليوم/كل 12 ساعة/الصبح وبالليل"، until لو اتقالت المدة، date = بداية (الافتراضي النهارده).
- note: ملاحظة عامة.
priority: urgent لو "مستعجل/ضروري/حالا/بسرعة"، important لو "مهم"، وإلا normal.
currency: EGP افتراضي، USD دولار، EUR يورو، SAR ريال، g جرامات دهب.
قواعد:
- جملة واحدة ممكن تطلع أكتر من عنصر: كل حاجة لوحدها عنصر. بحد أقصى 15.
- الأرقام: "ميتين وخمسين"=250، "تلتمية"=300، "ربعمية"=400، "ألف ونص"=1500، "عشر تلاف"=10000، "2.5k"=2500، "مليون"=1000000، "٢٥٠"=250. ماتخترعش أرقام: لو مش واضحة سيبها null.
- التواريخ YYYY-MM-DD، الوقت HH:MM أو null. "امبارح" للمصروف = يوم قبل.
- "مراتي/المدام" = taqa، "جوزي" = momen، البنات: لين = leen، تيا = tia.
- أي حقل مش بتاع النوع = null.
رجّع JSON بس من غير أي كلام قبله أو بعده: {"items":[{...}]} بالحقول: kind, title, for_whom, amount, currency, qty, unit, date, time, repeat, priority, category, method, paid_by, money_of, notes, dir, party, target, inv_type, grams, karat, return_pct, maturity, bank, dose, times, until, event_type, year.
أمثلة:
«اشتري لبن وعيش وبامبرز لتيا ضروري» → {"items":[{"kind":"shop","title":"لبن","for_whom":"home",...},{"kind":"shop","title":"عيش","for_whom":"home",...},{"kind":"shop","title":"بامبرز","for_whom":"tia","priority":"urgent",...}]}
«دفعت ميتين وخمسين بنزين بالكريدت» → {"items":[{"kind":"expense","title":"بنزين","amount":250,"currency":"EGP","category":"مواصلات وبنزين","method":"كريدت","date":"${ctx.today}","money_of":"home",...}]}
«أحمد سلفني ألفين ولازم أرجعهم أول الشهر» → {"items":[{"kind":"debt","title":"سلفة أحمد","amount":2000,"dir":"we_owe","party":"أحمد","date":"${nextMonthFirst(ctx.today)}",...}]}
«عيد ميلاد لين 3 مارس ٢٠٢١» → {"items":[{"kind":"event","title":"عيد ميلاد لين","for_whom":"leen","event_type":"birthday","date":"2021-03-03","year":2021,"repeat":"yearly",...}]}
«اشترينا 10 جرام دهب عيار 21 بـ 45 ألف» → {"items":[{"kind":"invest","title":"دهب عيار 21","inv_type":"gold","grams":10,"karat":21,"amount":45000,"currency":"EGP","date":"${ctx.today}",...}]}
«تيا تاخد شراب الكحة 5 مللي مرتين في اليوم لمدة 5 أيام» → {"items":[{"kind":"med","title":"شراب الكحة","for_whom":"tia","dose":"5 مللي","times":["09:00","21:00"],"date":"${ctx.today}","until":"${addDays(ctx.today, 4)}","repeat":"daily",...}]}`;
}

const NS = { type: ['string', 'null'] };
const NN = { type: ['number', 'null'] };
const EN = (list) => ({ type: ['string', 'null'], enum: [...list, null] });
const DRAFT_FIELDS = {
  kind: { type: 'string', enum: KINDS.filter((k) => k !== 'file') }, title: { type: 'string' }, for_whom: NS, amount: NN, currency: EN(CURRENCIES),
  qty: NN, unit: NS, date: NS, time: NS, repeat: EN(REPEATS), priority: EN(PRIORITIES), category: NS, method: NS, paid_by: NS,
  money_of: EN(MONEY_OF), notes: NS, dir: EN(DEBT_DIRS), party: NS, target: NN, inv_type: EN(INVEST_TYPES), grams: NN, karat: NN,
  return_pct: NN, maturity: NS, bank: NS, dose: NS, times: { type: ['array', 'null'], items: { type: 'string' } }, until: NS,
  event_type: EN(EVENT_TYPES), year: NN,
};
const PARSE_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['items'],
  properties: { items: { type: 'array', items: { type: 'object', additionalProperties: false, required: Object.keys(DRAFT_FIELDS), properties: DRAFT_FIELDS } } },
};
const KIND_ALIAS = { shopping: 'shop', buy: 'shop', todo: 'task', birthday: 'event', appointment: 'event', medicine: 'med', medication: 'med', investment: 'invest', vaccination: 'vaccine', saving_goal: 'saving', savings: 'saving', loan: 'debt' };
const KIND_LABEL = { shop: 'مشتريات', task: 'مهمة', expense: 'مصروف', income: 'دخل', debt: 'دين', saving: 'حوشة', invest: 'استثمار', event: 'مناسبة', vaccine: 'تطعيم', med: 'دوا', note: 'ملاحظة' };

function defaultRemind(kind, data, date, time) {
  if (kind === 'event') return ['birthday', 'anniversary'].includes(data.type) ? [10080, 1440, 0] : time ? [1440, 60] : [1440, 0];
  if (kind === 'vaccine') return [10080, 1440, 0];
  if (kind === 'med') return [0];
  if (!date) return [];
  if (kind === 'task') return time ? [60, 0] : [0];
  if (kind === 'debt' || kind === 'saving') return [1440];
  if (kind === 'invest') return data.maturity ? [10080, 1440] : [];
  return [];
}
// Whitelist-based clean-up of model output into draft items (no id; nothing saved).
function sanitizeDrafts(o, ctx, max = 15) {
  const list = Array.isArray(o) ? o : o && Array.isArray(o.items) ? o.items : o && Array.isArray(o.actions) ? o.actions : [];
  const ids = ctx.people.map((p) => p.id);
  const person = (v, d) => (ids.includes(v) ? v : d);
  const thisYear = +ctx.today.slice(0, 4);
  const out = [];
  for (const a of list) {
    if (out.length >= max) break;
    if (!a || typeof a !== 'object') continue;
    let kind = typeof a.kind === 'string' ? a.kind.trim().toLowerCase() : '';
    kind = KIND_ALIAS[kind] || kind;
    if (!KINDS.includes(kind) || kind === 'file') continue;
    let date = isDate(a.date) ? a.date : '';
    const time = normTime(a.time);
    let repeat = pick(a.repeat, REPEATS, 'none');
    let currency = pick(a.currency, CURRENCIES, 'EGP');
    let data = {};
    if (kind === 'debt') data = { dir: pick(a.dir, DEBT_DIRS, 'we_owe'), party: str(a.party, 80), paid: 0 };
    else if (kind === 'saving') data = { target: numOr(a.target) ?? numOr(a.amount), saved: 0 };
    else if (kind === 'invest') {
      const karat = numOr(a.karat);
      data = { type: pick(a.inv_type, INVEST_TYPES, 'other'), grams: numOr(a.grams), karat: [18, 21, 24].includes(karat) ? karat : null, rate: null,
        maturity: isDate(a.maturity) ? a.maturity : '', bank: str(a.bank, 80), returnPct: numOr(a.return_pct) };
      if (!date) date = ctx.today;
    } else if (kind === 'vaccine') data = { dose: str(a.dose, 80), card_date: '' };
    else if (kind === 'med') {
      const times = (Array.isArray(a.times) ? a.times : []).map(normTime).filter(Boolean).slice(0, 8);
      data = { dose: str(a.dose, 80), times: times.length ? [...new Set(times)] : [time || '09:00'], until: isDate(a.until) ? a.until : '' };
      repeat = 'daily';
      if (!date) date = ctx.today;
    } else if (kind === 'event') {
      const type = pick(a.event_type, EVENT_TYPES, 'other');
      const y = numOr(a.year);
      data = { type, year: Number.isInteger(y) && y >= 1900 && y <= thisYear ? y : null };
      if (type === 'birthday' || type === 'anniversary') repeat = 'yearly';
    }
    if ((kind === 'expense' || kind === 'income') && !date) date = ctx.today;
    const amount = numOr(a.amount);
    out.push({
      kind, title: str(a.title, 200) || KIND_LABEL[kind] || kind,
      for_whom: person(a.for_whom, person(ctx.who, 'home')), amount: amount != null && amount >= 0 ? amount : null, currency,
      qty: numOr(a.qty), unit: str(a.unit, 30), date, time, repeat,
      remind: defaultRemind(kind, data, date, time), status: 'open', priority: pick(a.priority, PRIORITIES, 'normal'),
      category: ctx.cats.includes(a.category) ? a.category : (kind === 'expense' ? (ctx.cats.includes('أخرى') ? 'أخرى' : '') : ''),
      method: ctx.methods.includes(a.method) ? a.method : '',
      paid_by: person(a.paid_by, kind === 'expense' || kind === 'income' ? person(ctx.speaker, '') : ''),
      money_of: pick(a.money_of, MONEY_OF, kind === 'expense' ? 'home' : ''), notes: str(a.notes, 500), data, private: 0,
    });
  }
  return out;
}

async function understand(env, text, ctx, groqKey) {
  const system = systemPrompt(ctx);
  const errs = [];
  const attempt = async (label, fn) => {
    try {
      const raw = await fn();
      const o = extractJson(raw);
      if (o) return o;
      errs.push(label + ': no JSON');
    } catch (e) { errs.push(label + ': ' + String(e.message).slice(0, 120)); }
    return null;
  };
  let o = null;
  if (groqKey) {
    const call = async (format) => {
      const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + groqKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'openai/gpt-oss-120b', temperature: 0.1, reasoning_effort: 'low', max_completion_tokens: 3000,
          messages: [{ role: 'system', content: system }, { role: 'user', content: text }], response_format: format,
        }),
      });
      if (!r.ok) throw new Error('Groq ' + r.status);
      const j = await r.json();
      return j.choices && j.choices[0] && j.choices[0].message ? j.choices[0].message.content : '';
    };
    o = await attempt('groq-schema', () => call({ type: 'json_schema', json_schema: { name: 'bayt_items', strict: true, schema: PARSE_SCHEMA } }));
    if (!o) o = await attempt('groq-json', () => call({ type: 'json_object' }));
  }
  // Documented Workers AI input for gpt-oss: {messages, max_tokens}; the Responses-style shape is a second try.
  if (!o) o = await attempt('cf-gpt-oss', async () => aiText(await aiRun(env, '@cf/openai/gpt-oss-120b', {
    messages: [{ role: 'system', content: system }, { role: 'user', content: text }], max_tokens: 3000, temperature: 0.1,
  })));
  if (!o) o = await attempt('cf-gpt-oss-responses', async () => aiText(await aiRun(env, '@cf/openai/gpt-oss-120b', {
    instructions: system, input: text, reasoning: { effort: 'low' }, max_output_tokens: 3000,
  })));
  if (!o) o = await attempt('cf-llama', async () => aiText(await aiRun(env, '@cf/meta/llama-3.3-70b-instruct-fp8-fast', {
    messages: [{ role: 'system', content: system }, { role: 'user', content: text }], max_tokens: 2500, temperature: 0.1,
  })));
  if (!o) throw new HttpError(502, 'could not understand: ' + errs.join(' | ').slice(0, 300));
  return sanitizeDrafts(o, ctx);
}

async function parseContext(env, user, who) {
  const s = publicSettings(await readSettings(env));
  const people = (Array.isArray(s.people) ? s.people : DEFAULT_SETTINGS.people).filter((p) => p && typeof p.id === 'string').map((p) => ({ id: p.id, name: str(p.name, 40) || p.id }));
  const ids = people.map((p) => p.id);
  const speaker = people.find((p) => p.name === user.name)?.id || '';
  return {
    today: cairoToday(), people, who: ids.includes(who) ? who : '', speaker,
    cats: (Array.isArray(s.cats) ? s.cats : DEFAULT_SETTINGS.cats).map((c) => (typeof c === 'string' ? c : c && c.name)).filter(Boolean),
    methods: (Array.isArray(s.methods) ? s.methods : DEFAULT_SETTINGS.methods).map((c) => (typeof c === 'string' ? c : c && c.name)).filter(Boolean),
  };
}
const groqKeyOf = async (env) => { const r = await first(env, 'SELECT value FROM settings WHERE key = ?', 'groq_key'); return r ? str(parseJSON(r.value, ''), 300) : ''; };

async function apiParse(env, req, user) {
  const b = await body(req);
  const text = str(b.text, 2000);
  if (!text) throw bad('text required');
  const ctx = await parseContext(env, user, str(b.who, 40));
  return json({ text, items: await understand(env, text, ctx, await groqKeyOf(env)) });
}
async function apiVoice(env, req, user) {
  const len = Number(req.headers.get('Content-Length') || 0);
  if (len > MAX_AUDIO) throw new HttpError(413, 'recording too long');
  const bytes = new Uint8Array(await req.arrayBuffer());
  if (!bytes.length) throw bad('audio required');
  if (bytes.length > MAX_AUDIO) throw new HttpError(413, 'recording too long');
  const mime = (req.headers.get('Content-Type') || 'audio/mp4').split(';')[0].trim().toLowerCase();
  const groqKey = await groqKeyOf(env);
  const text = (await transcribe(env, bytes, mime, groqKey)).slice(0, 2000);
  if (!text) return json({ text: '', items: [] });
  const ctx = await parseContext(env, user, str(req.headers.get('X-Who'), 40));
  return json({ text, items: await understand(env, text, ctx, groqKey) });
}

/* ============================== web push ============================== */

async function hmac(key, data) {
  const k = await crypto.subtle.importKey('raw', u8(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, u8(data)));
}
// RFC 8291 (aes128gcm, single record). opts.salt / opts.asKeys allow deterministic test vectors.
async function encryptPayload(p256dh, authSecret, plaintext, opts = {}) {
  const uaPub = typeof p256dh === 'string' ? unb64url(p256dh) : u8(p256dh);
  const auth = typeof authSecret === 'string' ? unb64url(authSecret) : u8(authSecret);
  if (uaPub.length !== 65 || uaPub[0] !== 4) throw new Error('bad p256dh');
  if (auth.length !== 16) throw new Error('bad auth');
  const pt = typeof plaintext === 'string' ? enc.encode(plaintext) : u8(plaintext);
  const salt = opts.salt ? u8(opts.salt) : randBytes(16);
  let asPriv, asPub;
  if (opts.asKeys) { asPriv = opts.asKeys.privateKey; asPub = u8(opts.asKeys.publicRaw); }
  else {
    const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    asPriv = kp.privateKey;
    asPub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  }
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, asPriv, 256));
  const prkKey = await hmac(auth, shared);
  const ikm = await hmac(prkKey, concat('WebPush: info\0', uaPub, asPub, [1]));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, concat('Content-Encoding: aes128gcm\0', [1]))).slice(0, 16);
  const nonce = (await hmac(prk, concat('Content-Encoding: nonce\0', [1]))).slice(0, 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, tagLength: 128 }, key, concat(pt, [2])));
  const rs = 4096;
  const header = concat(salt, [rs >>> 24, (rs >>> 16) & 255, (rs >>> 8) & 255, rs & 255], [asPub.length], asPub);
  return concat(header, ct);
}

async function getVapid(env, origin) {
  const r = await first(env, 'SELECT value FROM settings WHERE key = ?', 'vapid');
  const v = r && parseJSON(r.value, null);
  if (v && v.publicKey && v.privateJwk) return v;
  if (!origin) return null;
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const fresh = {
    publicKey: b64url(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey))),
    privateJwk: await crypto.subtle.exportKey('jwk', kp.privateKey),
    sub: /^https:\/\//.test(origin) ? origin : 'mailto:bayt@example.com',
    created_at: Date.now(),
  };
  await q(env, 'INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)', 'vapid', JSON.stringify(fresh)).run();
  const again = await first(env, 'SELECT value FROM settings WHERE key = ?', 'vapid'); // another isolate may have won the race
  return parseJSON(again.value, fresh);
}
const vapidKeyCache = new Map();
const jwtCache = new Map(); // aud → {jwt, exp}: one ES256 signature per push service per ~11 h, saves CPU in cron
async function vapidJwt(vapid, endpoint, nowMs = Date.now()) {
  const aud = new URL(endpoint).origin;
  const ck = vapid.publicKey + '|' + aud;
  const hit = jwtCache.get(ck);
  if (hit && hit.exp - nowMs / 1000 > 3600) return hit.jwt;
  let key = vapidKeyCache.get(vapid.publicKey);
  if (!key) {
    const { d, x, y } = vapid.privateJwk;
    key = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', d, x, y, ext: true }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    vapidKeyCache.set(vapid.publicKey, key);
  }
  const head = b64url(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const exp = Math.floor(nowMs / 1000) + 12 * 3600;
  const claims = b64url(enc.encode(JSON.stringify({ aud, exp, sub: vapid.sub || 'mailto:bayt@example.com' })));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(head + '.' + claims)));
  const jwt = head + '.' + claims + '.' + b64url(sig);
  if (jwtCache.size > 50) jwtCache.clear();
  jwtCache.set(ck, { jwt, exp });
  return jwt;
}
// Keep the encrypted record well inside the 4096-byte push limit (UTF-8 bytes, Arabic = 2 bytes/char).
const MAX_PUSH_BYTES = 3000;
function payloadText(payload) {
  let p = { ...payload, title: String(payload.title || '').slice(0, 120) };
  let text = JSON.stringify(p);
  let body = String(p.body || '');
  while (enc.encode(text).length > MAX_PUSH_BYTES && body.length) {
    body = body.slice(0, Math.floor(body.length * 0.8));
    text = JSON.stringify({ ...p, body: body + '…' });
  }
  return text;
}
async function sendPush(env, vapid, sub, payload) {
  const keys = typeof sub.keys === 'string' ? parseJSON(sub.keys, {}) : sub.keys || {};
  const text = payloadText(payload);
  const bodyBytes = await encryptPayload(keys.p256dh, keys.auth, text);
  const jwt = await vapidJwt(vapid, sub.endpoint);
  let status = 0;
  try {
    const r = await fetch(sub.endpoint, {
      method: 'POST',
      headers: {
        Authorization: `vapid t=${jwt}, k=${vapid.publicKey}`, TTL: '86400', 'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream', Urgency: 'high',
      },
      body: bodyBytes,
    });
    status = r.status;
  } catch { status = 0; }
  if (status === 404 || status === 410) await q(env, 'DELETE FROM push_subs WHERE endpoint = ?', sub.endpoint).run();
  return status;
}
function validSub(s) {
  if (!s || typeof s !== 'object' || typeof s.endpoint !== 'string' || !/^https:\/\/[^\s]+$/.test(s.endpoint) || s.endpoint.length > 2000) return null;
  const k = s.keys || {};
  try {
    const p = unb64url(k.p256dh || ''), a = unb64url(k.auth || '');
    if (p.length !== 65 || p[0] !== 4 || a.length !== 16) return null;
  } catch { return null; }
  return { endpoint: s.endpoint, keys: { p256dh: k.p256dh, auth: k.auth } };
}
async function apiPushKey(env, url) {
  const v = await getVapid(env, url.origin);
  return json({ key: v.publicKey, publicKey: v.publicKey });
}
async function apiPushSubscribe(env, req, user) {
  const b = await body(req);
  const s = validSub(b.subscription || b);
  if (!s) throw bad('invalid subscription');
  await q(env, 'INSERT INTO push_subs (endpoint, user_id, keys, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, keys = excluded.keys',
    s.endpoint, user.id, JSON.stringify(s.keys), Date.now()).run();
  return json({ ok: true });
}
async function apiPushUnsubscribe(env, req, user) {
  const b = await body(req);
  const ep = (b.subscription && b.subscription.endpoint) || b.endpoint;
  if (typeof ep === 'string' && ep) await q(env, 'DELETE FROM push_subs WHERE endpoint = ? AND user_id = ?', ep, user.id).run();
  else await q(env, 'DELETE FROM push_subs WHERE user_id = ?', user.id).run();
  return json({ ok: true });
}
async function apiPushTest(env, url, user) {
  const subs = await all(env, 'SELECT * FROM push_subs WHERE user_id = ?', user.id);
  if (!subs.length) throw bad('no subscription on this account');
  const v = await getVapid(env, url.origin);
  let sent = 0, failed = 0, removed = 0;
  for (const s of subs) {
    const st = await sendPush(env, v, s, { title: '🏠 بيتنا', body: `أهلا ${user.name}! الإشعارات شغالة ✅`, tag: 'test', url: '/' });
    if (st >= 200 && st < 300) sent++; else { failed++; if (st === 404 || st === 410) removed++; }
  }
  return json({ ok: sent > 0, sent, failed, removed });
}

/* ============================== cron reminders ============================== */

const CUR_LABEL = { EGP: 'جنيه', USD: 'دولار', EUR: 'يورو', SAR: 'ريال', g: 'جرام' };
const KIND_EMOJI = { shop: '🛒', task: '✅', expense: '💸', income: '💰', debt: '🤝', saving: '🐷', invest: '📈', vaccine: '💉', med: '💊', note: '📝', file: '📎' };
const EVENT_EMOJI = { birthday: '🎂', anniversary: '💍', appointment: '📅', bill: '🧾', other: '📌' };
const emojiOf = (it) => (it.kind === 'event' ? EVENT_EMOJI[it.data && it.data.type] || '📌' : KIND_EMOJI[it.kind] || '🔔');
function whenText(today, date, time, offset) {
  const n = daysBetween(today, date);
  if (n <= 0) return offset === 0 && time && n === 0 ? `دلوقتي (${time})` : time ? `النهارده الساعة ${time}` : 'النهارده';
  if (n === 1) return 'بكرة' + (time ? ` الساعة ${time}` : '');
  if (n === 2) return 'بعد بكرة';
  if (n === 7) return 'بعد أسبوع';
  if (n === 14) return 'بعد أسبوعين';
  return n <= 10 ? `بعد ${n} أيام` : `بعد ${n} يوم`;
}
const fmtNum = (n) => (Math.round(n * 100) / 100).toLocaleString('en-US');
function reminderMessage(it, r, today, peopleMap) {
  const parts = [whenText(today, r.date, it.kind === 'med' || it.time ? r.time : '', r.offset)];
  const who = peopleMap[it.for_whom];
  if (who && it.for_whom !== 'home') parts.push(who);
  if (it.amount != null && it.amount !== '') parts.push(`${fmtNum(Number(it.amount))} ${CUR_LABEL[it.currency] || ''}`.trim());
  const d = it.data || {};
  if (it.kind === 'med' && d.dose) parts.push(d.dose);
  if (it.kind === 'event' && d.type === 'birthday' && Number.isInteger(d.year)) parts.push(`هيكمل ${+r.date.slice(0, 4) - d.year} سنة`);
  if (it.kind === 'debt' && d.party) parts.push(d.party);
  const em = emojiOf(it);
  return { title: (String(it.title || '').startsWith(em) ? it.title : `${em} ${it.title || ''}`).trim(), body: parts.filter(Boolean).join(' • '), tag: `${it.id}|${r.date}T${r.time}`, url: `/#item=${encodeURIComponent(it.id)}`, item: it.id };
}
// Claim push_log keys in one D1 batch (one query on the per-invocation budget); returns the keys we own.
async function claimAll(env, keys, now) {
  if (!keys.length) return new Set();
  const res = await runBatch(env, keys.map((k) => q(env, 'INSERT OR IGNORE INTO push_log (key, sent_at) VALUES (?, ?)', k, now)));
  return new Set(keys.filter((k, i) => changes(res[i]) > 0));
}
const DIGEST_KINDS = ['task', 'shop', 'event', 'vaccine', 'debt', 'saving', 'invest'];
const PUSH_BUDGET = 35; // Workers Free: 50 subrequests per invocation (fetch + D1 + KV); keep headroom for the queries

async function runCron(env, now = Date.now()) {
  await ensureSchema(env);
  const stats = { reminders: 0, digests: 0, sent: 0, failed: 0, deferred: 0 };
  const subs = await all(env, 'SELECT * FROM push_subs');
  if (!subs.length) return stats;
  const vapid = await getVapid(env, null);
  if (!vapid) return stats;
  const lo = now - CRON_WINDOW, hi = now;
  const today = cairoToday(now);
  const nine = cairoToUtc(today, '09:00');
  const digestRun = nine > lo && nine <= hi;
  const settings = publicSettings(await readSettings(env));
  const peopleMap = Object.fromEntries((Array.isArray(settings.people) ? settings.people : []).filter((p) => p && p.id).map((p) => [p.id, p.name]));
  const users = await all(env, 'SELECT id, name FROM users');
  const subsBy = {};
  for (const s of subs) (subsBy[s.user_id] = subsBy[s.user_id] || []).push(s);
  const items = (await all(env, digestRun
    ? "SELECT * FROM items WHERE deleted = 0 AND (status IS NULL OR status != 'done')"
    : "SELECT * FROM items WHERE deleted = 0 AND (status IS NULL OR status != 'done') AND ((remind IS NOT NULL AND remind != '[]' AND remind != '') OR kind = 'med')")).map(rowOut);
  const allowed = (it) => (it.private ? [it.created_by] : users.map((u) => u.id));

  // 1) collect everything due in this window
  const jobs = [];
  for (const it of items) {
    for (const r of dueReminders(it, lo, hi)) {
      jobs.push({ key: `${it.id}|${r.date}T${r.time}|${r.offset}`, fire: r.fire, to: allowed(it), payload: () => reminderMessage(it, r, today, peopleMap), kind: 'reminder' });
    }
  }
  jobs.sort((a, b) => a.fire - b.fire);
  const digests = [];
  if (digestRun) {
    for (const u of users) {
      if (!subsBy[u.id]) continue;
      const vis = items.filter((it) => !it.private || it.created_by === u.id);
      const isBday = (it) => it.kind === 'event' && it.data.type === 'birthday';
      const urgent = vis.filter((it) => it.priority === 'urgent' && ['task', 'shop'].includes(it.kind));
      const todayItems = vis.filter((it) => DIGEST_KINDS.includes(it.kind) && !isBday(it) && !urgent.includes(it) && anchorDate(it) && occursOn(it, today));
      const bdays = vis.filter((it) => isBday(it) && occursOn(it, today));
      const lines = [];
      if (urgent.length) lines.push('🔴 مستعجل: ' + urgent.slice(0, 5).map((i) => i.title).join('، ') + (urgent.length > 5 ? ` (+${urgent.length - 5})` : ''));
      if (todayItems.length) lines.push('📅 ' + todayItems.slice(0, 6).map((i) => `${emojiOf(i)} ${i.title}`).join('، ') + (todayItems.length > 6 ? ` (+${todayItems.length - 6})` : ''));
      if (bdays.length) lines.push('🎂 ' + bdays.map((i) => i.title).join('، '));
      if (!lines.length) continue;
      digests.push({ key: `digest|${today}|${u.id}`, to: [u.id], kind: 'digest',
        payload: () => ({ title: `☀️ صباح الخير يا ${u.name}`, body: 'النهارده: ' + lines.join('\n'), tag: 'digest-' + today, url: '/' }) });
    }
  }
  jobs.unshift(...digests); // the morning digest goes first if the budget is tight
  if (!jobs.length) return stats;

  // 2) keep within the subrequest budget, then claim (dedupe) in one batch
  let budget = PUSH_BUDGET;
  const take = [];
  for (const j of jobs) {
    const n = j.to.reduce((c, uid) => c + (subsBy[uid] ? subsBy[uid].length : 0), 0);
    if (n > budget) { stats.deferred++; continue; }
    budget -= n;
    take.push(j);
  }
  const owned = await claimAll(env, take.map((j) => j.key), now);

  // 3) send
  for (const j of take) {
    if (!owned.has(j.key)) continue;
    if (j.kind === 'digest') stats.digests++; else stats.reminders++;
    const payload = j.payload();
    for (const uid of j.to) for (const s of subsBy[uid] || []) {
      const st = await sendPush(env, vapid, s, payload);
      if (st >= 200 && st < 300) stats.sent++; else stats.failed++;
    }
  }
  if (digestRun) await q(env, 'DELETE FROM push_log WHERE sent_at < ?', now - 120 * DAY).run();
  return stats;
}

/* ============================== router ============================== */

async function route(req, env, url) {
  const p = url.pathname.replace(/\/+$/, '') || '/';
  const m = req.method;
  if (p === '/api/version') return json({ version: VERSION });
  await ensureSchema(env);
  if (p === '/api/state' && m === 'GET') {
    const r = await first(env, 'SELECT COUNT(*) AS n FROM users');
    return json({ setup: !!(r && r.n > 0), version: VERSION });
  }
  if (p === '/api/setup' && m === 'POST') return apiSetup(env, req);
  if (p === '/api/join' && m === 'POST') return apiJoin(env, req);
  if (p === '/api/relink' && m === 'POST') return apiRelink(env, req);
  if (p.startsWith('/api/files/') && (m === 'GET' || m === 'HEAD')) return apiFileGet(env, req, url, p);

  const routes = {
    'POST /api/invite': (u) => apiInvite(env, u),
    'GET /api/me': (u) => apiMe(env, req, u),
    'GET /api/sync': (u) => apiSync(env, url, u),
    'POST /api/items': (u) => apiItems(env, req, u),
    'POST /api/settings': (u) => apiSettings(env, req, u),
    'POST /api/files': (u) => apiFileUpload(env, req, u),
    'POST /api/voice': (u) => apiVoice(env, req, u),
    'POST /api/parse': (u) => apiParse(env, req, u),
    'GET /api/push/key': () => apiPushKey(env, url),
    'POST /api/push/subscribe': (u) => apiPushSubscribe(env, req, u),
    'POST /api/push/unsubscribe': (u) => apiPushUnsubscribe(env, req, u),
    'POST /api/push/test': (u) => apiPushTest(env, url, u),
  };
  const h = routes[m + ' ' + p];
  if (!h) {
    const known = Object.keys(routes).some((k) => k.endsWith(' ' + p)) || ['/api/state', '/api/setup', '/api/join', '/api/relink'].includes(p);
    throw new HttpError(known ? 405 : 404, known ? 'method not allowed' : 'not found');
  }
  const user = await requireUser(env, req, url);
  return h(user);
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/') && url.pathname !== '/api') {
      if (env.ASSETS) return env.ASSETS.fetch(req);
      return new Response('not found', { status: 404 });
    }
    try {
      return await route(req, env, url);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      console.error('api error', url.pathname, String((e && e.message) || e).slice(0, 300));
      return json({ error: 'server error' }, 500);
    }
  },
  async scheduled(event, env, ctx) {
    const p = runCron(env, (event && event.scheduledTime) || Date.now()).catch((e) => console.error('cron error', String((e && e.message) || e).slice(0, 300)));
    if (ctx && ctx.waitUntil) ctx.waitUntil(p); else await p;
  },
  // Not a handler: internals exposed for the offline test-suite only.
  _internals: {
    VERSION, cairoParts, cairoToUtc, cairoToday, occursOn, dueReminders, remindOffsets, encryptPayload, vapidJwt, getVapid, sanitizeDrafts,
    extractJson, aiText, normItem, runCron, systemPrompt, publicSettings, isDate, payloadText,
  },
};
