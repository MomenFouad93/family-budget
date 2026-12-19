// Regression tests added by the independent QA review.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, call, family } from './helpers.mjs';

const item = (over = {}) => ({ id: crypto.randomUUID(), kind: 'task', title: 'مهمة', for_whom: 'home', updated_at: Date.now(), ...over });

test('a write that loses last-write-wins gets the server copy back (slow-clock phone converges)', async () => {
  const env = makeEnv();
  const { A, B } = await family(env);
  const t = Date.now();
  const it = item({ title: 'عيش فينو', updated_at: t });
  await call(env, 'POST', '/api/items', { token: A.token, body: { items: [it] } });
  const stale = await call(env, 'POST', '/api/items', { token: B.token, body: { items: [{ ...it, title: 'عيش بلدي', updated_at: t - 120000 }] } });
  assert.equal(stale.data.skipped, 1);
  assert.equal(stale.data.current.length, 1);
  assert.equal(stale.data.current[0].title, 'عيش فينو');
  const ok = await call(env, 'POST', '/api/items', { token: B.token, body: { items: [{ ...it, title: 'x', updated_at: t + 1000 }] } });
  assert.deepEqual(ok.data.current, []);
  // someone else's private item: only an id tombstone comes back, never its content
  const p = item({ title: 'سر', private: 1, updated_at: t });
  await call(env, 'POST', '/api/items', { token: A.token, body: { items: [p] } });
  const probe = await call(env, 'POST', '/api/items', { token: B.token, body: { items: [{ ...p, title: 'hack', updated_at: t + 1 }] } });
  assert.deepEqual(probe.data.current, [{ id: p.id, deleted: 1, updated_at: t }]);
});

test('file URLs use a read-only file token, not the account token', async () => {
  const env = makeEnv();
  const { A, B } = await family(env);
  const me = await call(env, 'GET', '/api/me', { token: B.token });
  const f = me.data.ftok;
  assert.match(f, /^[0-9a-f]{64}$/);
  assert.notEqual(f, B.token);
  const fd = new FormData();
  fd.append('file', new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }), 'a.png');
  const up = await call(env, 'POST', '/api/files', { token: A.token, raw: fd });
  const key = up.data.item.data.key;
  const dl = await call(env, 'GET', '/api/files/' + key + '?f=' + f);
  assert.equal(dl.status, 200);
  assert.equal(dl.res.headers.get('Content-Type'), 'image/png');
  assert.equal((await call(env, 'GET', '/api/files/' + key + '?f=' + 'a'.repeat(64))).status, 401);
  // the file token is useless for anything else
  assert.equal((await call(env, 'GET', '/api/sync', { token: f })).status, 401);
  assert.equal((await call(env, 'GET', '/api/sync?f=' + f)).status, 401);
});
