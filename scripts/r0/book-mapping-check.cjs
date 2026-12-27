const assert = require('node:assert/strict');
const { randomUUID: id } = require('node:crypto');
const { invite, locked } = require('../../apps/api/dist/r0/core');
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
  const customer = await seed('customer', { registration: 'legal-entity-1' }),
    other = await seed('customer', { registration: 'legal-entity-1' });
  await owner.query(
    `INSERT INTO r0_versions(id,version,snapshot,request_id)
      SELECT id,version,to_jsonb(r),gen_random_uuid() FROM r0_records r WHERE id=ANY($1::uuid[])`,
    [[customer, other]],
  );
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
  // Seed close documents only in this disposable ERP. Use the same lock as
  // the approval command to exercise a close committed during the decision.
  const month = id();
  const seal = (tx, key, company, period) => tx.query(
    `INSERT INTO r1_documents(id,company,anchor,kind,stage,version,author,data)
     VALUES($1,$2,$2,'t.month','SEALED',1,$3,$4)`,
    [key, company, maker.uid, { trade: { period } }],
  );
  const reopen = (key) => locked(appDb, tx => tx.query(
    "UPDATE r1_documents SET stage='REOPENED',version=version+1 WHERE id=$1 AND stage='SEALED'",
    [key],
  ));
  const otherCompany = id();
  await seed('company', { currency: 'CNY', digits: '2', timezone: 'Asia/Vientiane', cutoff: '21:00' },
    'ROOT', otherCompany, 'B');
  await locked(appDb, tx => seal(tx, id(), otherCompany, '2026-01'));
  const waiting = await maker.propose({ ...plan, proof: await file() });
  let decision;
  await locked(appDb, async tx => {
    await seal(tx, month, org, '2026-01');
    decision = checker.decide(waiting, 'APPROVED').then(
      () => 'unexpected approval',
      e => e.message,
    );
    const until = Date.now() + 5000;
    while (true) {
      const [row] = await tx.query(
        `SELECT EXISTS(SELECT FROM pg_locks WHERE locktype='advisory' AND NOT granted
          AND classid=0 AND objid=1798117200 AND objsubid=1 AND database=(SELECT oid FROM pg_database WHERE datname=current_database())) AS waiting`,
      );
      if (row.waiting) break;
      assert.ok(Date.now() < until, 'mapping did not wait behind ERP month close');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  });
  assert.match(await decision, /期间已封存/);
  assert.deepEqual(await reader.projection(), []);
  await assert.rejects(maker.propose(plan), /期间已封存/);
  await maker.decide(waiting, 'WITHDRAWN');
  await reopen(month);
  const priorMonth = id();
  await locked(appDb, tx => seal(tx, priorMonth, org, '2025-12'));
  await assert.rejects(maker.propose({ ...plan, since: '2025-12-31' }), /期间已封存/);
  const original = await maker.propose(plan);
  await reopen(priorMonth);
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
  const firstView = await reader.reconcile(column, ledger);
  assert.equal(firstView.historical, false);
  assert.equal(firstView.digest, latest.snapshot.digest);
  assert.equal(firstView.rows[0].diffBC, '0');
  assert.equal(firstView.rows[0].customer, mapped.customer);
  assert.equal(firstView.rows.length, 1);
  assert.equal(firstView.snapshot, undefined);
  // The two ERP customers share their display name. Only the mapped ID may
  // inherit the source balance; the other remains a separate unmatched row.
  const unmapped = mapped.customer === customer ? other : customer;
  const sameName = await reader.reconcile({
    ...column, balances: [...column.balances,{customer:unmapped,minor:'123'}],
  },ledger);
  assert.equal(sameName.rows.length,2);
  assert.deepEqual(sameName.rows.find(r => r.customer === mapped.customer),firstView.rows[0]);
  const separate = sameName.rows.find(r => r.customer === unmapped);
  assert.deepEqual([separate.A,separate.B,separate.C,separate.diffAB,separate.diffBC],
    ['123',null,null,null,null]);
  await assert.rejects(maker.reconcile(column, ledger), /账套/);
  await assert.rejects(reader.reconcile(column, ledger, {cursor:'1',basis:firstView.basis}), /完整的来源/);
  await assert.rejects(reader.reconcile({...column,balances:[{customer:id(),minor:'7'}]},ledger), /客户范围/);
  const prior = compareBooks(access, column, ledger, latest, rows).rows[0];
  assert.deepEqual([prior.diffAB, prior.diffBC], ['200', '0']);
  assert.ok((await a.finish(await a.acquire(30), sample('8', '120'))).published);
  const corrected = compareBooks(access, column, ledger, await a.latest(), await reader.projection()).rows[0];
  assert.deepEqual([corrected.diffAB, corrected.diffBC], ['200', '-200']);
  const readNow = await reader.reconcile(column, ledger);
  assert.deepEqual([readNow.rows[0].diffAB, readNow.rows[0].diffBC], ['200','-200']);
  assert.deepEqual(await reader.reconcile(column, ledger, firstView), {...firstView,historical:true});
  await assert.rejects(reader.reconcile({...column,revision:'2'},ledger,firstView), /历史核对依据/);
  await assert.rejects(reader.reconcile({...column,balances:[{customer:mapped.customer,minor:'12001'}]},
    ledger,firstView), /历史核对依据/);
  await assert.rejects(reader.reconcile(column,undefined,firstView), /历史核对依据/);
  const pendingRun = await a.acquire(30);
  const waitingView = await reader.reconcile(column, ledger);
  assert.equal(waitingView.stale, true);
  assert.equal(waitingView.rows[0].diffBC, null);
  await a.finish(pendingRun);
  assert.equal((await reader.reconcile(column, ledger)).stale, true);
  assert.ok((await a.finish(await a.acquire(30), sample('8','120'))).published);
  assert.deepEqual(await reader.reconcile(column, ledger, waitingView), {...waitingView,historical:true});
  assert.equal((await reader.reconcile(column, ledger)).stale, false);
  const future = { ...scope, period: '2097-01', cutoff: '2097-01-31' };
  const worker = require('../../apps/api/dist/r0/book-capture').captureWorker(first, future);
  const futureBatch = sample('1');
  Object.assign(futureBatch.pages[0], future);
  assert.ok((await worker.finish(await worker.acquire(30), futureBatch)).published);
  const next = bookMapping(owner, future, reader.uid);
  // Only the isolated test connection substitutes an instant in the guarded INSERT.
  // Postgres still performs the actual company-timezone, month-end and date comparison.
  const at = (instant) => ({
    transaction: (mode, work) =>
      owner.transaction(mode, (tx) =>
        work({
          query(sql, params) {
            if (/INSERT INTO r34\.(proposal|decision|stop_request|stopped)\(/.test(sql)) {
              assert.ok(sql.includes('clock_timestamp()'));
              return tx.query(sql.replace('clock_timestamp()', '$' + (params.length + 1) + '::timestamptz'), [
                ...params,
                instant,
              ]);
            }
            return tx.query(sql, params);
          },
        }),
      ),
  });
  const simulated = at('2097-01-31T12:00:00Z');
  const replacement = bookMapping(simulated, future, maker.uid);
  const after = bookMapping(simulated, future, checker.uid);
  const newCustomer = mapped.customer === customer ? other : customer;
  const newPlan = {
    ...plan,
    since: '2097-01-01',
    customer: newCustomer,
    proof: await file(newCustomer),
    digest: (await worker.latest()).snapshot.digest,
    revision: '1',
  };
  await assert.rejects(bookMapping(owner, future, maker.uid).propose(newPlan), /截止日/);
  const attempt = await replacement.propose(newPlan);
  await assert.rejects(after.decide(attempt, 'APPROVED'), /重叠/);
  await assert.rejects(maker.requestStop(mapped.revision, '2026-01-01', await file(mapped.customer)), /未来/);
  // The lookup still sees a future stop date, the INSERT sees local midnight.
  const crossed = at('2096-12-31T17:00:00Z');
  const stopFile = await file(mapped.customer);
  await assert.rejects(
    bookMapping(crossed, scope, maker.uid).requestStop(mapped.revision, '2097-01-01', stopFile),
    /未来停用/,
  );
  const request = await maker.requestStop(mapped.revision, '2097-01-01', stopFile);
  await assert.rejects(bookMapping(crossed, scope, checker.uid).approveStop(request), /未来停用/);
  await assert.rejects(alias.approveStop(request), /独立/);
  assert.equal((await next.projection())[0].customer, mapped.customer);
  const futureSeal = id();
  await locked(appDb, tx => seal(tx, futureSeal, org, '2097-01'));
  await assert.rejects(checker.approveStop(request), /期间已封存/);
  await assert.rejects(maker.requestStop(mapped.revision, '2097-01-01', await file(mapped.customer)), /期间已封存/);
  assert.deepEqual((await reader.edition(frozen.cursor)).rows, frozen.rows);
  await reopen(futureSeal);
  const historySeal = id();
  await locked(appDb, tx => seal(tx, historySeal, org, '2026-01'));
  await checker.approveStop(request);
  await assert.rejects(checker.approveStop(request), /停止/);
  assert.deepEqual(await next.projection(), []);
  await assert.rejects(bookMapping(owner, future, checker.uid).decide(attempt, 'APPROVED'), /截止日/);
  await after.decide(attempt, 'APPROVED');
  assert.equal((await next.projection())[0].customer, newCustomer);
  assert.equal((await reader.projection())[0].customer, mapped.customer);
  assert.equal((await reader.projection())[0].until, '2097-01-01');
  assert.equal(rows[0].until, '2099-02-01');
  assert.deepEqual((await reader.edition(frozen.cursor)).rows, frozen.rows);
  assert.equal((await next.edition(frozen.cursor)).rows[0].customer, mapped.customer);
  console.log(
    'R34_REMAP=PASS independent=1 midnight=blocked-twice future-only=1 overlap=denied historical=preserved',
  );
  await reopen(historySeal);
  console.log('R34_SEALED=PASS close-race=blocked prior=blocked other-company=isolated stop=guarded replay=intact reopen=allowed');
  const leap = { ...scope, period: '2024-02', cutoff: '2024-02-28' };
  const leapWorker = require('../../apps/api/dist/r0/book-capture').captureWorker(first, leap);
  const leapBatch = sample('1');
  Object.assign(leapBatch.pages[0], leap);
  assert.ok((await leapWorker.finish(await leapWorker.acquire(30), leapBatch)).published);
  const leapPlan = {
    ...plan,
    proof: await file(),
    since: '2024-02-01',
    until: '2024-03-01',
    revision: '1',
    digest: (await leapWorker.latest()).snapshot.digest,
  };
  const beforeMidnight = bookMapping(at('2024-02-28T16:59:59Z'), leap, maker.uid);
  const midnight = at('2024-02-28T17:00:00Z');
  const late = await beforeMidnight.propose(leapPlan);
  await assert.rejects(bookMapping(midnight, leap, checker.uid).decide(late, 'APPROVED'), /截止日/);
  await assert.rejects(bookMapping(owner, leap, maker.uid).propose(leapPlan), /截止日/);
  await bookMapping(owner, leap, maker.uid).decide(late, 'WITHDRAWN');
  const monthEnd = { ...leap, cutoff: '2024-02-29' };
  const endWorker = require('../../apps/api/dist/r0/book-capture').captureWorker(first, monthEnd);
  const endBatch = sample('2');
  Object.assign(endBatch.pages[0], monthEnd);
  assert.ok((await endWorker.finish(await endWorker.acquire(30), endBatch)).published);
  const end = await bookMapping(midnight, monthEnd, maker.uid).propose({
    ...leapPlan,
    proof: await file(),
    revision: '2',
    digest: (await endWorker.latest()).snapshot.digest,
  });
  await bookMapping(owner, monthEnd, checker.uid).decide(end, 'APPROVED');
  assert.equal((await bookMapping(owner, monthEnd, reader.uid).projection())[0].customer, customer);
  console.log(
    'R34_CUTOFF=PASS company-midnight=guarded leap=accepted incomplete=denied future=denied withdrawal=allowed',
  );
  // Reproduce approved-record upgrades, including a rollback to the same registration.
  const { recordVersion } = require('../../apps/api/dist/r0/workflow');
  const revision = (patch, beforeLock) =>
    appDb.transaction(async (tx) => {
      await tx.query('SELECT now()');
      if (beforeLock) await beforeLock();
      await tx.query('SELECT pg_advisory_xact_lock(1798117200)');
      const [saved] = await tx.query(
        `WITH bumped AS (UPDATE r0_records SET version=version+1,data=data || $2::jsonb,changed_at=clock_timestamp()
          WHERE id=$1 RETURNING id,kind,company,code,state,version,data) SELECT * FROM bumped`,
        [mapped.customer, patch],
      );
      await recordVersion(tx, saved, id());
      return saved.version;
    });
  const renameWithoutHistory = (name) => owner.query(
    "UPDATE r0_records SET data=jsonb_set(data,'{name}',to_jsonb($2::text)) WHERE id=$1", [mapped.customer, name],
  );
  await renameWithoutHistory('未登记的更名');
  assert.equal((await reader.projection())[0].status, 'PENDING');
  await renameWithoutHistory('customer');
  assert.equal((await reader.projection())[0].status, 'APPROVED');
  assert.equal(await revision({ contact: '另一联系人' }), 2);
  // Start the writer first but let an independent reader acquire the lock first.
  let contactOnly;
  assert.equal(await revision({ registration: 'legal-entity-2' }, async () => {
    contactOnly = await reader.edition();
    assert.equal(contactOnly.rows[0].status, 'APPROVED');
  }), 3);
  const changed = await reader.edition();
  assert.equal(changed.rows[0].status, 'PENDING');
  const heldView = await reader.reconcile(column, ledger);
  assert.equal(heldView.pending, 1);
  assert.deepEqual([heldView.rows[0].diffAB, heldView.rows[0].diffBC], [null, null]);
  assert.deepEqual(await reader.reconcile(column, ledger, firstView), {...firstView,historical:true});
  const blocked = compareBooks(access, column, ledger, latest, changed.rows);
  assert.equal(blocked.pending, 1);
  assert.deepEqual([blocked.rows[0].diffAB, blocked.rows[0].diffBC], [null, null]);
  assert.deepEqual((await reader.edition(frozen.cursor)).rows, frozen.rows);
  assert.deepEqual((await reader.edition(contactOnly.cursor)).rows, contactOnly.rows);
  assert.equal(await revision({ registration: 'legal-entity-1' }), 4);
  assert.equal((await reader.projection())[0].status, 'PENDING');
  assert.deepEqual((await reader.edition(changed.cursor)).rows, changed.rows);
  assert.deepEqual((await reader.edition(frozen.cursor)).rows, frozen.rows);
  console.log('R34_IDENTITY=PASS contact=preserved registration=pending differences=hidden revert=held history=preserved');
  await set(reader.grant, 'FROZEN');
  await assert.rejects(reader.projection(), /账套|权限/);
  await assert.rejects(reader.reconcile(column, ledger, firstView), /账套|权限/);
  console.log('R34_RECONCILE=PASS corrections=pinned reading=held failed=held restored=fresh revoked=denied');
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
