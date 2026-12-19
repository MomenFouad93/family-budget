import test from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, call, family, I } from './helpers.mjs';

const item = (over = {}) => ({ id: crypto.randomUUID(), kind: 'task', title: 'مهمة', for_whom: 'home', updated_at: Date.now(), ...over });

test('version and state are public; non-api goes to assets', async () => {
  const env = makeEnv();
  const v = await call(env, 'GET', '/api/version');
  assert.equal(v.status, 200);
  assert.equal(v.data.version, '2026.12.19-1');
  const s = await call(env, 'GET', '/api/state');
  assert.deepEqual(s.data.setup, false);
  const a = await call(env, 'GET', '/index.html');
  assert.equal(await a.res.text(), 'asset:/index.html');
  const nf = await call(env, 'GET', '/api/nope');
  assert.equal(nf.status, 404);
  assert.ok(nf.data.error);
});

test('setup → invite → join flow, one-time codes, me', async () => {
  const env = makeEnv();
  const a = await call(env, 'POST', '/api/setup', { body: { name: 'مؤمن' } });
  assert.equal(a.status, 200);
  assert.equal(a.data.user.role, 'admin');
  assert.match(a.data.token, /^[A-Za-z0-9_-]{43}$/);
  // token stored only as hash
  const rows = env.DB.db.prepare('SELECT token_hash FROM users').all();
  assert.notEqual(rows[0].token_hash, a.data.token);
  assert.equal(rows[0].token_hash.length, 64);
  // setup only once
  const again = await call(env, 'POST', '/api/setup', { body: { name: 'x' } });
  assert.equal(again.status, 409);
  assert.equal((await call(env, 'GET', '/api/state')).data.setup, true);

  const inv = await call(env, 'POST', '/api/invite', { token: a.data.token });
  assert.equal(inv.status, 200);
  assert.ok(inv.data.code.length >= 10);
  const b = await call(env, 'POST', '/api/join', { body: { code: inv.data.code, name: 'تقى' } });
  assert.equal(b.status, 200);
  assert.equal(b.data.user.role, 'member');
  const reuse = await call(env, 'POST', '/api/join', { body: { code: inv.data.code, name: 'حد تاني' } });
  assert.equal(reuse.status, 410);
  // expired code
  const inv2 = await call(env, 'POST', '/api/invite', { token: a.data.token });
  env.DB.db.prepare('UPDATE invites SET expires_at = 1 WHERE code = ?').run(inv2.data.code);
  assert.equal((await call(env, 'POST', '/api/join', { body: { code: inv2.data.code, name: 'z' } })).status, 410);

  const me = await call(env, 'GET', '/api/me', { token: b.data.token });
  assert.equal(me.data.user.name, 'تقى');
  assert.deepEqual(me.data.users.map((u) => u.name), ['مؤمن', 'تقى']);
  assert.equal(me.data.settings.people[0].id, 'home');
  assert.equal(me.data.settings.groq, false);

  const rl = await call(env, 'POST', '/api/relink', { body: { token: b.data.token } });
  assert.equal(rl.data.user.id, b.data.user.id);
  assert.equal((await call(env, 'POST', '/api/relink', { body: { token: 'x'.repeat(43) } })).status, 401);
});

test('401 without or with bad token', async () => {
  const env = makeEnv();
  await family(env);
  for (const [m, p] of [['GET', '/api/me'], ['GET', '/api/sync'], ['POST', '/api/items'], ['POST', '/api/invite'], ['GET', '/api/push/key'], ['POST', '/api/parse']]) {
    const r = await call(env, m, p, { body: m === 'POST' ? {} : undefined });
    assert.equal(r.status, 401, p);
    assert.equal(r.data.error, 'not linked');
  }
  assert.equal((await call(env, 'GET', '/api/me', { token: 'A'.repeat(43) })).status, 401);
});

