import test from 'node:test';
import assert from 'node:assert/strict';
import { I, makeEnv, call, family, stubFetch } from './helpers.mjs';

const ctx = {
  today: '2026-12-19', who: '', speaker: 'momen',
  people: [{ id: 'home', name: 'البيت' }, { id: 'momen', name: 'مؤمن' }, { id: 'taqa', name: 'تقى' }, { id: 'leen', name: 'لين' }, { id: 'tia', name: 'تيا' }],
  cats: ['أكل وبقالة', 'مواصلات وبنزين', 'أخرى'], methods: ['كاش', 'كريدت'],
};

test('sanitisation: bad kinds dropped, bad dates cleared, enums/people whitelisted, max 15', () => {
  const raw = {
    items: [
      { kind: 'pizza', title: 'x' },
      { kind: 'file', title: 'no files from voice' },
      { kind: 'EXPENSE', title: 'بنزين', amount: '٢٥٠', currency: 'BTC', date: '2026-13-45', category: 'مواصلات وبنزين', method: 'كريدت', for_whom: 'ghost', paid_by: 'nobody' },
      { kind: 'expense', title: 'حاجة', amount: -5, category: 'مش موجودة', method: 'bitcoin' },
      { kind: 'birthday', title: 'عيد ميلاد تيا', event_type: 'birthday', date: '2024-02-29', year: 2024, for_whom: 'tia', repeat: 'none' },
      { kind: 'med', title: 'شراب', times: ['8:00', '20:00', 'bad'], until: '2026-12-23', dose: '5 مللي', for_whom: 'leen' },
      { kind: 'debt', title: 'سلفة', amount: 2000, dir: 'sideways', party: 'أحمد', priority: 'urgent' },
      { kind: 'invest', inv_type: 'gold', grams: '10', karat: 22, maturity: 'soon' },
      { kind: 'shop', title: 'لبن', priority: 'super', time: '7pm' },
      'garbage', null,
    ],
  };
  const out = I.sanitizeDrafts(raw, ctx);
  assert.deepEqual(out.map((x) => x.kind), ['expense', 'expense', 'event', 'med', 'debt', 'invest', 'shop']);
  const [e1, e2, ev, med, debt, inv, shop] = out;
  assert.equal(e1.amount, 250);
  assert.equal(e1.currency, 'EGP');
  assert.equal(e1.date, '2026-12-19'); // invalid date dropped → expense defaults to today
  assert.equal(e1.for_whom, 'home');
  assert.equal(e1.paid_by, 'momen'); // unknown person → speaker
  assert.equal(e1.method, 'كريدت');
  assert.equal(e2.amount, null);
  assert.equal(e2.category, 'أخرى');
  assert.equal(e2.method, '');
  assert.equal(ev.repeat, 'yearly');
  assert.equal(ev.data.type, 'birthday');
  assert.equal(ev.data.year, 2024);
  assert.deepEqual(ev.remind, [10080, 1440, 0]);
  assert.equal(ev.for_whom, 'tia');
  assert.deepEqual(med.data.times, ['08:00', '20:00']);
  assert.equal(med.data.until, '2026-12-23');
  assert.equal(med.repeat, 'daily');
  assert.equal(med.date, '2026-12-19');
  assert.equal(debt.data.dir, 'we_owe');
  assert.equal(debt.data.party, 'أحمد');
  assert.equal(debt.priority, 'urgent');
  assert.equal(inv.data.type, 'gold');
  assert.equal(inv.data.grams, 10);
  assert.equal(inv.data.karat, null);
  assert.equal(inv.data.maturity, '');
  assert.equal(inv.title, 'استثمار');
  assert.equal(shop.priority, 'normal');
  assert.equal(shop.time, '');
  assert.ok(out.every((x) => !('id' in x) && x.private === 0 && x.status === 'open'));

  const many = I.sanitizeDrafts({ items: Array.from({ length: 20 }, (_, i) => ({ kind: 'shop', title: 'i' + i })) }, { ...ctx, who: 'tia' });
  assert.equal(many.length, 15);
  assert.ok(many.every((x) => x.for_whom === 'tia')); // chosen person is the default
  assert.deepEqual(I.sanitizeDrafts([{ kind: 'task', title: 'array root' }], ctx).length, 1);
  assert.deepEqual(I.sanitizeDrafts(null, ctx), []);
});

