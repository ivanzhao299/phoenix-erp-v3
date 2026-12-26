import { randomUUID } from 'node:crypto';
import { admissionView, recordAdmission } from './admission';
import { Catalog } from './catalog';
import { Actor, Db, Fields, Item } from './core';
import { Doc, Operations, plus } from './operations-store';

// Pure in-memory inputs. No writes to a timer, field catalogue, or observation database.
function fixture() {
  const item = (kind: string, data: Fields = {}, company = 'ROOT'): Item => ({
    id: randomUUID(),
    code: kind,
    kind,
    company,
    data,
    state: 'ACTIVE',
    version: 1,
  });
  const org = item('company', { timezone: 'Asia/Vientiane', cutoff: '21:00' });
  const local = (kind: string, data: Fields = {}) => item(kind, data, org.id);
  const station = local('station', { timezone: 'Asia/Vientiane' });
  const farm = local('farm', { station: station.id });
  const house = local('house', { farm: farm.id });
  const w = local('warehouse', { station: station.id, purpose: '原料' });
  const zone = local('zone', { warehouse: w.id, purpose: '待检' });
  const loc = local('location', { zone: zone.id });
  const source = local('source', { house: house.id });
  const sku = local('sku', { use: '原料蛋', source: source.id });
  const rule = local('standard', { sku: sku.id });
  const criterion = local('criterion', { standard: rule.id, minimum: '0', maximum: '10' });
  const records = [
    org,
    station,
    farm,
    house,
    w,
    zone,
    loc,
    source,
    sku,
    rule,
    criterion,
    ...['原料', '待检'].map((value) => item('dict', { group: 'PURPOSE', value })),
  ];
  function actor(label: string, rights: string, person: string = randomUUID()): Actor {
    const a: Actor = { id: randomUUID(), person, label, login: label, sid: '', office: 'MEMBER' };
    const set = item('set', { actions: 'read,close,' + rights });
    const role = item('role', { set: set.id });
    records.push(
      set,
      role,
      local('grant', { member: a.id, role: role.id, effect: '允许', scope: '*', target: '*' }),
    );
    return a;
  }
  const maker = actor('制单', 'stock,receive,post,inspect,attachment,admissionBusiness');
  const business = actor('业务', 'admissionBusiness,dispatch,release');
  const finance = actor('财务', 'admissionFinance,sign');
  const alias = actor('同人账号', 'admissionFinance', business.person);
  const people = [maker, business, finance, alias];
  const c = new Catalog(records, [], Date.now(), new Set([house.id]));
  const day = '2026-02-01';
  const now = new Date('2026-02-05T10:00:00+07:00');
  const runs = [0, 1, 2, 3].map((n) => ({
    warehouse: w.id,
    mode: 'TIMER',
    day: plus(day, n),
    digest: String(n).repeat(64),
    at_time: new Date(plus(day, n + 1) + 'T00:00:30+07:00'),
  }));
  const db = {
    query: async (sql: string) => {
      expect(sql).toContain('FROM r1_runs WHERE warehouse=$1');
      return runs;
    },
  } as unknown as Db;
  const x = new Operations(db, c, maker, {}, randomUUID());
  x.now = now;
  x.users = people;
  const doc = (kind: string, stage: string, anchor = w.id): Doc => ({
    id: randomUUID(),
    code: kind,
    kind,
    anchor,
    stage,
    version: 1,
    author: maker.id,
    company: org.id,
    changed_at: now,
    data: { day, reviewer: business.id },
  });
  x.docs = [
    doc('opening', 'POSTED'),
    doc('flock', 'ACTIVE', house.id),
    ...runs.map((r) => ({
      ...doc('close', 'SEALED'),
      data: { day: r.day, digest: r.digest, reviewer: business.id },
    })),
  ];
  jest.spyOn(x, 'create').mockImplementation(async (kind, stage, anchor, data) => {
    const saved = { ...doc(kind, stage, anchor.id), data, author: x.a.id };
    x.docs.unshift(saved);
    return saved;
  });
  jest.spyOn(x, 'change').mockImplementation(async (d, stage, patch) => {
    d.stage = stage;
    d.version++;
    Object.assign(d.data, patch);
    return d;
  });
  const view = () => admissionView(x, w, runs, new Map(people.map((u) => [u.id, u.person])))!.board;
  const send = (a: Actor, op: string, body: Fields | Record<string, unknown>) => {
    x.a = a;
    x.b = { op, warehouse: w.id, reason: '单元核验', ...body };
    return recordAdmission(x);
  };
  const freeze = () =>
    send(maker, 'recordAdmission', { digest: view().digest, previous: view().entries[0]?.id ?? null });
  const ref = (d: Doc) => ({ id: d.id, version: d.version, digest: d.data.digest });
  return { x, maker, business, finance, alias, view, freeze, ref, send, rule, runs, criterion };
}