test('settings: groq_key write-only + admin-only, vapid never exposed or writable', async () => {
  const env = makeEnv();
  const { A, B } = await family(env);
  assert.equal((await call(env, 'POST', '/api/settings', { token: B.token, body: { key: 'groq_key', value: 'gsk_secret' } })).status, 403);
  const w = await call(env, 'POST', '/api/settings', { token: A.token, body: { key: 'groq_key', value: 'gsk_secret_123' } });
  assert.equal(w.status, 200);
  assert.equal((await call(env, 'POST', '/api/settings', { token: A.token, body: { key: 'vapid', value: { publicKey: 'x' } } })).status, 400);
  await call(env, 'GET', '/api/push/key', { token: A.token }); // creates vapid
  for (const tok of [A.token, B.token]) {
    const me = await call(env, 'GET', '/api/me', { token: tok });
    const sy = await call(env, 'GET', '/api/sync', { token: tok });
    for (const r of [me, sy]) {
      const s = JSON.stringify(r.data);
      assert.ok(!s.includes('gsk_secret_123'), 'groq key leaked');
      assert.ok(!s.includes('privateJwk') && !s.includes('"vapid"'), 'vapid leaked');
      assert.equal(r.data.settings.groq, true);
    }
  }
  // any user may edit people/cats/methods/rates
  const people = [{ id: 'home', name: 'البيت' }, { id: 'momen', name: 'مؤمن' }, { id: 'nana', name: 'تيتة' }];
  assert.equal((await call(env, 'POST', '/api/settings', { token: B.token, body: { key: 'people', value: people } })).status, 200);
  assert.equal((await call(env, 'POST', '/api/settings', { token: B.token, body: { key: 'rates', value: [] } })).status, 400);
  const me = await call(env, 'GET', '/api/me', { token: A.token });
  assert.equal(me.data.settings.people[2].name, 'تيتة');
  // clear key
  await call(env, 'POST', '/api/settings', { token: A.token, body: { key: 'groq_key', value: '' } });
  assert.equal((await call(env, 'GET', '/api/me', { token: A.token })).data.settings.groq, false);
});

test('items: private item hidden from other user in sync; others cannot edit it', async () => {
  const env = makeEnv();
  const { A, B } = await family(env);
  const priv = item({ title: 'هدية سر', private: 1 });
  const shared = item({ title: 'لبن', kind: 'shop', remind: [1440, 0], data: { x: 1 } });
  const r = await call(env, 'POST', '/api/items', { token: A.token, body: { items: [priv, shared] } });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.applied, 2);
  const sa = await call(env, 'GET', '/api/sync?since=0', { token: A.token });
  const sb = await call(env, 'GET', '/api/sync?since=0', { token: B.token });
  assert.deepEqual(sa.data.items.map((i) => i.title).sort(), ['لبن', 'هدية سر'].sort());
  assert.deepEqual(sb.data.items.map((i) => i.title), ['لبن']);
  const got = sa.data.items.find((i) => i.id === shared.id);
  assert.deepEqual(got.remind, [1440, 0]);
  assert.deepEqual(got.data, { x: 1 });
  assert.equal(got.created_by, A.user.id);
  // B tries to overwrite A's private item (knows the id) → ignored
  const hack = await call(env, 'POST', '/api/items', { token: B.token, body: { items: [{ ...priv, title: 'hacked', private: 0, updated_at: Date.now() + 1000 }] } });
  assert.equal(hack.data.applied, 0);
  const row = env.DB.db.prepare('SELECT title, private, created_by FROM items WHERE id = ?').get(priv.id);
  assert.equal(row.title, 'هدية سر');
  assert.equal(row.private, 1);
  assert.equal(row.created_by, A.user.id);
  // B edits shared item: created_by stays A; B cannot make it private
  await call(env, 'POST', '/api/items', { token: B.token, body: { items: [{ ...shared, title: 'لبن كامل الدسم', private: 1, updated_at: Date.now() + 2000 }] } });
  const row2 = env.DB.db.prepare('SELECT title, private, created_by FROM items WHERE id = ?').get(shared.id);
  assert.equal(row2.title, 'لبن كامل الدسم');
  assert.equal(row2.private, 0);
  assert.equal(row2.created_by, A.user.id);
  // invalid items rejected (bad kind / no id)
  const bad = await call(env, 'POST', '/api/items', { token: A.token, body: { items: [{ id: 'x1', kind: 'pizza' }, { kind: 'task' }] } });
  assert.equal(bad.data.applied, 0);
  assert.equal(bad.data.rejected.length, 2);
});