test('robust JSON extraction and Workers AI output shapes', () => {
  const X = I.extractJson;
  assert.deepEqual(X('{"items":[]}'), { items: [] });
  assert.deepEqual(X('<think>let me think {not json}</think>\n```json\n{"items":[{"kind":"shop"}]}\n```'), { items: [{ kind: 'shop' }] });
  assert.deepEqual(X('Sure! Here it is: {"items":[{"title":"a } tricky \\" one"}]} hope it helps'), { items: [{ title: 'a } tricky " one' }] });
  assert.deepEqual(X('reasoning... </think> {"items":[1]}'), { items: [1] });
  assert.deepEqual(X('prefix {bad} then {"items":[2]}'), { items: [2] });
  assert.deepEqual(X('[{"kind":"task"}]'), [{ kind: 'task' }]);
  assert.deepEqual(X({ items: [] }), { items: [] });
  assert.equal(X('no json here'), null);
  assert.equal(X(''), null);

  assert.equal(I.aiText({ response: 'hi' }), 'hi');
  assert.equal(I.aiText({ output: [{ type: 'reasoning', content: [{ type: 'reasoning_text', text: 'hmm' }] }, { type: 'message', content: [{ type: 'output_text', text: '{"items":[]}' }] }] }), '{"items":[]}');
  assert.equal(I.aiText({ choices: [{ message: { content: 'c' } }] }), 'c');
  assert.equal(I.aiText({ output_text: 'o' }), 'o');
  assert.deepEqual(I.aiText({ response: { items: [] } }), { items: [] });
});

test('prompt carries Cairo date, weekday, people, categories and few-shot examples', () => {
  const p = I.systemPrompt({ ...ctx, who: 'leen' });
  assert.ok(p.includes('2026-12-19'));
  assert.ok(p.includes('السبت')); // 2026-12-19 is a Saturday
  assert.ok(p.includes('2026-12-20 (بكرة)'));
  assert.ok(p.includes('2027-01-01')); // "أول الشهر"
  assert.ok(p.includes('leen=لين'));
  assert.ok(p.includes('«مواصلات وبنزين»'));
  assert.ok(p.includes('owed_to_us'));
  assert.ok(p.includes('عيد ميلاد'));
});

const gptOss = (text) => ({ output: [{ type: 'reasoning', content: [{ type: 'reasoning_text', text: 'thinking' }] }, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] });

test('/api/parse with Workers AI (gpt-oss) and fallback to llama', async () => {
  let fail = false;
  const env = makeEnv(async (model, input) => {
    if (model === '@cf/openai/gpt-oss-120b') {
      if (fail) throw new Error('3040: capacity');
      assert.equal(input.messages[0].role, 'system');
      assert.equal(input.messages[1].content, 'اشتري لبن وعيش ضروري');
      assert.ok(input.max_tokens >= 2000);
      return gptOss('```json\n{"items":[{"kind":"shop","title":"لبن"},{"kind":"shop","title":"عيش","priority":"urgent"},{"kind":"rocket","title":"x"}]}\n```');
    }
    if (model === '@cf/meta/llama-3.3-70b-instruct-fp8-fast') {
      assert.equal(input.messages[0].role, 'system');
      return { response: 'Here: {"items":[{"kind":"task","title":"من llama"}]}' };
    }
    throw new Error('unexpected model ' + model);
  });
  const { A } = await family(env);
  const r = await call(env, 'POST', '/api/parse', { token: A.token, body: { text: 'اشتري لبن وعيش ضروري', who: 'tia' } });
  assert.equal(r.status, 200);
  assert.equal(r.data.text, 'اشتري لبن وعيش ضروري');
  assert.deepEqual(r.data.items.map((x) => [x.kind, x.title, x.priority, x.for_whom]), [['shop', 'لبن', 'normal', 'tia'], ['shop', 'عيش', 'urgent', 'tia']]);
  // nothing saved by parsing
  assert.equal(env.DB.db.prepare('SELECT COUNT(*) n FROM items').get().n, 0);
  fail = true;
  const r2 = await call(env, 'POST', '/api/parse', { token: A.token, body: { text: 'اشتري لبن وعيش ضروري' } });
  assert.equal(r2.data.items[0].title, 'من llama');
  assert.deepEqual(env.AI.calls.slice(-3).map((c) => c.model), ['@cf/openai/gpt-oss-120b', '@cf/openai/gpt-oss-120b', '@cf/meta/llama-3.3-70b-instruct-fp8-fast']);
  assert.ok(env.AI.calls.at(-2).input.instructions, 'second gpt-oss try uses the Responses-style input');
  env.AI.handler = async () => ({ response: 'sorry, no' });
  const r3 = await call(env, 'POST', '/api/parse', { token: A.token, body: { text: 'كلام' } });
  assert.equal(r3.status, 502);
  assert.ok(r3.data.error);
  assert.equal((await call(env, 'POST', '/api/parse', { token: A.token, body: { text: '' } })).status, 400);
});

