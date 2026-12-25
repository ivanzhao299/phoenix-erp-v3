import { Catalog, makeEntry, actions } from './catalog';
import { Actor, Fields, Item } from './core';
import { dates } from './service';

const actor: Actor = {
  id: 'reader',
  sid: 's',
  person: 'p',
  login: 'reader',
  label: '经办',
  office: 'MEMBER',
};
function item(kind: string, id: string, data: Fields = {}, company = 'ROOT'): Item {
  return { id, kind, company, version: 1, state: 'ACTIVE', code: id, data: { name: id, ...data } };
}
const A = item('company', 'A'),
  B = item('company', 'B');
const set = item('set', 'write', { actions: 'read,edit' });
const role = item('role', 'role', { set: set.id });
const read = item('set', 'read', { actions: 'read' });
const viewer = item('role', 'viewer', { set: read.id });
const site = item('station', 'station', {}, 'A');
const depot = item('warehouse', 'A1', { station: site.id }, 'A');
const other = item('warehouse', 'A2', { station: site.id }, 'A');
const remote = item('warehouse', 'B1', {}, 'B');
const grants = [
  item(
    'grant',
    'writer',
    { member: actor.id, role: role.id, effect: '允许', scope: 'A1', target: 'warehouse' },
    'A',
  ),
  item(
    'grant',
    'reader',
    { member: actor.id, role: viewer.id, effect: '允许', scope: '*', target: 'warehouse' },
    'B',
  ),
];
const records = [A, B, set, role, read, viewer, site, depot, other, remote, ...grants];

test('view candidates preserve full per-row authorization, including denials and activation dates', () => {
  const denied = item('grant', 'block', { ...grants[0].data, effect: '拒绝' }, 'A');
  const expired = { ...grants[0], data: { ...grants[0].data, end: '2001-01-01' } };
  for (const rows of [
    records,
    [...records, denied],
    [...records.filter((r) => r.id !== grants[0].id), expired],
    records.filter((r) => r.kind !== 'grant'),
  ]) {
    const c = new Catalog(rows);
    for (const office of ['MEMBER', 'CONFIG', 'CONTROL'] as const) {
      const user = { ...actor, office };
      const options = c.viewActions(user);
      if (office === 'MEMBER') expect(options.length).toBeLessThan(actions.length);
      for (const row of rows)
        expect(options.filter((k) => c.can(user, k, row))).toEqual(
          actions.filter((k) => c.can(user, k, row)),
        );
    }
  }
});
test('one complete grant must provide scope and action', () => {
  const c = new Catalog(records);
  expect(c.can(actor, 'edit', depot)).toBe(true);
  expect(c.can(actor, 'read', other)).toBe(false);
  expect(c.can(actor, 'read', remote)).toBe(true);
  expect(c.can(actor, 'edit', remote)).toBe(false);
  expect(c.can({ ...actor, office: 'CONFIG' }, 'edit', depot)).toBe(false);
});
test('denial survives a frozen role and frozen ownership disables dependent grants', () => {
  const deny = item('grant', 'denial', { ...grants[0].data, role: viewer.id, effect: '拒绝' }, 'A');
  const c = new Catalog([...records.filter((r) => r.id !== viewer.id), { ...viewer, state: 'FROZEN' }, deny]);
  expect(c.can(actor, 'read', depot)).toBe(false);
  const frozen = new Catalog([...records.filter((r) => r.id !== site.id), { ...site, state: 'FROZEN' }]);
  expect(frozen.can(actor, 'edit', depot)).toBe(false);
});
test('template requires activation and read permission on the underlying type', () => {
  const t = item('template', 't', { type: 'material' });
  const activation = item('activation', 'active', { template: t.id }, 'A');
  const grant = item('grant', 'material', { ...grants[0].data, scope: '*', target: 'material' }, 'A');
  expect(new Catalog([...records, t, activation]).can(actor, 'read', t)).toBe(false);
  expect(new Catalog([...records, t, grant]).can(actor, 'read', t)).toBe(false);
  expect(new Catalog([...records, t, activation, grant]).can(actor, 'read', t)).toBe(true);
  const deny = item('grant', 'deny', { ...grant.data, effect: '拒绝' }, 'A');
  expect(new Catalog([...records, t, activation, grant, deny]).can(actor, 'read', t)).toBe(false);
});
test('effective dates include the start and exclude the end', () => {
  const r = item('project', 'x', { start: '2026-12-24T00:00:00Z', end: '2026-12-25T00:00:00Z' }, 'A');
  const c = new Catalog([A, r]);
  expect(c.active(r, Date.parse(r.data.start))).toBe(true);
  expect(c.active(r, Date.parse(r.data.end))).toBe(false);
});
test('approval cannot replace stock states, permit weak policies or accept unlisted fields', () => {
  const c = new Catalog([]);
  expect(() =>
    c.validate(
      makeEntry({ kind: 'dict', data: { name: '已审批', group: 'INV_STOCK_STATUS', value: 'APPROVED' } }),
    ),
  ).toThrow('系统字典');
  expect(() =>
    c.validate(
      makeEntry({
        kind: 'security',
        data: { name: 'lower', idle: '40', hours: '8', failures: '5', lock: '15' },
      }),
    ),
  ).toThrow('安全底线');
  expect(() => makeEntry({ kind: 'account', data: { name: 'X', office: 'CONFIG' } })).toThrow('未知字段');
});
test.each([
  ['20:59:59', '2026-12-31'],
  ['21:00:00', '2027-01-01'],
  ['23:59:59', '2027-01-01'],
])('year boundary %s in local time', (time, expected) => {
  expect(dates('Asia/Vientiane', '21:00', new Date('2026-12-31T' + time + '+07:00'))).toMatchObject({
    inventory: '2026-12-31',
    production: expected,
  });
});

import { policyAt } from './calendar';
test('a new station cutoff starts only at the previous boundary and cannot reopen yesterday', () => {
  const company = item('company', 'A', { timezone: 'Asia/Vientiane', cutoff: '21:00' });
  const station = item('station', 'S', { timezone: 'Asia/Vientiane' }, 'A');
  const prior = item(
    'policy',
    'p',
    { station: 'S', timezone: 'Asia/Vientiane', start: '2026-01-01T14:00:00Z', cutoff: '21:00' },
    'A',
  );
  const next = {
    ...prior,
    version: 2,
    data: { ...prior.data, cutoff: '22:00', start: '2026-12-31T14:00:00Z' },
  };
  const c = new Catalog([company, station, next], [prior]);
  const at = (s: string) => policyAt(c, company, station, new Date(s));
  expect(at('2026-12-31T13:59:59Z')).toMatchObject({ production: '2026-12-31', version: 1 });
  expect(at('2026-12-31T14:00:00Z')).toMatchObject({
    production: '2027-01-01',
    inventory: '2026-12-31',
    version: 2,
  });
  expect(at('2026-12-31T17:00:00Z')).toMatchObject({ production: '2027-01-01', inventory: '2027-01-01' });
  expect(at('2027-01-01T14:59:59Z')).toMatchObject({ production: '2027-01-01' });
  expect(at('2027-01-01T15:00:00Z')).toMatchObject({ production: '2027-01-02' });
});