test('shared item made private → other user gets an id-only tombstone (no content)', async () => {
  const env = makeEnv();
  const { A, B } = await family(env);
  const it = item({ title: 'كان مشترك', notes: 'سر', updated_at: Date.now() - 5000 });
  await call(env, 'POST', '/api/items', { token: A.token, body: { items: [it] } });
  const s0 = await call(env, 'GET', '/api/sync?since=0', { token: B.token });
  assert.equal(s0.data.items.length, 1);
  await call(env, 'POST', '/api/items', { token: A.token, body: { items: [{ ...it, private: 1, notes: 'سر جديد', updated_at: Date.now() }] } });
  const s1 = await call(env, 'GET', '/api/sync?since=' + s0.data.now, { token: B.token });
  assert.equal(s1.data.items.length, 1);
  assert.deepEqual(Object.keys(s1.data.items[0]).sort(), ['deleted', 'id', 'updated_at']);
  assert.equal(s1.data.items[0].deleted, 1);
  assert.ok(!JSON.stringify(s1.data).includes('سر'));
  const sa = await call(env, 'GET', '/api/sync?since=' + s0.data.now, { token: A.token });
  assert.equal(sa.data.items[0].notes, 'سر جديد');
  assert.equal(sa.data.items[0].private, 1);
});

test('last-write-wins on updated_at', async () => {
  const env = makeEnv();
  const { A, B } = await family(env);
  const t = Date.now();
  const it = item({ title: 'v1', updated_at: t - 10000 });
  await call(env, 'POST', '/api/items', { token: A.token, body: { items: [it] } });
  await call(env, 'POST', '/api/items', { token: B.token, body: { items: [{ ...it, title: 'v3', updated_at: t - 1000 }] } });
  const older = await call(env, 'POST', '/api/items', { token: A.token, body: { items: [{ ...it, title: 'v2-stale', updated_at: t - 5000 }] } });
  assert.equal(older.data.applied, 0);
  assert.equal(older.data.skipped, 1);
  const same = await call(env, 'POST', '/api/items', { token: A.token, body: { items: [{ ...it, title: 'tie', updated_at: t - 1000 }] } });
  assert.equal(same.data.applied, 0);
  const s = await call(env, 'GET', '/api/sync', { token: A.token });
  assert.equal(s.data.items.find((x) => x.id === it.id).title, 'v3');
  // far-future clocks are clamped
  await call(env, 'POST', '/api/items', { token: A.token, body: { items: [{ ...it, title: 'future', updated_at: t + 365 * 86400000 }] } });
  const r = env.DB.db.prepare('SELECT updated_at FROM items WHERE id = ?').get(it.id);
  assert.ok(r.updated_at <= Date.now() + 5 * 60000 + 1000);
});

test('delete tombstone and incremental sync (server-stamped rev catches offline edits)', async () => {
  const env = makeEnv();
  const { A, B } = await family(env);
  const it = item({ title: 'هتتمسح', updated_at: Date.now() - 60000 });
  await call(env, 'POST', '/api/items', { token: A.token, body: { items: [it] } });
  const s1 = await call(env, 'GET', '/api/sync?since=0', { token: B.token });
  assert.equal(s1.data.items.length, 1);
  await new Promise((r) => setTimeout(r, 15));
  const sinceB = s1.data.now + 20000; // pretend B synced well after (beyond overlap)
  // A deletes; and A also pushes an item edited OFFLINE long ago (old updated_at)
  const offline = item({ title: 'اتعملت أوفلاين', updated_at: Date.now() - 3600000 });
  // Simulate the server clock moving past B's last sync by bumping rev afterwards
  await call(env, 'POST', '/api/items', { token: A.token, body: { items: [{ ...it, deleted: 1, updated_at: Date.now() }, offline] } });
  env.DB.db.prepare('UPDATE items SET rev = rev + 40000').run();
  const s2 = await call(env, 'GET', '/api/sync?since=' + sinceB, { token: B.token });
  const tomb = s2.data.items.find((x) => x.id === it.id);
  assert.equal(tomb.deleted, 1);
  assert.ok(s2.data.items.find((x) => x.id === offline.id), 'offline edit with old updated_at must still sync');
  // full sync omits tombstones
  const full = await call(env, 'GET', '/api/sync?since=0', { token: B.token });
  assert.ok(!full.data.items.find((x) => x.id === it.id));
  assert.ok(typeof s2.data.now === 'number');
});

