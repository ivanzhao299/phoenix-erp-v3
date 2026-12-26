import { canApprove, Catalog, makeEntry, actions } from './catalog';
import { Actor, Fields, Item } from './records';
import { dates, policyAt } from './calendar';
import { randomUUID } from 'node:crypto';

const parse = (input: unknown) => makeEntry(input, randomUUID);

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
      parse({ kind: 'dict', data: { name: '已审批', group: 'INV_STOCK_STATUS', value: 'APPROVED' } }),
    ),
  ).toThrow('系统字典');
  expect(() =>
    c.validate(
      parse({
        kind: 'security',
        data: { name: 'lower', idle: '40', hours: '8', failures: '5', lock: '15' },
      }),
    ),
  ).toThrow('安全底线');
  expect(() => parse({ kind: 'account', data: { name: 'X', office: 'CONFIG' } })).toThrow('未知字段');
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

test('existing identity cannot change company, type, or inherit arbitrary references', () => {
  const permit = item('grant', 'all', { ...grants[0].data, scope: '*' }, 'A');
  const c = new Catalog([...records, permit]);
  expect(c.can(actor, 'edit', { ...remote, company: 'A' })).toBe(false);
  expect(c.can(actor, 'edit', { ...site, kind: 'warehouse' })).toBe(false);
  expect(c.contains(item('price', 'sale', { sku: depot.id }, 'A'), depot.id)).toBe(false);
  expect(c.contains(item('zone', 'foreign', { warehouse: remote.id }, 'A'), remote.id)).toBe(false);
  expect(c.active(item('zone', 'foreign', { warehouse: remote.id }, 'A'))).toBe(false);
  expect(() => new Catalog([...records, depot])).toThrow('重复');
});

test('the two approval identities, version and rights must still be valid on execution', () => {
  const author: Actor = { ...actor, office: 'CONFIG' };
  const control: Actor = { ...actor, id: 'review', person: 'other', office: 'CONTROL' };
  const entry = { ...item('unit', 'u'), version: 0 };
  const c = new Catalog([]);
  expect(canApprove(c, author, control, [entry])).toBe(true);
  expect(canApprove(c, author, { ...control, person: author.person }, [entry])).toBe(false);
  expect(canApprove(c, author, { ...control, id: author.id }, [entry])).toBe(false);
  expect(canApprove(c, author, control, [])).toBe(false);
  expect(canApprove(c, actor, control, [entry])).toBe(false);
  expect(canApprove(new Catalog([{ ...entry, version: 1 }]), author, control, [entry])).toBe(false);
  expect(canApprove(c, author, control, [{ ...entry, kind: 'grant', data: { member: author.id } }])).toBe(
    false,
  );
});

test('revocation, expiry and a scope change invalidate previously available approvals', () => {
  const reviewer = { ...actor, id: 'reviewer', person: 'other' };
  const roleSet = item('set', 'write', { actions: 'read,edit,submit,review' });
  const end = '2026-12-26T12:00:00Z';
  const review = item('grant', 'review', { ...grants[0].data, end, member: reviewer.id }, 'A');
  const rows = [...records.filter((r) => r.id !== set.id), roleSet, review];
  const at = Date.parse(end);
  expect(canApprove(new Catalog(rows, [], at - 1), actor, reviewer, [depot])).toBe(true);
  expect(canApprove(new Catalog(rows, [], at), actor, reviewer, [depot])).toBe(false);
  expect(canApprove(new Catalog(rows.slice(0, -1), [], at - 1), actor, reviewer, [depot])).toBe(false);
  expect(canApprove(new Catalog(rows, [], at - 1), actor, reviewer, [other])).toBe(false);
});

test('disabled and archived records cannot smuggle a data change', () => {
  const original = item('supplier', 'vendor', { bank: 'original' }, 'A');
  for (const state of ['DISABLED', 'ARCHIVED']) {
    const c = new Catalog([A, { ...original, state: state === 'ARCHIVED' ? 'DISABLED' : 'ACTIVE' }]);
    expect(c.validate({ ...original, state })).toEqual({ key: null });
    expect(() => c.validate({ ...original, state, data: { ...original.data, bank: 'changed' } })).toThrow(
      '不得改写',
    );
    expect(() => c.validate({ ...original, state, data: { name: original.id } })).toThrow('不得改写');
  }
});

