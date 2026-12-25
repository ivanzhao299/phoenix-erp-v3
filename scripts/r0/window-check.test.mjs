import test from 'node:test';
import assert from 'node:assert/strict';
import { assess } from './window-check.mjs';
function scenario() {
  const day = '2026-12-25',
    warehouse = 'one';
  const days = [1000, 1100, 1400, 1450].map((closing, i) => ({
    warehouse,
    day: '2026-12-' + (25 + i),
    mode: 'TIMER',
    timely: true,
    closing,
    bridge: i === 3 ? 50 : 0,
    balanced: true,
    seals: 1,
    agrees: true,
    digest: String(i).repeat(64),
    timer_window: i === 3,
  }));
  const events = [
    { event: 'OPEN', day, warehouse, quantity: 0 },
    { event: 'READY', pid: 17 },
    ...days.map((d, i) => ({
      event: 'SEALED',
      day: d.day,
      digest: d.digest,
      quantity: d.closing,
      bridge: d.bridge,
      complete: i > 0,
    })),
    { event: 'OBSERVATION_FINISHED' },
  ];
  events.splice(
    4,
    0,
    { event: 'RESTART_BEGIN', at: '2026-12-27T02:00:00Z' },
    { event: 'READY', pid: 37, at: '2026-12-27T02:00:01Z' },
    { event: 'RESTART_END', at: '2026-12-27T02:00:01Z' },
  );
  return [
    {
      day,
      warehouse,
      days,
      openings: 1,
      enabled: 0,
      stock: 1450,
      ledger: 1450,
      missing: 0,
      negative: 0,
      localTime: '2026-12-29T00:06:00',
    },
    events,
    false,
  ];
}
test('opening excluded, the three subsequent seals never certify a physical count or H2', () => {
  const result = assess(...scenario());
  assert.equal(result.complete, 3);
  assert.equal(result.H2, false);
  assert.equal(result.physical, 'UNVERIFIED');
  const [x, e] = scenario();
  x.days.length = 1;
  x.localTime = '2026-12-26T00:07:00';
  x.stock = x.ledger = 1000;
  assert.equal(assess(x, [e[0], e[2]], true).complete, 0);
});
test('incomplete, simulated, late, duplicated or divergent evidence fails closed', () => {
  for (const mutate of [
    (x) => x.days.splice(1, 1),
    (x) => (x.days[1].mode = 'CATCHUP'),
    (x) => (x.days[0].mode = 'SIMULATION'),
    (x) => (x.days[2].timely = false),
    (x) => x.days[2].seals++,
    (x) => (x.days[3].bridge = 0),
    (x) => (x.days[3].timer_window = false),
    (x) => (x.days[1].balanced = false),
    (x) => (x.days[1].digest = 'c'.repeat(64)),
    (x) => (x.days[2].warehouse = 'two'),
    (x) => (x.days[2].agrees = false),
    (x) => x.enabled++,
    (x) => x.negative++,
    (x) => x.missing++,
    (x) => x.stock--,
    (_, e) => e.splice(2, 1),
    (_, e) => (e[5].pid = 17),
    (_, e) => (e[4].at = '2026-12-25T02:00:00Z'),
    (_, e) => e.splice(2, 0, ...e.splice(4, 3)),
    (_, e) => e.push({ event: 'HOLD' }),
    (_, e) => e.pop(),
  ]) {
    const params = scenario();
    mutate(...params);
    assert.throws(() => assess(...params));
  }
});
test('Vientiane timer, sealing and inventory cutoffs apply on their exact minute', () => {
  const [x, events] = scenario();
  const active = events.slice(0, 2);
  const at = time => assess({ ...x, localTime: '2026-12-26T' + time }, active, true);
  const first = x.days[0];
  x.days = [];
  x.stock = x.ledger = 1000;
  assert.equal(at('00:02:59').complete, 0);
  assert.throws(() => at('00:03:00'), /MISSING_DAY/);
  x.days.push({ ...first, seals: 0 });
  assert.equal(at('00:05:59').complete, 0);
  assert.throws(() => at('00:06:00'), /SEAL/);
  x.days[0] = first;
  active.push(events[2]);
  assert.equal(at('09:09:59').complete, 0);
  assert.throws(() => at('09:10:00'), /MISSED_QUANTITY/);
  x.stock = x.ledger = 1100;
  assert.equal(at('09:10:00').complete, 0);
  for (const row of [{ ...first, timely: false }, { ...first, mode: 'CATCHUP' }]) {
    x.days[0] = row;
    assert.throws(() => at('09:10:01'), /TIMER/);
  }
});
