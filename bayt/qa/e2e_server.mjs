// Independent QA end-to-end server: runs the REAL src/worker.js on Node 22 with
// D1 = node:sqlite shim, FILES = in-memory KV, AI = stub, ASSETS = ./public (SPA fallback).
// Control endpoints (QA only, never part of the app):
//   POST /__qa/cron?t=<ms>         → runs worker.scheduled({scheduledTime:t}); returns captured push deliveries (decrypted)
//   POST /__qa/sub {token, name}   → registers a fake push subscription for the token's user (receiver keys kept here)
//   GET  /__qa/db?sql=...          → read-only SQL against the D1 shim
//   GET  /__qa/ai                  → AI calls made so far
// Usage: node qa/e2e_server.mjs [port]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { worker, makeEnv, makeReceiver, receiverDecrypt } from '../test/helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUB = path.join(ROOT, 'public');
const PORT = +(process.argv[2] || 8799);

const WHISPER_TEXT = 'اشتري لبن وعيش لتيا ضروري، ودفعت 350 بنزين بالكاش';
const env = makeEnv(async (model, input) => {
  if (/whisper/.test(model)) return { text: WHISPER_TEXT };
  if (/gpt-oss|llama/.test(model)) {
    const user = (input.messages || []).find((m) => m.role === 'user')?.content || input.input || '';
    const items = [];
    if (/لبن/.test(user)) items.push({ kind: 'shop', title: 'لبن', for_whom: 'home', priority: 'normal' });
    if (/عيش/.test(user)) items.push({ kind: 'shop', title: 'عيش', for_whom: 'tia', priority: 'urgent' });
    if (/بنزين/.test(user)) items.push({ kind: 'expense', title: 'بنزين', amount: 350, currency: 'EGP', category: 'مواصلات وبنزين', method: 'كاش', money_of: 'home' });
    if (/<script>/.test(user)) items.push({ kind: 'task', title: '<img src=x onerror="window.__xss=1">', for_whom: 'home' });
    if (!items.length) items.push({ kind: 'note', title: user.slice(0, 40) });
    // realistic: some prose + fenced JSON (exercises the robust extractor)
    return { response: 'تمام، ده الناتج:\n```json\n' + JSON.stringify({ items }) + '\n```' };
  }
  throw new Error('unknown model ' + model);
});

let serveCount = 0;
let versionOverride = '';
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.json': 'application/json' };
env.ASSETS = {
  async fetch(req) {
    const u = new URL(req.url);
    let p = decodeURIComponent(u.pathname);
    if (p === '/') p = '/index.html';
    let f = path.join(PUB, path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
    if (!f.startsWith(PUB) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(PUB, 'index.html'); // single-page-application
    let bytes = fs.readFileSync(f);
    if (f.endsWith('index.html')) bytes = bytes.toString().replace('<!--BAYT_DEMO_INJECT-->', `<script>window.__qaServe=${++serveCount};</script>`);
    return new Response(bytes, { headers: { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'public, max-age=0, must-revalidate' } });
  },
};

// push endpoint stub: only intercepts https://push.qa.test/*, everything else goes to the real fetch
const realFetch = globalThis.fetch;
const deliveries = [];
const receivers = new Map(); // endpoint → {rx, user}
globalThis.fetch = async (input, init = {}) => {
  const req = input instanceof Request ? input : new Request(input, init);
  if (new URL(req.url).host === 'push.qa.test') {
    const body = new Uint8Array(await req.arrayBuffer());
    const r = receivers.get(req.url);
    let payload = null, err = null;
    try { payload = JSON.parse(receiverDecrypt(body, r.rx.ecdh, r.rx.auth).plaintext); } catch (e) { err = String(e.message); }
    deliveries.push({ endpoint: req.url, user: r && r.user, payload, err, ttl: req.headers.get('TTL'), enc: req.headers.get('Content-Encoding') });
    return new Response('', { status: 201 });
  }
  return realFetch(input, init);
};

const json = (res, o, s = 200) => { res.writeHead(s, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(o)); };

http.createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const buf = Buffer.concat(chunks);
    const u = new URL(req.url, `http://${req.headers.host}`);
    if (u.pathname === '/__qa/cron') {
      const before = deliveries.length;
      const waits = [];
      await worker.scheduled({ scheduledTime: +u.searchParams.get('t') || Date.now(), cron: '*/30 * * * *' }, env, { waitUntil(p) { waits.push(p); } });
      await Promise.all(waits);
      return json(res, { deliveries: deliveries.slice(before) });
    }
    if (u.pathname === '/__qa/sub') {
      const b = JSON.parse(buf.toString() || '{}');
      const rx = makeReceiver();
      const ep = 'https://push.qa.test/' + encodeURIComponent(b.name || 'x') + '/' + Math.random().toString(36).slice(2);
      receivers.set(ep, { rx, user: b.name });
      const r = await worker.fetch(new Request(u.origin + '/api/push/subscribe', { method: 'POST', headers: { Authorization: 'Bearer ' + b.token, 'Content-Type': 'application/json' }, body: JSON.stringify({ subscription: rx.subscription(ep) }) }), env, {});
      return json(res, { status: r.status, endpoint: ep });
    }
    if (u.pathname === '/__qa/db') {
      const sql = u.searchParams.get('sql') || '';
      if (!/^\s*SELECT/i.test(sql)) return json(res, { error: 'select only' }, 400);
      return json(res, { rows: env.DB.db.prepare(sql).all() });
    }
    if (u.pathname === '/__qa/version') { versionOverride = JSON.parse(buf.toString() || '{}').v || ''; return json(res, { ok: true }); }
    if (u.pathname === '/api/version' && versionOverride) return json(res, { version: versionOverride });
    if (u.pathname === '/__qa/ai') return json(res, { calls: env.AI.calls.map((c) => ({ model: c.model })) });
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (v != null) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
    const r = await worker.fetch(new Request(u.href, { method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : buf }), env, { waitUntil() {} });
    const out = Buffer.from(await r.arrayBuffer());
    const h = {}; r.headers.forEach((v, k) => { h[k] = v; });
    res.writeHead(r.status, h); res.end(req.method === 'HEAD' ? undefined : out);
  } catch (e) {
    console.error('qa server error', e);
    json(res, { error: String(e.message) }, 500);
  }
}).listen(PORT, '127.0.0.1', () => console.log('e2e server on http://127.0.0.1:' + PORT));
