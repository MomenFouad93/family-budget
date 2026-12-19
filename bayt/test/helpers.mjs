// Offline test harness: node:sqlite as D1, Map as KV, stub Workers AI, stub fetch.
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import worker from '../src/worker.js';

export { worker };
export const I = worker._internals;

/* ---------- D1 mock (enforces D1-like limits) ---------- */
class D1Stmt {
  constructor(db, sql, args = []) { this.db = db; this.sql = sql; this.args = args; }
  bind(...args) {
    if (args.length > 100) throw new Error('D1_ERROR: too many SQL variables (max 100)');
    for (const a of args) {
      if (a === undefined) throw new Error('D1_TYPE_ERROR: Type \'undefined\' not supported for value');
      if (typeof a === 'boolean' || (a !== null && typeof a === 'object' && !(a instanceof Uint8Array) && !(a instanceof ArrayBuffer))) {
        throw new Error('D1_TYPE_ERROR: unsupported bind type ' + typeof a);
      }
    }
    return new D1Stmt(this.db, this.sql, args);
  }
  _exec() {
    if (/^\s*(BEGIN|COMMIT|ROLLBACK)/i.test(this.sql)) throw new Error('D1 does not allow explicit transactions');
    const st = this.db.prepare(this.sql);
    const returns = /^\s*(SELECT|WITH|PRAGMA)/i.test(this.sql) || /\bRETURNING\b/i.test(this.sql);
    if (returns) {
      const rows = st.all(...this.args).map((r) => ({ ...r }));
      return { results: rows, success: true, meta: { changes: 0 } };
    }
    const r = st.run(...this.args);
    return { results: [], success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  }
  async all() { return this._exec(); }
  async run() { return this._exec(); }
  async first(col) {
    const r = this._exec().results[0];
    if (!r) return null;
    return col ? r[col] ?? null : r;
  }
}
export class D1Mock {
  constructor() { this.db = new DatabaseSync(':memory:'); this.batches = []; }
  prepare(sql) { return new D1Stmt(this.db, sql); }
  async batch(stmts) {
    this.batches.push(stmts.length);
    this.db.exec('BEGIN');
    try { const out = stmts.map((s) => s._exec()); this.db.exec('COMMIT'); return out; }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
}

/* ---------- KV mock ---------- */
async function toBytes(v) {
  if (typeof v === 'string') return new TextEncoder().encode(v);
  if (v instanceof ArrayBuffer) return new Uint8Array(v.slice(0));
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength));
  if (v && typeof v.getReader === 'function') return new Uint8Array(await new Response(v).arrayBuffer());
  throw new Error('KV: unsupported value');
}
export class KVMock {
  constructor() { this.map = new Map(); }
  async put(key, value, opts = {}) {
    if (opts.metadata && JSON.stringify(opts.metadata).length > 1024) throw new Error('KV metadata > 1024 bytes');
    this.map.set(key, { bytes: await toBytes(value), metadata: opts.metadata ?? null });
  }
  _conv(e, type) {
    if (!e) return null;
    const b = e.bytes;
    switch (type || 'text') {
      case 'arrayBuffer': return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
      case 'stream': return new Response(b).body;
      case 'json': return JSON.parse(new TextDecoder().decode(b));
      default: return new TextDecoder().decode(b);
    }
  }
  async get(key, o) { const type = typeof o === 'string' ? o : o && o.type; return this._conv(this.map.get(key), type); }
  async getWithMetadata(key, o) {
    const type = typeof o === 'string' ? o : o && o.type;
    const e = this.map.get(key);
    return { value: this._conv(e, type), metadata: e ? e.metadata : null };
  }
  async delete(key) { this.map.delete(key); }
}

/* ---------- env ---------- */
export function makeEnv(aiHandler) {
  const ai = {
    calls: [],
    handler: aiHandler || (async () => { throw new Error('AI not stubbed'); }),
    async run(model, input) { ai.calls.push({ model, input }); return ai.handler(model, input); },
  };
  return {
    DB: new D1Mock(), FILES: new KVMock(), AI: ai,
    ASSETS: { fetch: async (req) => new Response('asset:' + new URL(req.url).pathname, { status: 200 }) },
  };
}
export const ORIGIN = 'https://bayt.example.workers.dev';
export async function call(env, method, path, { token, body, headers = {}, raw } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = 'Bearer ' + token;
  let b;
  if (raw !== undefined) b = raw;
  else if (body !== undefined) { b = JSON.stringify(body); h['Content-Type'] = 'application/json'; }
  const res = await worker.fetch(new Request(ORIGIN + path, { method, headers: h, body: b }), env, { waitUntil() {} });
  const ct = res.headers.get('Content-Type') || '';
  const data = ct.includes('application/json') ? await res.json() : null;
  return { status: res.status, data, res };
}
export async function family(env) {
  const a = await call(env, 'POST', '/api/setup', { body: { name: 'مؤمن' } });
  const inv = await call(env, 'POST', '/api/invite', { token: a.data.token });
  const b = await call(env, 'POST', '/api/join', { body: { code: inv.data.code, name: 'تقى' } });
  return { A: a.data, B: b.data };
}

/* ---------- fetch stub ---------- */
export function stubFetch(handler) {
  const orig = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const bodyBuf = req.body ? new Uint8Array(await req.arrayBuffer()) : null;
    const c = { url: req.url, method: req.method, headers: Object.fromEntries(req.headers), body: bodyBuf };
    calls.push(c);
    return handler(c);
  };
  return { calls, restore: () => { globalThis.fetch = orig; } };
}

/* ---------- independent Web Push receiver (node:crypto only, shares nothing with the worker) ---------- */
export function makeReceiver() {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  return {
    ecdh, auth,
    subscription: (endpoint) => ({ endpoint, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } }),
  };
}
export function receiverDecrypt(bodyBytes, ecdh, auth) {
  const buf = Buffer.from(bodyBytes);
  const salt = buf.subarray(0, 16);
  const rs = buf.readUInt32BE(16);
  const idlen = buf[20];
  const asPub = buf.subarray(21, 21 + idlen);
  const ct = buf.subarray(21 + idlen);
  if (rs < 18 || ct.length > rs) throw new Error('bad record size');
  const uaPub = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(asPub);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPub, asPub]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, auth, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  const pt = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  let end = pt.length - 1;
  while (end >= 0 && pt[end] === 0) end--;
  if (pt[end] !== 2) throw new Error('missing last-record delimiter 0x02');
  return { plaintext: pt.subarray(0, end).toString('utf8'), salt, rs, asPub };
}
export function verifyVapid(authHeader, expectedAud) {
  const m = /^vapid t=([^,]+), k=(\S+)$/.exec(authHeader);
  if (!m) throw new Error('bad vapid header: ' + authHeader);
  const [h, c, s] = m[1].split('.');
  const raw = Buffer.from(m[2], 'base64url');
  const key = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33, 65).toString('base64url') }, format: 'jwk' });
  const ok = crypto.verify('sha256', Buffer.from(h + '.' + c), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url'));
  const header = JSON.parse(Buffer.from(h, 'base64url').toString());
  const claims = JSON.parse(Buffer.from(c, 'base64url').toString());
  return { ok, header, claims, aud_ok: claims.aud === expectedAud, k: m[2] };
}
