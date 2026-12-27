const assert = require('node:assert/strict');
const { randomUUID: id } = require('node:crypto');
const { invite } = require('../../apps/api/dist/r0/core');
const { bookMapping } = require('../../apps/api/dist/r0/book-mapping');
const {
  BookMapping1798149600000,
} = require('../../apps/api/dist/database/migrations/r0/1798149600000-BookMapping');
const { compareBooks, ledgerBasis } = require('../../apps/api/dist/r0/books-comparison');

exports.checkMappings = async ({ owner, first, appDb, scope, fresh, a, sample }) => {
  const migration = new BookMapping1798149600000();
  const apply = (method) => owner.transaction((tx) => migration[method](tx.queryRunner));
  await apply('up');
  await apply('down');
  await apply('up');
  for (const db of [first, appDb])
    for (const table of [
      'mapping_grant',
      'proposal',
      'decision',
      'stopped',
      'stop_request',
      'mapping_period',
    ])
      await assert.rejects(db.query('SELECT 1 FROM r34.' + table), { code: '42501' });
  const org = id();
  const seed = async (kind, data, company = org, key = id(), code = key) => {
    await appDb.query(
      "INSERT INTO r0_records(id,kind,company,state,code,version,data) VALUES($1,$2,$3,'ACTIVE',$4,1,$5)",
      [key, kind, company, code, { name: kind, ...data }],
    );
    return key;
  };
  await seed(
    'company',
    { currency: 'CNY', digits: '2', timezone: 'Asia/Vientiane', cutoff: '21:00' },
    'ROOT',
    org,
    'A',
  );
  const customer = await seed('customer', {}),
    other = await seed('customer', {});
  const member = async (login, duty) => {
    const { id: uid } = await invite(appDb.manager, login, login, login, 'MEMBER', '合成专库授权');
    await appDb.query("UPDATE r0_users SET status='ACTIVE',invite_hash=NULL WHERE id=$1", [uid]);
    const set = await seed('set', { actions: 'read,attachment,financeView' }, 'ROOT');
    const role = await seed('role', { set }, 'ROOT');
    const grant = await seed('grant', { member: uid, role, scope: '*', target: '*', effect: '允许' });
    await owner.query("INSERT INTO r34.mapping_grant VALUES($1,'A','book-1',$2)", [uid, duty]);
    return { uid, grant, ...bookMapping(owner, scope, uid) };
  };
  const maker = await member('map-maker', 'MAKE'),
    checker = await member('map-checker', 'CHECK');
  const alias = await member('map-alias', 'CHECK'),
    reader = await member('map-reader', 'READ');
  await appDb.query('UPDATE r0_users SET person=(SELECT person FROM r0_users WHERE id=$1) WHERE id=$2', [
    maker.uid,
    alias.uid,
  ]);
  const file = async (target = customer, uid = maker.uid) => {
    const proof = id();
    await appDb.query(
      "INSERT INTO r0_files(id,company,owner_id,mime,content) VALUES($1,$2,$3,'image/png',$4)",
      [proof, org, uid, Buffer.from('synthetic mapping evidence')],
    );
    await appDb.query('INSERT INTO r2_file_scope VALUES($1,$2)', [proof, target]);
    return proof;
  };
  const plan = {
    stable: 'source-id',
    customer,
    version: 1,
    since: '2026-01-01',
    until: '2099-02-01',
    proof: await file(),
    digest: fresh.snapshot.digest,
    revision: fresh.snapshot.version,
  };
  await assert.rejects(checker.propose(plan), /账套/);
  await assert.rejects(bookMapping(owner, { ...scope, company: 'B' }, reader.uid).projection(), /账套/);
  for (const patch of [
    { proof: await file(other) },
    { proof: await file(customer, checker.uid) },
    { stable: 'other' },
    { until: scope.cutoff },
    { since: '2025-02-29' },
    { version: 2 },
    { revision: '1' },
    { digest: 'x' },
  ])
    await assert.rejects(maker.propose({ ...plan, ...patch }), /凭据|客户|区间|日期|版本/);
  const original = await maker.propose(plan);
  const decide = (p, who = checker) => who.decide(p, 'APPROVED');
  assert.deepEqual(await reader.projection(), []);
  await assert.rejects(decide(original, maker), /账套/);
  await assert.rejects(decide(original, alias), /独立/);
  const set = (key, state) => appDb.query('UPDATE r0_records SET state=$1 WHERE id=$2', [state, key]);
  await set(maker.grant, 'FROZEN');
  await assert.rejects(decide(original), /账套|权限/);
  await set(maker.grant, 'ACTIVE');
  await set(customer, 'FROZEN');
  await assert.rejects(decide(original), /权限/);
  await set(customer, 'ACTIVE');
  const run = await a.acquire(30);
  await assert.rejects(decide(original), /重新完成/);
  assert.ok((await a.finish(run, sample('7', '118'))).published);
  await assert.rejects(decide(original), /批次/);
  await maker.decide(original, 'WITHDRAWN');
  await assert.rejects(decide(original), /已处理/);
  const latest = await a.latest();
  const submit = async (target) =>
    maker.propose({
      ...plan,
      customer: target,
      proof: await file(target),
      digest: latest.snapshot.digest,
      revision: latest.snapshot.version,
    });
  const p = await submit(customer),
    q = await submit(other);
  const pinned = async () =>
    owner.query('SELECT id,run FROM r34.proposal WHERE id IN ($1,$2) ORDER BY id', [p, q]);
  const initial = await pinned();
  assert.equal(initial.length, 2);
  // While a newer poll is unfinished or failed, do not approve a last-good snapshot.
  const rejectedRun = await a.acquire(30);
  await assert.rejects(decide(p), /重新完成/);
  assert.equal((await a.finish(rejectedRun, sample('7', '119'))).published, false);
  await assert.rejects(decide(p), /重新完成/);
  for (let i = 0; i < 2; i++) {
    const freshRun = await a.acquire(30);
    assert.ok(initial.every((row) => row.run !== freshRun));
    assert.deepEqual(await a.finish(freshRun, sample('7', '118')), { published: true, duplicate: true });
  }
  await set(maker.grant, 'FROZEN');
  await assert.rejects(decide(p), /账套|权限/);
  await set(maker.grant, 'ACTIVE');
  const race = await Promise.allSettled([decide(p), decide(q)]);
  assert.equal(race.filter((x) => x.status === 'fulfilled').length, 1);
  assert.match(race.find((x) => x.status === 'rejected').reason.message, /重叠/);
  assert.deepEqual(await pinned(), initial);
  console.log('R34_POLL=PASS replay=2 pinned=unchanged newer-version=denied stale=denied revoked=denied');
  const frozen = await reader.edition();
  const rows = frozen.rows;
  await assert.rejects(reader.edition('999999999999999999'), /回放/);
  assert.deepEqual((await reader.edition('1')).rows, []);
  assert.equal(rows.length, 1);
  const [mapped] = rows;
  assert.equal(mapped.revision, race.find((x) => x.status === 'fulfilled').value);
  await assert.rejects(decide(mapped.revision), /已处理/);
  const feb = bookMapping(owner, { ...scope, period: '2099-02', cutoff: '2099-02-01' }, reader.uid);
  assert.deepEqual(await feb.projection(), []);
  const column = { scope, revision: '1', balances: [{ customer: mapped.customer, minor: '12000' }] };
  const access = {
    company: 'A',
    book: scope.book,
    complete: true,
    asOf: Date.now() + 100,
    customers: new Set([mapped.customer]),
  };
  const ledger = {
    revision: '1',
    status: 'APPROVED',
    collector: 'collector',
    reviewer: 'finance',
    source: latest.snapshot,
    mappings: rows,
    approvedAt: mapped.approvedAt,
  };
  ledger.receipt = { id: 'mapping-ledger', basis: ledgerBasis(ledger) };
  const prior = compareBooks(access, column, ledger, latest, rows).rows[0];
  assert.deepEqual([prior.diffAB, prior.diffBC], ['200', '0']);
  assert.ok((await a.finish(await a.acquire(30), sample('8', '120'))).published);
  const corrected = compareBooks(access, column, ledger, await a.latest(), await reader.projection()).rows[0];
  assert.deepEqual([corrected.diffAB, corrected.diffBC], ['200', '-200']);
  const future = { ...scope, period: '2097-01', cutoff: '2097-01-31' };
  const worker = require('../../apps/api/dist/r0/book-capture').captureWorker(first, future);
  const futureBatch = sample('1');
  Object.assign(futureBatch.pages[0], future);
  assert.ok((await worker.finish(await worker.acquire(30), futureBatch)).published);
  const next = bookMapping(owner, future, reader.uid);
  const replacement = bookMapping(owner, future, maker.uid);
  const after = bookMapping(owner, future, checker.uid);
  const newCustomer = mapped.customer === customer ? other : customer;
  const attempt = await replacement.propose({
    ...plan,
    since: '2097-01-01',
    customer: newCustomer,
    proof: await file(newCustomer),
    digest: (await worker.latest()).snapshot.digest,
    revision: '1',
  });
  await assert.rejects(after.decide(attempt, 'APPROVED'), /重叠/);
  await assert.rejects(maker.requestStop(mapped.revision, '2026-01-01', await file(mapped.customer)), /未来/);
  const request = await maker.requestStop(mapped.revision, '2097-01-01', await file(mapped.customer));
  await assert.rejects(alias.approveStop(request), /独立/);
  assert.equal((await next.projection())[0].customer, mapped.customer);
  await checker.approveStop(request);
  await assert.rejects(checker.approveStop(request), /停止/);
  assert.deepEqual(await next.projection(), []);
  await after.decide(attempt, 'APPROVED');
  assert.equal((await next.projection())[0].customer, newCustomer);
  assert.equal((await reader.projection())[0].customer, mapped.customer);
  assert.equal((await reader.projection())[0].until, '2097-01-01');
  assert.equal(rows[0].until, '2099-02-01');
  assert.deepEqual((await reader.edition(frozen.cursor)).rows, frozen.rows);
  assert.equal((await next.edition(frozen.cursor)).rows[0].customer, mapped.customer);
  console.log('R34_REMAP=PASS independent=1 future-only=1 overlap=denied historical=preserved');
  await set(reader.grant, 'FROZEN');
  await assert.rejects(reader.projection(), /账套|权限/);
  await assert.rejects(reader.edition(frozen.cursor), /账套|权限/);
  for (const sql of [
    'UPDATE r34.proposal SET stable=stable',
    'DELETE FROM r34.decision',
    'TRUNCATE r34.decision,r34.stop_request,r34.stopped',
  ])
    await assert.rejects(owner.query(sql), /禁止改写/);
  await assert.rejects(apply('down'), /映射授权或历史/);
  console.log(
    'R34_MAPPING=PASS stale=denied alias=denied scope=denied revoked=denied conflict=one half-open=ok B-C=-200 down=guarded',
  );
};