test('/api/parse with Groq key uses Groq json_schema and never leaks the key; falls back to Workers AI', async () => {
  const env = makeEnv(async () => gptOss('{"items":[{"kind":"note","title":"cf fallback"}]}'));
  const { A } = await family(env);
  await call(env, 'POST', '/api/settings', { token: A.token, body: { key: 'groq_key', value: 'gsk_TESTKEY_42' } });
  let groqStatus = 200;
  const f = stubFetch(async (c) => {
    assert.equal(c.url, 'https://api.groq.com/openai/v1/chat/completions');
    if (groqStatus !== 200) return new Response('{"error":"bad key"}', { status: groqStatus });
    const b = JSON.parse(new TextDecoder().decode(c.body));
    assert.equal(b.model, 'openai/gpt-oss-120b');
    assert.equal(b.response_format.type, 'json_schema');
    assert.equal(b.response_format.json_schema.strict, true);
    return Response.json({ choices: [{ message: { content: '{"items":[{"kind":"expense","title":"بنزين","amount":250,"category":"مواصلات وبنزين","method":"كريدت"}]}' } }] });
  });
  try {
    const r = await call(env, 'POST', '/api/parse', { token: A.token, body: { text: 'دفعت 250 بنزين بالكريدت' } });
    assert.equal(r.status, 200);
    assert.equal(f.calls[0].headers.authorization, 'Bearer gsk_TESTKEY_42');
    assert.equal(r.data.items[0].amount, 250);
    assert.equal(r.data.items[0].method, 'كريدت');
    assert.equal(r.data.items[0].category, 'مواصلات وبنزين');
    assert.ok(!JSON.stringify(r.data).includes('gsk_'));
    assert.equal(env.AI.calls.length, 0);
    groqStatus = 401;
    const r2 = await call(env, 'POST', '/api/parse', { token: A.token, body: { text: 'ملاحظة' } });
    assert.equal(r2.data.items[0].title, 'cf fallback');
    assert.ok(!JSON.stringify(r2.data).includes('gsk_'));
  } finally { f.restore(); }
});

test('/api/voice: Workers AI whisper turbo (base64) with fallback to whisper (bytes), X-Who default', async () => {
  let turboFails = false;
  const audio = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 77, 52, 65, 32, 1, 2, 3]);
  const env = makeEnv(async (model, input) => {
    if (model === '@cf/openai/whisper-large-v3-turbo') {
      if (turboFails) throw new Error('turbo down');
      assert.equal(input.language, 'ar');
      assert.ok(input.initial_prompt);
      assert.deepEqual(new Uint8Array(Buffer.from(input.audio, 'base64')), audio);
      return { text: ' اشتري بامبرز ', transcription_info: {} };
    }
    if (model === '@cf/openai/whisper') {
      assert.ok(Array.isArray(input.audio));
      assert.deepEqual(input.audio, [...audio]);
      return { text: 'اشتري حفاضات' };
    }
    if (model === '@cf/openai/gpt-oss-120b') return gptOss('{"items":[{"kind":"shop","title":"بامبرز"}]}');
    throw new Error('unexpected ' + model);
  });
  const { A } = await family(env);
  const r = await call(env, 'POST', '/api/voice', { token: A.token, raw: audio, headers: { 'Content-Type': 'audio/mp4', 'X-Who': 'tia' } });
  assert.equal(r.status, 200);
  assert.equal(r.data.text, 'اشتري بامبرز');
  assert.equal(r.data.items[0].for_whom, 'tia');
  turboFails = true;
  const r2 = await call(env, 'POST', '/api/voice', { token: A.token, raw: audio, headers: { 'Content-Type': 'audio/mp4' } });
  assert.equal(r2.data.text, 'اشتري حفاضات');
  assert.equal(r2.data.items[0].for_whom, 'home');
  assert.equal((await call(env, 'POST', '/api/voice', { token: A.token, raw: new Uint8Array(0) })).status, 400);
});

test('/api/voice with Groq key uses whisper-large-v3 (ar)', async () => {
  const env = makeEnv(async (model) => {
    if (model === '@cf/openai/gpt-oss-120b') return gptOss('{"items":[]}');
    throw new Error('should not transcribe with Workers AI');
  });
  const { A } = await family(env);
  await call(env, 'POST', '/api/settings', { token: A.token, body: { key: 'groq_key', value: 'gsk_V' } });
  const f = stubFetch(async (c) => {
    if (c.url.endsWith('/audio/transcriptions')) {
      const body = new TextDecoder().decode(c.body);
      assert.match(body, /whisper-large-v3/);
      assert.match(body, /name="language"\r\n\r\nar/);
      return Response.json({ text: 'سجل ملاحظة' });
    }
    return Response.json({ choices: [{ message: { content: '{"items":[{"kind":"note","title":"ملاحظة"}]}' } }] });
  });
  try {
    const r = await call(env, 'POST', '/api/voice', { token: A.token, raw: new Uint8Array([1, 2, 3]), headers: { 'Content-Type': 'audio/webm;codecs=opus' } });
    assert.equal(r.status, 200);
    assert.equal(r.data.text, 'سجل ملاحظة');
    assert.equal(r.data.items[0].kind, 'note');
  } finally { f.restore(); }
});
