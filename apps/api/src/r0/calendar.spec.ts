import { dates, policyAt } from './calendar';

const company = {
  id: 'A', kind: 'company', company: 'ROOT', version: 1, state: 'ACTIVE',
  data: { timezone: 'Asia/Vientiane', cutoff: '21:00' },
};
const station = {
  id: 'S', kind: 'station', company: 'A', version: 3, state: 'ACTIVE',
  data: { timezone: 'Asia/Vientiane' },
};
const policy = {
  id: 'P', kind: 'policy', company: 'A', version: 1, state: 'ACTIVE',
  data: { station: 'S', timezone: 'Asia/Vientiane', cutoff: '21:00', start: '2026-01-01T14:00:00Z' },
};
const empty = { items: [], policyHistory: [] };
const boundary = new Date('2026-12-31T14:00:00Z');

test.each([
  ['20:59:59.999', '2026-12-31'],
  ['21:00:00.000', '2027-01-01'],
  ['23:59:59.999', '2027-01-01'],
])('Vientiane year boundary at %s keeps stock and period in December', (time, production) => {
  const instant = new Date('2026-12-31T' + time + '+07:00');
  expect(dates('Asia/Vientiane', '21:00', instant)).toMatchObject({
    inventory: '2026-12-31', production, period: '2026-12',
  });
});

test('leap day and a zero cutoff advance only the production label', () => {
  expect(dates('Asia/Vientiane', '00:00', new Date('2024-02-28T17:00:00Z'))).toMatchObject({
    inventory: '2024-02-29', production: '2024-03-01', period: '2024-02',
  });
});

test('the same instant can belong to different stock dates in two stations', () => {
  const instant = new Date('2026-12-31T16:30:00Z');
  const east = { ...station, data: { timezone: 'Asia/Shanghai' } };
  expect(policyAt(empty, company, east, instant)).toMatchObject({
    id: 'A', station: 'S', siteVersion: 3, timezone: 'Asia/Shanghai', cutoff: '21:00',
    inventory: '2027-01-01', period: '2026-12',
  });
  expect(policyAt(empty, company, station, instant).inventory).toBe('2026-12-31');
});

test('a company policy keeps station dates local and the posting period on the company clock', () => {
  const east = { ...station, data: { timezone: 'Asia/Shanghai' } };
  const companyPolicy = {
    ...policy, id: 'shared', data: { ...company.data, start: boundary.toISOString() },
  };
  const source = { items: [companyPolicy], policyHistory: [] };
  expect(policyAt(source, company, east, new Date('2026-12-31T16:30:00Z'))).toMatchObject({
    timezone: 'Asia/Shanghai', production: '2027-01-01', inventory: '2027-01-01',
    id: 'shared', period: '2026-12',
  });
  expect(policyAt(source, company, east, new Date('2026-12-31T17:00:00Z')).period).toBe('2027-01');
  const west = { ...station, data: { timezone: 'Asia/Kathmandu' } };
  expect(policyAt(source, company, west, boundary)).toMatchObject({
    timezone: 'Asia/Kathmandu', production: '2026-12-31', inventory: '2026-12-31',
  });
});

test('a station policy precedes a higher company version, excluding foreign and inactive rows', () => {
  const shared = { ...policy, id: 'shared', version: 8, data: company.data };
  const source = {
    items: [shared, policy, { ...policy, version: 9, company: 'B' }, { ...policy, version: 10, state: 'FROZEN' }],
    policyHistory: [{ ...policy, version: 11, kind: 'warehouse' }],
  };
  expect(policyAt(source, company, station, boundary)).toMatchObject({ id: 'P', version: 1 });
  expect(policyAt(source, company, undefined, boundary)).toMatchObject({ id: 'shared', version: 8 });
  expect(policyAt(source, company, { ...station, id: 'other' }, boundary).id).toBe('shared');
});

test('history applies until the switch and a later cutoff cannot reopen a closed production day', () => {
  const next = {
    ...policy, version: 2,
    data: { ...policy.data, cutoff: '22:00', start: boundary.toISOString() },
  };
  const source = { items: [company, station, next], policyHistory: [policy] };
  const at = (s: string) => policyAt(source, company, station, new Date(s));
  expect(at('2026-12-31T13:59:59Z')).toMatchObject({ production: '2026-12-31', version: 1 });
  expect(at('2026-12-31T14:00:00Z')).toMatchObject({
    production: '2027-01-01', inventory: '2026-12-31', period: '2026-12', version: 2,
  });
  expect(at('2026-12-31T17:00:00Z')).toMatchObject({ production: '2027-01-01', inventory: '2027-01-01' });
  expect(at('2027-01-01T14:59:59Z').production).toBe('2027-01-01');
  expect(at('2027-01-01T15:00:00Z').production).toBe('2027-01-02');
});

test('an expired policy is ineligible at the exact end instant', () => {
  const prior = { ...policy, data: { ...policy.data, end: boundary.toISOString() } };
  expect(policyAt({ items: [], policyHistory: [prior] }, company, station, boundary).id).toBe('A');
});

test('inactive or unrelated scope cannot supply a calendar', () => {
  for (const row of [{ ...station, company: 'B' }, { ...station, state: 'FROZEN' }, { ...station, kind: 'farm' }]) {
    expect(() => policyAt(empty, company, row, boundary)).toThrow(RangeError);
  }
  expect(() => policyAt(empty, { ...company, state: 'FROZEN' }, undefined, boundary)).toThrow(RangeError);
});

test.each(['9:00', '21:60', '24:00', ''])('invalid cutoff %s fails closed', (cutoff) => {
  expect(() => dates('Asia/Vientiane', cutoff, boundary)).toThrow(RangeError);
});

test('missing zone, unsupported zone and invalid dates do not use host defaults', () => {
  for (const zone of ['', 'Nowhere/Invalid']) {
    expect(() => dates(zone, '21:00', boundary)).toThrow(RangeError);
  }
  expect(() => dates('UTC', '21:00', new Date(NaN))).toThrow(RangeError);
});