test('weight ranges overlap only for the same scheme and effective period', () => {
  const product = item('product', 'P', {}, 'A');
  const prior = item(
    'grade',
    'prev',
    { product: 'P', scheme: 'S', min: '40', max: '55', end: '2027-01-01T00:00:00Z' },
    'A',
  );
  const grade = {
    ...item(
      'grade',
      'G',
      { product: 'P', scheme: 'S', min: '45', max: '60', start: '2027-01-01T00:00:00Z' },
      'A',
    ),
    version: 0,
  };
  const at = Date.parse('2026-12-01T00:00:00Z');
  const c = new Catalog([A, product, prior], [], at);
  expect(() => c.validate(grade)).not.toThrow();
  const overlap = { ...grade, data: { ...grade.data, start: '2026-12-31T23:59:59Z' } };
  expect(() => c.validate(overlap)).toThrow('重叠');
  expect(() => c.validate({ ...overlap, data: { ...overlap.data, min: '55' } })).not.toThrow();
  expect(() =>
    new Catalog([A, product, { ...prior, state: 'DISABLED' }], [], at).validate(overlap),
  ).not.toThrow();
});

test('station policy starts at the old cutoff in station time, with one active policy per scope', () => {
  const company = item('company', 'A', { timezone: 'Asia/Vientiane', cutoff: '21:00', currency: 'LAK' });
  const station = item('station', 'S', { timezone: 'Asia/Shanghai' }, 'A');
  const data = {
    station: 'S',
    timezone: 'Asia/Shanghai',
    cutoff: '22:00',
    currency: 'LAK',
    digits: '0',
    language: '中文',
    start: '2027-01-01T13:00:00Z',
  };
  const row = { ...item('policy', 'new', data, 'A'), version: 0 };
  const currency = item('dict', 'LAK', { group: 'SYS_CURRENCY', value: 'LAK' });
  const c = new Catalog([company, station, currency]);
  expect(c.validate(row).key).toBe('s');
  for (const start of ['2027-01-01T12:59:59Z', '2027-01-01T13:00:00.001Z', '2027-01-01T14:00:00Z']) {
    expect(() => c.validate({ ...row, data: { ...row.data, start } })).toThrow('切点');
  }
  expect(() =>
    new Catalog([company, station, currency, item('policy', 'other', data, 'A')]).validate(row),
  ).toThrow('同一层级');
});

test('masked exports, invalid input shapes and out-of-batch modules fail closed', () => {
  const vendor = item('supplier', 'vendor', { bank: '12345678', phone: '12' }, 'A');
  const masked = new Catalog(records).mask(actor, vendor, true);
  expect(masked.data).toMatchObject({ bank: '••••5678', phone: '••••' });
  expect(vendor.data.bank).toBe('12345678');
  for (const input of [
    { kind: 'dict', data: [] },
    { kind: 'sensor', data: {} },
    { kind: '__proto__', data: {} },
  ])
    expect(() => parse(input)).toThrow();
});

test('scope follows typed owners only and never follows a freely chosen reference', () => {
  const zone = item('zone', 'zone', { warehouse: depot.id }, 'A');
  const location = item('location', 'loc', { zone: zone.id }, 'A');
  const c = new Catalog([...records, zone, location]);
  expect(c.contains(location, site.id)).toBe(true);
  expect(c.contains({ ...location, data: { zone: depot.id } }, depot.id)).toBe(false);
  expect(c.contains(item('price', 'q', { station: site.id }, 'A'), site.id)).toBe(false);
  expect(c.contains(item('policy', 'p', { station: site.id }, 'A'), site.id)).toBe(false);
});

test('approval cannot edit an assignment through the role or its permission set', () => {
  const author: Actor = { ...actor, office: 'CONFIG' };
  const control: Actor = { ...actor, id: 'review', person: 'other', office: 'CONTROL' };
  for (const holder of [author.id, control.id]) {
    const assignment = item('grant', 'assigned', { ...grants[0].data, member: holder }, 'A');
    const c = new Catalog([A, set, role, assignment]);
    expect(canApprove(c, author, control, [role])).toBe(false);
    expect(canApprove(c, author, control, [set])).toBe(false);
    expect(canApprove(new Catalog([A, set, role]), author, control, [set])).toBe(true);
  }
});
