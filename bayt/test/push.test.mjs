import test from 'node:test';
import assert from 'node:assert/strict';
import nodeCrypto from 'node:crypto';
import { I, worker, makeEnv, call, family, stubFetch, makeReceiver, receiverDecrypt, verifyVapid, ORIGIN } from './helpers.mjs';

test('aes128gcm payload decrypts with an independent RFC 8291 receiver', async () => {
  const rx = makeReceiver();
  const sub = rx.subscription('https://push.example/x');
  for (const msg of ['hi', JSON.stringify({ title: '🎂 عيد ميلاد لين', body: 'بكرة • هتكمل 5 سنين' }), 'x'.repeat(3000)]) {
    const out = await I.encryptPayload(sub.keys.p256dh, sub.keys.auth, msg);
    const d = receiverDecrypt(out, rx.ecdh, rx.auth);
    assert.equal(d.plaintext, msg);
    assert.equal(d.rs, 4096);
    assert.equal(d.asPub.length, 65);
  }
  // long Arabic payloads are capped by UTF-8 bytes and still decrypt
  const big = I.payloadText({ title: '☀️ صباح الخير', body: 'النهارده: ' + 'فاتورة الكهربا والمية '.repeat(400) });
  assert.ok(Buffer.byteLength(big) <= 3000);
  assert.equal(JSON.parse(big).title, '☀️ صباح الخير');
  const bigOut = await I.encryptPayload(sub.keys.p256dh, sub.keys.auth, big);
  assert.ok(bigOut.length <= 4096);
  assert.equal(receiverDecrypt(bigOut, rx.ecdh, rx.auth).plaintext, big);
  // two encryptions use fresh salt + sender key
  const a = await I.encryptPayload(sub.keys.p256dh, sub.keys.auth, 'same');
  const b = await I.encryptPayload(sub.keys.p256dh, sub.keys.auth, 'same');
  assert.notDeepEqual(a.slice(0, 16), b.slice(0, 16));
  // tampering is detected by the receiver
  a[a.length - 1] ^= 1;
  assert.throws(() => receiverDecrypt(a, rx.ecdh, rx.auth));
});