test('K02 requires distinct people in order, ties both signatures to one current assessment and rejects replays', async () => {
  const { x, maker, business, finance, alias, view, freeze, ref, send, rule } = fixture();
  expect(view().ready).toBe(true);
  expect(view().eligible).toBe(false);
  const d = await freeze();
  const first = ref(d);
  await expect(send(maker, 'signAdmissionBusiness', first)).rejects.toThrow(/自然人/);
  await expect(send(finance, 'signAdmissionBusiness', first)).rejects.toThrow(/授权/);
  await expect(send(finance, 'signAdmissionFinance', first)).rejects.toThrow(/版本/);
  await send(business, 'signAdmissionBusiness', first);
  expect(view().eligible).toBe(false);
  await expect(send(business, 'signAdmissionBusiness', first)).rejects.toThrow(/版本/);
  await expect(send(alias, 'signAdmissionFinance', ref(d))).rejects.toThrow(/自然人/);
  await send(finance, 'signAdmissionFinance', ref(d));
  expect(view().eligible).toBe(true);
  expect(x.change).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(view())).not.toContain(maker.person);
  rule.version++;
  expect(view().ready).toBe(true);
  expect(view().eligible).toBe(false);
  const next = await freeze();
  expect(view().entries.map((e) => [e.edition, e.current, e.signed])).toEqual([
    [2, true, false],
    [1, false, false],
  ]);
  expect(next.data.signer).toBeUndefined();
  await expect(send(business, 'signAdmissionBusiness', first)).rejects.toThrow(/变化/);
  expect(x.change).toHaveBeenCalledTimes(2);
});

test('K03 refuses amended evidence, missing roles, and sign-off after a configuration or timer change', async () => {
  const { x, business, finance, view, freeze, ref, send, rule, runs } = fixture();
  const d = await freeze();
  await send(business, 'signAdmissionBusiness', ref(d));
  const pending = ref(d);
  rule.version++;
  await expect(send(finance, 'signAdmissionFinance', pending)).rejects.toThrow(/变化/);
  const next = await freeze();
  next.data.basis += ' ';
  expect(view().entries[0].intact).toBe(false);
  await expect(send(business, 'signAdmissionBusiness', ref(next))).rejects.toThrow(/合格/);
  runs[1].mode = 'CATCHUP';
  const held = await freeze();
  expect(held.stage).toBe('HELD');
  expect(view().eligible).toBe(false);
  await expect(send(business, 'signAdmissionBusiness', ref(held))).rejects.toThrow(/版本/);
  x.users = x.users.filter((u) => u.id !== finance.id);
  expect(view().entries[0].current).toBe(false);
  expect(x.change).toHaveBeenCalledTimes(1);
});

test.each([
  ['finance', 'read', 'sku'],
  ['business', 'read', 'standard'],
  ['business', 'read', 'criterion'],
  ['maker', 'attachment', 'location'],
] as const)('K03 holds when %s lacks %s on %s', async (who, right, kind) => {
  const f = fixture();
  const { x, view, freeze } = f;
  expect(view().ready).toBe(true);
  const can = x.c.can.bind(x.c);
  jest
    .spyOn(x.c, 'can')
    .mockImplementation((actor, action, row) =>
      actor.id === f[who].id && action === right && row.kind === kind ? false : can(actor, action, row),
    );
  expect(view().ready).toBe(false);
  expect((await freeze()).stage).toBe('HELD');
});

test('K03 invalidates the assessment when a supplementary inspection criterion changes', async () => {
  const { view, freeze, criterion } = fixture();
  await freeze();
  expect(view().entries[0].current).toBe(true);
  criterion.version++;
  expect(view().ready).toBe(true);
  expect(view().entries[0].current).toBe(false);
});
