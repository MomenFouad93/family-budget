import test from 'node:test';
import assert from 'node:assert/strict';
import { I } from './helpers.mjs';

const Z = (s) => Date.parse(s);
const iso = (ms) => new Date(ms).toISOString().slice(0, 16) + 'Z';

test('Cairo wall time → UTC across Egypt DST (2026: starts Fri 24 Apr, ends Thu 29 Oct)', () => {
  assert.equal(iso(I.cairoToUtc('2026-04-23', '09:00')), '2026-04-23T07:00Z'); // UTC+2
  assert.equal(iso(I.cairoToUtc('2026-04-24', '09:00')), '2026-04-24T06:00Z'); // UTC+3
  assert.equal(iso(I.cairoToUtc('2026-10-29', '09:00')), '2026-10-29T06:00Z'); // still +3
  assert.equal(iso(I.cairoToUtc('2026-10-30', '09:00')), '2026-10-30T07:00Z'); // back to +2
  assert.equal(iso(I.cairoToUtc('2026-01-01', '00:00')), '2025-12-31T22:00Z'); // year boundary
  // non-existent wall time (spring gap 00:00–01:00) moves forward one hour
  assert.equal(iso(I.cairoToUtc('2026-04-24', '00:30')), '2026-04-23T22:30Z');
  // ambiguous wall time (autumn repeat 23:00–24:00) resolves to a single instant
  const amb = I.cairoToUtc('2026-10-29', '23:30');
  assert.equal(I.cairoParts(amb).time, '23:30');
  assert.equal(I.cairoParts(amb).date, '2026-10-29');
  // round trip every hour of the DST-change days
  for (const d of ['2026-04-23', '2026-04-25', '2026-10-28', '2026-10-30']) {
    for (let h = 0; h < 24; h++) {
      const t = String(h).padStart(2, '0') + ':15';
      const p = I.cairoParts(I.cairoToUtc(d, t));
      assert.equal(p.date + ' ' + p.time, d + ' ' + t);
    }
  }
  assert.equal(I.cairoToday(Z('2026-12-31T22:30:00Z')), '2027-01-01');
});

test('recurrence rules', () => {
  const leap = { kind: 'event', date: '2024-02-29', repeat: 'yearly', data: {} };
  assert.equal(I.occursOn(leap, '2024-02-29'), true);
  assert.equal(I.occursOn(leap, '2027-02-28'), true); // Feb 29 → Feb 28 in non-leap years
  assert.equal(I.occursOn(leap, '2027-03-01'), false);
  assert.equal(I.occursOn(leap, '2028-02-29'), true);
  assert.equal(I.occursOn(leap, '2028-02-28'), false);
  assert.equal(I.occursOn(leap, '2023-02-28'), false); // before start

  const m31 = { kind: 'event', date: '2026-01-31', repeat: 'monthly', data: {} };
  assert.equal(I.occursOn(m31, '2026-02-28'), true); // day 31 → last day
  assert.equal(I.occursOn(m31, '2026-03-31'), true);
  assert.equal(I.occursOn(m31, '2026-03-30'), false);
  assert.equal(I.occursOn(m31, '2026-04-30'), true);
  assert.equal(I.occursOn(m31, '2028-02-29'), true);

  const wk = { kind: 'task', date: '2026-12-17', repeat: 'weekly', data: {} };
  assert.equal(I.occursOn(wk, '2026-12-24'), true);
  assert.equal(I.occursOn(wk, '2026-12-31'), true);
  assert.equal(I.occursOn(wk, '2027-01-07'), true);
  assert.equal(I.occursOn(wk, '2026-12-25'), false);

  const once = { kind: 'task', date: '2026-12-20', repeat: 'none', data: {} };
  assert.equal(I.occursOn(once, '2026-12-20'), true);
  assert.equal(I.occursOn(once, '2026-12-21'), false);

  const med = { kind: 'med', date: '2026-12-01', repeat: 'none', data: { until: '2026-12-05' } };
  assert.equal(I.occursOn(med, '2026-12-03'), true); // meds are daily
  assert.equal(I.occursOn(med, '2026-12-06'), false); // after until

  const inv = { kind: 'invest', date: '2025-01-01', repeat: 'none', data: { maturity: '2028-01-01' } };
  assert.equal(I.occursOn(inv, '2028-01-01'), true); // invest reminders anchor on maturity
  assert.equal(I.occursOn(inv, '2025-01-01'), false);
});