test('items: large posts are chunked into D1 batches', async () => {
  const env = makeEnv();
  const { A } = await family(env);
  const items = Array.from({ length: 130 }, (_, i) => item({ title: 'i' + i }));
  const r = await call(env, 'POST', '/api/items', { token: A.token, body: { items } });
  assert.equal(r.data.applied, 130);
  assert.ok(Math.max(...env.DB.batches) <= 50);
  const tooMany = await call(env, 'POST', '/api/items', { token: A.token, body: { items: Array.from({ length: 501 }, () => item()) } });
  assert.equal(tooMany.status, 413);
});

test('files: upload, download, private access, unsafe mime served as attachment', async () => {
  const env = makeEnv();
  const { A, B } = await family(env);
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5]);
  const fd = new FormData();
  fd.append('file', new Blob([png], { type: 'image/png' }), 'كارت لين.png');
  fd.append('title', 'كارت التطعيم');
  fd.append('for_whom', 'leen');
  const up = await call(env, 'POST', '/api/files', { token: A.token, raw: fd });
  assert.equal(up.status, 200);
  assert.equal(up.data.kind, 'file');
  assert.equal(up.data.item.title, 'كارت التطعيم');
  assert.match(up.data.data.key, /^f\/[0-9a-f-]{36}$/);
  assert.equal(up.data.data.size, png.length);
  const key = up.data.data.key;
  // B downloads using ?t= token
  const dl = await call(env, 'GET', '/api/files/' + key + '?t=' + B.token);
  assert.equal(dl.status, 200);
  assert.equal(dl.res.headers.get('Content-Type'), 'image/png');
  assert.deepEqual(new Uint8Array(await dl.res.arrayBuffer()), png);
  assert.equal((await call(env, 'GET', '/api/files/' + key)).status, 401);
  // appears in sync for B
  const sb = await call(env, 'GET', '/api/sync', { token: B.token });
  assert.ok(sb.data.items.find((x) => x.kind === 'file'));

  // private file: invisible and undownloadable for B, even via a forged public item pointing at the key
  const fd2 = new FormData();
  fd2.append('file', new Blob(['<script>alert(1)</script>'], { type: 'text/html' }), 'x.html');
  fd2.append('private', '1');
  const up2 = await call(env, 'POST', '/api/files', { token: A.token, raw: fd2 });
  const key2 = up2.data.data.key;
  assert.equal((await call(env, 'GET', '/api/files/' + key2 + '?t=' + B.token)).status, 404);
  await call(env, 'POST', '/api/items', { token: B.token, body: { items: [item({ kind: 'file', data: { key: key2 } })] } });
  assert.equal((await call(env, 'GET', '/api/files/' + key2 + '?t=' + B.token)).status, 404);
  const own = await call(env, 'GET', '/api/files/' + key2, { token: A.token });
  assert.equal(own.status, 200);
  assert.equal(own.res.headers.get('Content-Type'), 'application/octet-stream');
  assert.match(own.res.headers.get('Content-Disposition'), /^attachment/);
  assert.equal(own.res.headers.get('X-Content-Type-Options'), 'nosniff');
  // deleted file item → 404
  await call(env, 'POST', '/api/items', { token: A.token, body: { items: [{ ...up.data.item, deleted: 1, updated_at: Date.now() + 1 }] } });
  assert.equal((await call(env, 'GET', '/api/files/' + key + '?t=' + A.token)).status, 404);
  assert.equal((await call(env, 'GET', '/api/files/f/does-not-exist-123?t=' + A.token)).status, 404);
});

test('normItem whitelists enums and numbers', () => {
  const it = I.normItem({ id: 'a1', kind: 'expense', amount: '١٢٥٠', currency: 'BTC', repeat: 'hourly', date: '2026-02-30', time: '25:00', remind: '[1440,"x",0,-5]', status: 'weird' }, { id: 'u' }, 1000);
  assert.equal(it.amount, 1250);
  assert.equal(it.currency, 'EGP');
  assert.equal(it.repeat, 'none');
  assert.equal(it.date, '');
  assert.equal(it.time, '');
  assert.equal(it.remind, '[1440,0]');
  assert.equal(it.status, 'open');
});
