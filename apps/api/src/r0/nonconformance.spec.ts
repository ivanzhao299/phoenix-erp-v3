import { randomUUID as id } from 'node:crypto';
import { Catalog } from './catalog';
import { Actor, Db, Fields, Item } from './core';
import { reportActions, reportRead } from './nonconformance';
import { Doc, Operations, operationVisible } from './operations-store';

function fixture() {
  const records: Item[] = [];
  const add = (kind: string, company = 'ROOT', data: Fields = {}) => {
    const row = { id: id(), code: id(), data, kind, company, state: 'ACTIVE', version: 1 } as Item;
    records.push(row);
    return row.id;
  };
  function actor(...tenants: string[]) {
    const u: Actor = { id: id(), person: id(), label: '质检', login: id(), sid: '', office: 'MEMBER' };
    const set = add('set', 'ROOT', { actions: 'read,inspect,stock,export' });
    const role = add('role', 'ROOT', { set });
    for (const company of tenants)
      add('grant', company, { member: u.id, effect: '允许', role, scope: '*', target: '*' });
    return u;
  }
  function pair(to: string) {
    const company = add('company');
    const station = add('station', company);
    const anchor = add('warehouse', company, { station });
    const zone = add('zone', company, { warehouse: anchor });
    const location = add('location', company, { zone });
    const sku = add('sku', company);
    const author = actor(company);
    const doc: Doc = {
      id: id(),
      code: id(),
      kind: 'inspection',
      stage: 'APPLIED',
      company,
      anchor,
      version: 2,
      author: author.id,
      changed_at: new Date(),
      data: { sku, location, qty: 6, lot: id(), to, type: to === 'FROZEN' ? '冻结' : '隔离破损' },
    };
    const ncr: Doc = {
      ...doc,
      id: id(),
      code: id(),
      kind: 'ncr',
      stage: 'NCR_ASSIGNED',
      version: 1,
      data: {
        ...doc.data,
        ref: doc.id,
        referenceVersion: doc.version,
        reason: id(),
        assignee: actor(company).id,
        assignedBy: author.id,
      },
    };
    return { company, author, doc, ncr };
  }
  const a = pair('DAMAGED'),
    b = pair('FROZEN'),
    dual = actor(a.company, b.company);
  const c = new Catalog(records, [], Date.now(), new Set());
  const audit = jest.fn().mockResolvedValue([]);
  const session = (who: Actor, body = {}) => {
    const x = new Operations({ query: audit } as unknown as Db, c, who, body, id());
    x.docs = [a.doc, b.doc, a.ncr, b.ncr];
    x.users = [a.author, b.author, dual];
    return x;
  };
  return { a, b, dual, c, session, audit };
}

test('two populated companies have symmetric list, detail, assignment and aggregate isolation', async () => {
  const { a, b, dual, c, session, audit } = fixture();
  for (const [own, other] of [
    [a, b],
    [b, a],
  ]) {
    const x = session(own.author);
    const docs = x.docs.filter((d) => operationVisible(c, x.a, d, x.docs));
    expect(docs.map((d) => d.id)).toEqual([own.doc.id, own.ncr.id]);
    expect(reportActions(x, own.ncr).owners?.map((p) => p.id)).toEqual([dual.id]);
    await expect(reportRead(session(x.a, { action: 'ncrDetail', id: other.ncr.id }))).rejects.toThrow(/无权/);
    await expect(reportRead(session(x.a, { selection: [other.ncr.id] }))).rejects.toThrow(/无权/);
    await expect(reportRead(session(dual, { selection: [own.ncr.id] }))).resolves.toMatchObject({
      count: 1,
      open: 1,
      rows: [{ code: own.ncr.code, source: own.doc.code }],
    });
  }
  await expect(reportRead(session(dual, { selection: [a.ncr.id, b.ncr.id] }))).rejects.toThrow(/无权/);
  expect(audit).toHaveBeenCalledTimes(2);
});

test('a mismatched source, lot, version or reversed inspection invalidates report detail and export', async () => {
  const { a, b, dual, session, audit } = fixture();
  for (const patch of [
    { ref: b.doc.id },
    { lot: id() },
    { referenceVersion: 3 },
    { qty: 10 },
    { to: 'FROZEN' },
  ]) {
    const x = session(dual, { selection: [a.ncr.id] });
    x.docs[2] = { ...a.ncr, data: { ...a.ncr.data, ...patch } };
    await expect(reportRead(x)).rejects.toThrow(/无权/);
    expect(operationVisible(x.c, dual, x.docs[2], x.docs)).toBe(false);
  }
  a.doc.stage = 'REVERSED';
  await expect(reportRead(session(dual, { action: 'ncrDetail', id: a.ncr.id }))).rejects.toThrow(/无权/);
  expect(audit).not.toHaveBeenCalled();
});