test('reminder window: 09:00 default, DST shift, med times', () => {
  const daily = { id: 'd', kind: 'task', date: '2026-04-01', repeat: 'daily', remind: [0], data: {} };
  const win = (now) => I.dueReminders(daily, Z(now) - 35 * 60000, Z(now));
  // before DST: 09:00 Cairo = 07:00Z
  assert.equal(win('2026-04-23T07:10:00Z').length, 1);
  assert.equal(win('2026-04-23T06:10:00Z').length, 0);
  // after DST starts: 09:00 Cairo = 06:00Z
  const r = win('2026-04-24T06:10:00Z');
  assert.equal(r.length, 1);
  assert.equal(r[0].date, '2026-04-24');
  assert.equal(r[0].time, '09:00');
  assert.equal(win('2026-04-24T07:10:00Z').length, 0);
  // after DST ends
  assert.equal(win('2026-10-30T07:05:00Z').length, 1);
  assert.equal(win('2026-10-30T06:05:00Z').length, 0);
  // window edges: (now-35m, now]
  assert.equal(win('2026-10-30T07:00:00Z').length, 1);
  assert.equal(win('2026-10-30T07:35:00Z').length, 0);

  const med = { id: 'm', kind: 'med', date: '2026-06-01', repeat: 'daily', remind: [], data: { times: ['08:00', '20:00'], until: '2026-06-03' } };
  const mr = I.dueReminders(med, Z('2026-06-02T17:00:00Z') - 35 * 60000, Z('2026-06-02T17:00:00Z')); // 20:00 Cairo summer
  assert.equal(mr.length, 1);
  assert.equal(mr[0].time, '20:00');
  assert.equal(mr[0].offset, 0);
  assert.equal(I.dueReminders(med, Z('2026-06-04T05:00:00Z') - 35 * 60000, Z('2026-06-04T05:00:00Z')).length, 0); // past until
});

test('reminder window across year boundary with a 14-day offset', () => {
  const bday = { id: 'b', kind: 'event', title: 'عيد ميلاد', date: '2020-01-03', repeat: 'yearly', remind: [20160, 1440, 0], data: { type: 'birthday', year: 2020 } };
  // 14 days before 2026-01-03 09:00 Cairo (UTC+2) = 2025-12-20T07:00Z
  const r = I.dueReminders(bday, Z('2025-12-20T07:20:00Z') - 35 * 60000, Z('2025-12-20T07:20:00Z'));
  assert.equal(r.length, 1);
  assert.equal(r[0].date, '2026-01-03');
  assert.equal(r[0].offset, 20160);
  const r2 = I.dueReminders(bday, Z('2026-01-02T07:00:00Z') - 35 * 60000, Z('2026-01-02T07:00:00Z'));
  assert.deepEqual(r2.map((x) => [x.date, x.offset]), [['2026-01-03', 1440]]);
  // timed item at 00:15 on Jan 1 with 30-min reminder fires on Dec 31 local
  const ny = { id: 'n', kind: 'event', date: '2026-01-01', time: '00:15', repeat: 'yearly', remind: [30], data: {} };
  const fire = Z('2026-12-31T21:45:00Z'); // 2027-01-01 00:15 Cairo (+2) − 30 min
  const r3 = I.dueReminders(ny, fire - 60000, fire + 60000);
  assert.deepEqual(r3.map((x) => x.date), ['2027-01-01']);
});