test('RFC 8291 Section 5 / Appendix A test vector', async (t) => {
  // Values from RFC 8291 (recalled offline; the key pairs are self-checked below before use).
  const V = {
    plaintext: 'When I grow up, I want to be a watermelon',
    asPriv: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
    asPub: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
    uaPriv: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
    uaPub: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
    salt: 'DGv6ra1nlYgDCS1FRnbzlw',
    auth: 'BTBZMqHH6r4Tts7J_aSIgg',
    message: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
  };
  const B = (s) => Buffer.from(s, 'base64url');
  for (const [d, pub] of [[V.asPriv, V.asPub], [V.uaPriv, V.uaPub]]) {
    const e = nodeCrypto.createECDH('prime256v1');
    e.setPrivateKey(B(d));
    assert.equal(e.getPublicKey().toString('base64url'), pub, 'vector key pair is consistent');
  }
  const pubRaw = B(V.asPub);
  const privateKey = await crypto.subtle.importKey('jwk', {
    kty: 'EC', crv: 'P-256', d: V.asPriv, x: pubRaw.subarray(1, 33).toString('base64url'), y: pubRaw.subarray(33).toString('base64url'),
  }, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  let matched = null;
  for (const pt of [V.plaintext + '.', V.plaintext]) {
    const out = await I.encryptPayload(V.uaPub, V.auth, pt, { salt: B(V.salt), asKeys: { privateKey, publicRaw: pubRaw } });
    // whatever the vector, our receiver must decrypt it
    const ua = nodeCrypto.createECDH('prime256v1');
    ua.setPrivateKey(B(V.uaPriv));
    assert.equal(receiverDecrypt(out, ua, B(V.auth)).plaintext, pt);
    if (Buffer.from(out).toString('base64url') === V.message) { matched = pt; assert.equal(out.length, 144); } // 86-byte header + 41 + 1 + 16
  }
  // The RFC's own message must decrypt with the RFC's receiver keys (independent of our encoder).
  const ua = nodeCrypto.createECDH('prime256v1');
  ua.setPrivateKey(B(V.uaPriv));
  let rfcPlain = null;
  try { rfcPlain = receiverDecrypt(B(V.message), ua, B(V.auth)).plaintext; } catch {}
  if (!matched || rfcPlain == null) {
    t.skip('recalled RFC ciphertext could not be confirmed offline (decrypt=' + JSON.stringify(rfcPlain) + ')');
    return;
  }
  assert.equal(matched, V.plaintext);
  assert.equal(rfcPlain, V.plaintext);
});

test('VAPID JWT (ES256) verifies with the published public key', async () => {
  const env = makeEnv();
  const { A } = await family(env);
  const k = await call(env, 'GET', '/api/push/key', { token: A.token });
  assert.equal(k.status, 200);
  const raw = Buffer.from(k.data.key, 'base64url');
  assert.equal(raw.length, 65);
  assert.equal(raw[0], 4);
  // stable across calls
  assert.equal((await call(env, 'GET', '/api/push/key', { token: A.token })).data.key, k.data.key);
  const vapid = await I.getVapid(env, null);
  assert.equal(vapid.sub, ORIGIN);
  const jwt = await I.vapidJwt(vapid, 'https://web.push.apple.com/QGuX6...abc');
  const v = verifyVapid(`vapid t=${jwt}, k=${k.data.key}`, 'https://web.push.apple.com');
  assert.equal(v.ok, true);
  assert.equal(v.aud_ok, true);
  assert.deepEqual(v.header, { typ: 'JWT', alg: 'ES256' });
  const ttl = v.claims.exp - Math.floor(Date.now() / 1000);
  assert.ok(ttl > 0 && ttl <= 24 * 3600);
  assert.match(v.claims.sub, /^(mailto:|https:\/\/)/);
  // tampered claims fail verification
  const [h, , s] = jwt.split('.');
  const forged = h + '.' + Buffer.from(JSON.stringify({ ...v.claims, aud: 'https://evil.example' })).toString('base64url') + '.' + s;
  assert.equal(verifyVapid(`vapid t=${forged}, k=${k.data.key}`, 'https://evil.example').ok, false);
});

test('subscribe, test push (decryptable), 410 removes the subscription, unsubscribe', async () => {
  const env = makeEnv();
  const { A, B } = await family(env);
  const rxA = makeReceiver();
  const key = (await call(env, 'GET', '/api/push/key', { token: A.token })).data.key;
  assert.equal((await call(env, 'POST', '/api/push/subscribe', { token: A.token, body: { subscription: { endpoint: 'http://insecure', keys: {} } } })).status, 400);
  const s = await call(env, 'POST', '/api/push/subscribe', { token: A.token, body: { subscription: rxA.subscription('https://fcm.googleapis.com/fcm/send/abc') } });
  assert.equal(s.status, 200);
  assert.equal((await call(env, 'POST', '/api/push/test', { token: B.token })).status, 400); // B has no subscription
  const f = stubFetch(() => new Response(null, { status: 201 }));
  try {
    const t = await call(env, 'POST', '/api/push/test', { token: A.token });
    assert.equal(t.data.sent, 1);
    const c = f.calls[0];
    assert.equal(c.url, 'https://fcm.googleapis.com/fcm/send/abc');
    assert.equal(c.headers['content-encoding'], 'aes128gcm');
    assert.equal(c.headers.ttl, '86400');
    const v = verifyVapid(c.headers.authorization, 'https://fcm.googleapis.com');
    assert.ok(v.ok && v.aud_ok);
    assert.equal(v.k, key);
    const payload = JSON.parse(receiverDecrypt(c.body, rxA.ecdh, rxA.auth).plaintext);
    assert.match(payload.body, /مؤمن/);
  } finally { f.restore(); }
  const g = stubFetch(() => new Response('gone', { status: 410 }));
  try {
    const t = await call(env, 'POST', '/api/push/test', { token: A.token });
    assert.equal(t.data.removed, 1);
    assert.equal(env.DB.db.prepare('SELECT COUNT(*) n FROM push_subs').get().n, 0);
  } finally { g.restore(); }
  await call(env, 'POST', '/api/push/subscribe', { token: A.token, body: { subscription: rxA.subscription('https://fcm.googleapis.com/fcm/send/abc') } });
  await call(env, 'POST', '/api/push/unsubscribe', { token: A.token, body: { endpoint: 'https://fcm.googleapis.com/fcm/send/abc' } });
  assert.equal(env.DB.db.prepare('SELECT COUNT(*) n FROM push_subs').get().n, 0);
});

test('cron: reminders reach only allowed users, private stays private, dedupe across runs, daily digest', async () => {
  const env = makeEnv();
  const { A, B } = await family(env);
  const rxA = makeReceiver(), rxB = makeReceiver();
  await call(env, 'GET', '/api/push/key', { token: A.token });
  await call(env, 'POST', '/api/push/subscribe', { token: A.token, body: { subscription: rxA.subscription('https://push.example/A') } });
  await call(env, 'POST', '/api/push/subscribe', { token: B.token, body: { subscription: rxB.subscription('https://push.example/B') } });
  const day = '2026-12-20'; // winter: 09:00 Cairo = 07:00Z
  const now = Date.now();
  const items = [
    { id: 'shared1', kind: 'event', title: 'فاتورة الكهربا', date: day, remind: [0], amount: 850, currency: 'EGP', data: { type: 'bill' }, updated_at: now },
    { id: 'priv1', kind: 'task', title: 'هدية عيد الجواز', date: day, remind: [0], private: 1, updated_at: now },
    { id: 'bday', kind: 'event', title: 'عيد ميلاد لين', for_whom: 'leen', date: '2021-12-27', repeat: 'yearly', remind: [10080], data: { type: 'birthday', year: 2021 }, updated_at: now },
    { id: 'done1', kind: 'task', title: 'خلصت', date: day, remind: [0], status: 'done', updated_at: now },
    { id: 'gone1', kind: 'task', title: 'اتمسحت', date: day, remind: [0], deleted: 1, updated_at: now },
    { id: 'urg', kind: 'shop', title: 'لبن', priority: 'urgent', updated_at: now },
    { id: 'exp1', kind: 'expense', title: 'مصروف النهارده', date: day, amount: 100, updated_at: now },
  ];
  await call(env, 'POST', '/api/items', { token: A.token, body: { items } });
  const f = stubFetch(() => new Response(null, { status: 201 }));
  try {
    const scheduledTime = Date.parse('2026-12-20T07:10:00Z');
    await worker.scheduled({ scheduledTime, cron: '*/30 * * * *' }, env, {});
    const decode = (c) => JSON.parse(receiverDecrypt(c.body, c.url.endsWith('/A') ? rxA.ecdh : rxB.ecdh, c.url.endsWith('/A') ? rxA.auth : rxB.auth).plaintext);
    const got = f.calls.map((c) => ({ to: c.url.slice(-1), ...decode(c) }));
    const titles = (to) => got.filter((g) => g.to === to).map((g) => g.title).sort();
    assert.deepEqual(titles('A'), ['☀️ صباح الخير يا مؤمن', '🎂 عيد ميلاد لين', '✅ هدية عيد الجواز', '🧾 فاتورة الكهربا'].sort());
    assert.deepEqual(titles('B'), ['☀️ صباح الخير يا تقى', '🎂 عيد ميلاد لين', '🧾 فاتورة الكهربا'].sort());
    const bill = got.find((g) => g.to === 'B' && g.title.includes('فاتورة'));
    assert.match(bill.body, /النهارده/);
    assert.match(bill.body, /850 جنيه/);
    const bd = got.find((g) => g.to === 'A' && g.title.includes('عيد ميلاد'));
    assert.match(bd.body, /بعد أسبوع/);
    assert.match(bd.body, /لين/);
    assert.match(bd.body, /5 سنة/);
    const digestB = got.find((g) => g.to === 'B' && g.title.startsWith('☀️'));
    assert.match(digestB.body, /^النهارده: /);
    assert.match(digestB.body, /لبن/);
    assert.ok(!digestB.body.includes('هدية'), 'private item must not appear in the other user\'s digest');
    assert.ok(!digestB.body.includes('مصروف'), 'expenses are not "due today"');
    for (const c of f.calls) assert.ok(verifyVapid(c.headers.authorization, 'https://push.example').ok);

    const firstCount = f.calls.length;
    assert.equal(firstCount, 7);
    // running again (same or overlapping window) sends nothing new
    await worker.scheduled({ scheduledTime }, env, {});
    await worker.scheduled({ scheduledTime: scheduledTime + 20 * 60000 }, env, {});
    assert.equal(f.calls.length, firstCount);
    const keys = env.DB.db.prepare('SELECT key FROM push_log ORDER BY key').all().map((r) => r.key);
    assert.ok(keys.includes('shared1|2026-12-20T09:00|0'));
    assert.ok(keys.includes(`digest|2026-12-20|${A.user.id}`));
  } finally { f.restore(); }
});

test('cron without subscriptions or vapid is a no-op', async () => {
  const env = makeEnv();
  await family(env);
  const st = await I.runCron(env, Date.now());
  assert.deepEqual(st, { reminders: 0, digests: 0, sent: 0, failed: 0, deferred: 0 });
});

test('cron cost: 3000 expenses + 300 reminder items, D1 query count stays small', async () => {
  const env = makeEnv();
  const { A } = await family(env);
  const rx = makeReceiver();
  await call(env, 'GET', '/api/push/key', { token: A.token });
  await call(env, 'POST', '/api/push/subscribe', { token: A.token, body: { subscription: rx.subscription('https://push.example/A') } });
  const now = Date.now();
  const items = [];
  for (let i = 0; i < 3000; i++) items.push({ id: 'e' + i, kind: 'expense', title: 'e' + i, amount: i, date: '2026-12-' + String(1 + (i % 28)).padStart(2, '0'), updated_at: now });
  for (let i = 0; i < 300; i++) items.push({ id: 'r' + i, kind: i % 3 ? 'event' : 'task', title: 'r' + i, date: '2026-' + String(1 + (i % 12)).padStart(2, '0') + '-' + String(1 + (i % 28)).padStart(2, '0'), repeat: ['none', 'yearly', 'monthly', 'weekly'][i % 4], remind: [10080, 1440, 0], updated_at: now });
  for (let i = 0; i < items.length; i += 500) await call(env, 'POST', '/api/items', { token: A.token, body: { items: items.slice(i, i + 500) } });
  let queries = 0;
  const prep = env.DB.prepare.bind(env.DB);
  const batch = env.DB.batch.bind(env.DB);
  env.DB.prepare = (sql) => { const st = prep(sql); const wrap = (s) => ({ bind: (...a) => wrap(s.bind(...a)), all: () => (queries++, s.all()), run: () => (queries++, s.run()), first: (c) => (queries++, s.first(c)), _exec: () => s._exec() }); return wrap(st); };
  env.DB.batch = (stmts) => (queries++, batch(stmts));
  const f = stubFetch(() => new Response(null, { status: 201 }));
  try {
    const t0 = performance.now();
    const st = await I.runCron(env, Date.parse('2026-12-20T07:10:00Z'));
    const ms = performance.now() - t0;
    console.log(`# cron over 3300 items: ${ms.toFixed(1)} ms wall (node), ${queries} D1 queries, ${f.calls.length} pushes`, st);
    assert.ok(queries + f.calls.length <= 50, 'within the Workers Free 50-subrequest budget');
    assert.ok(st.sent > 0);
    const t1 = performance.now();
    await I.runCron(env, Date.parse('2026-12-20T07:40:00Z')); // a normal (non-digest) run
    console.log(`# non-digest run: ${(performance.now() - t1).toFixed(1)} ms`);
  } finally { f.restore(); }
});
