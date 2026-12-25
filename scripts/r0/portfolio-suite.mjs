import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(new URL('../../apps/api/package.json', import.meta.url));

export async function issueSimulation({ db, cat, Operations, next, period, a, b, warehouse, proof, ref }) {
  const { expansion } = require('./dist/r0/expansion.js');
  const run = async (u, params = {}) => {
    const [actor] = await db.query('SELECT id,person,office FROM r0_users WHERE id=$1', [u.id]);
    const x = await new Operations(
      db,
      cat,
      actor,
      { key: randomUUID(), op: 'extension', module: '37', warehouse, period, proof, ...params },
      randomUUID(),
    ).init();
    x.now = next;
    return expansion(x, !params.task);
  };
  const view = await run(a);
  const { flow, closing } = view.preview;
  assert.deepEqual(
    [flow.SALES, flow.COGS, flow.gross, closing.AR, closing.AP, closing.inventory, closing.CASH],
    ['12000', '147', '11853', '4000', '6000', '9853', '24000'],
  );
  assert.ok(view.seal);
  assert.ok(view.preview.inventoryDays.every((d) => d.digest && d.version));
  assert.equal(view.preview.inventoryDays.at(-1).byUnit['枚'], 938);
  assert.equal(
    view.preview.production.reduce((q, r) => q + r.normal, 0),
    1000,
  );
  await assert.rejects(run(a, { task: 'prepareReport', digest: 'stale' }), /预览已变化/);
  const editions = [];
  const reports = process.env.R0_PACKAGE === '37' ? ['37'] : ['35', '37'];
  for (const module of reports) {
    const { digest } = await run(a, { module, report: true });
    const app = await run(a, { task: 'prepareReport', module, digest });
    const sign = { module, task: 'issueReport', ...ref(app) };
    await assert.rejects(run(a, sign), /自然人/);
    const edition = await run(b, sign);
    await assert.rejects(run(b, sign));
    const input = { module, report: true, edition: edition.id, download: true };
    const record = await run(a, input);
    assert.equal(record.signature, digest);
    assert.ok(record.issuedAt && record.report.sourceSeal.code === view.seal);
    if (module === '37') assert.deepEqual(record.report.inventoryDays, view.preview.inventoryDays);
    editions.push([input, record]);
  }
  console.log(
    'R37_SIGN=PASS sales=120 cost=1.47 gross=118.53 AR=40 AP=60 inventory=98.53 modules=' + reports.join(','),
  );
  return async (replaced) => {
    for (const [input, original] of editions) {
      const current = await run(a, input);
      assert.deepEqual(current, { ...original, replaced });
      if (input.module === '37') assert.equal(current.report.closing.AR, '4000');
      const can = cat.can.bind(cat);
      try {
        cat.can = (actor, k, item) =>
          item.id === warehouse && actor.id === a.id && k === 'read' ? false : can(actor, k, item);
        await assert.rejects(run(a, input));
      } finally {
        cat.can = can;
      }
    }
    if (replaced) console.log('R37_REPLACED=PASS immutable+revoked-download');
  };
}
export async function portfolio({
  a,
  b,
  c,
  user,
  op,
  call,
  company,
  warehouse,
  project,
  account,
  add,
  grant,
  day,
  ref,
  proof,
  fa,
  fb,
  fc,
  expect,
  secondary,
  plus,
}) {
  const run = (u, task, data = {}, status = 200, origin) =>
    op(u, 'extension', { module: '35', warehouse, task, proof, ...data }, status, origin);
  const view = (u = a, asOf = day) => call(u, 'extensionBoard', { warehouse, module: '35', asOf });
  const bi = (u = a, status = 200) => call(u, 'extensionBoard', { warehouse, module: '37' }, status);
  const { preview: before } = await bi();
  assert.deepEqual(
    [
      before.flow.SALES,
      before.flow.COGS,
      before.flow.gross,
      before.flow.EXPENSE,
      before.flow.operating,
      before.closing.inventory,
      before.closing.CASH,
    ],
    ['15200', '186', '15014', '4800', '10214', '9814', '57400'],
  );
  const projectB = await add('project', '第二权益项目', { leader: '合成' });
  const shareClass = await add('shareClass', '普通权益', { classNo: 'A' });
  const person = (key) =>
    add('shareholder', '同名股东', {
      identityRef: '验证' + key,
      category: '自然人',
      bank: '收款' + key,
      currency: 'CNY',
    });
  const holder = await person('S1'),
    recipient = await person('S2'),
    third = await person('S3');
  const base = { holder, project, shareClass, file: fa };
  const tomorrow = plus(day, 1);
  const apply = (task, fields, status = 200) =>
    run(a, task, { ...base, resolution: randomUUID(), ...fields }, status);
  const approve = async (doc) => run(b, 'capApprove', ref(await doc));
  const plan = (who, points, pledge, p = project, effective = day) =>
    apply('capPlan', { holder: who, points, pledge, project: p, effective, due: plus(day, 60) });
  const first = await plan(holder, '60', '80');
  await run(a, 'capApprove', ref(first), 403);
  await approve(first);
  await approve(plan(recipient, '40', '40'));
  await approve(
    apply('capTransfer', { points: '10', recipient, pledge: '0', paid: '0', effective: tomorrow }),
  );
  const row = (v, p = project, h = holder) => v.positions.find((q) => q.holder === h && q.project === p);
  assert.equal(row(await view()).points, '60000000');
  assert.equal(row(await view(a, tomorrow)).points, '50000000');
  await apply('capTransfer', { points: '51', recipient, pledge: '0', paid: '0', effective: day }, 409);
  await approve(plan(holder, '90', '40', projectB));
  const requests = await Promise.all([recipient, third].map((h) => plan(h, '8', '8', projectB, tomorrow)));
  const responses = await Promise.all(
    requests.map((r, i) => run(b, 'capApprove', ref(r), [200, 409], i ? secondary : undefined)),
  );
  assert.equal(responses.filter((r) => r.stage === 'POSTED').length, 1);
  await run(b, 'capReject', ref(requests[responses.findIndex((o) => !o.stage)]));
  assert.equal(row(await view(a, tomorrow), projectB).unassigned, '2000000');
  console.log('R35_E01_E02=PASS 60/40->50/50 concurrent=98/2');
  const split = (one, two) => [
    { project, shareClass, amount: one },
    { project: projectB, shareClass, amount: two },
  ];
  const payment = { holder, account, file: fa, external: 'DEP100', amount: '100', lines: split('70', '30') };
  await run(a, 'capDeposit', { ...payment, external: 'COLLECT80' }, 409);
  await run(a, 'capDeposit', { ...payment, lines: split('70', '31') }, 409);
  const pending = await run(a, 'capDeposit', payment);
  await run(a, 'capDeposit', payment, 409, secondary);
  const deposit = await approve(pending);
  const assigned = await view();
  assert.deepEqual([row(assigned).remaining, row(assigned, projectB).remaining], ['1000', '1000']);
  await expect({ CASH: 67400, CAPITAL: 10000, SALES: 15200 });
  await run(a, 'capAllocate', { ...ref(deposit), file: fa, lines: split('82', '18') }, 409);
  await apply('capReturn', { amount: '10', account }, 409);
  await apply('capMandate', { ...ref(deposit), amount: '71', account }, 409);
  const quota = await approve(apply('capMandate', { ...ref(deposit), account, amount: '65' }));
  const retreat = async (amount) => approve(apply('capReturn', { ...ref(quota), amount }));
  const refund = await retreat('10');
  await run(b, 'capPayout', { ...ref(refund), external: 'CAP10', file: fb }, 403);
  await run(c, 'capPayout', { ...ref(refund), external: 'CAP10', file: fc });
  await approve(apply('capFreeze', { amount: '5' }));
  const waiting = await retreat('15');
  assert.equal(row(await view()).refundable, '4000');
  await apply('capReturn', { ...ref(quota), amount: '41' }, 409);
  const unknown = await run(c, 'capUnknown', { ...ref(waiting), external: 'CAP15', file: fc });
  await run(c, 'capPayout', { ...ref(unknown), verified: true, file: fc, external: 'WRONG15' }, 409);
  await run(b, 'capFailed', { ...ref(unknown), external: 'WRONG15', file: fb }, 409);
  await run(a, 'capDeposit', { ...payment, external: 'CAP15' }, 409);
  await run(c, 'capPayout', { ...ref(unknown), file: fc, external: 'RETRY' }, 409);
  assert.equal(row(await view()).refundable, '4000');
  await run(b, 'capFailed', { ...ref(unknown), external: 'CAP15', file: fb });
  assert.equal(row(await view()).refundable, '5500');
  const race = await Promise.all(
    [undefined, secondary].map((host) =>
      run(a, 'capReturn', { ...ref(quota), amount: '30', file: fa }, [200, 409], host),
    ),
  );
  assert.equal(race.filter((o) => o.stage === 'PENDING').length, 1);
  await run(b, 'capReject', ref(race.find((o) => o.stage === 'PENDING')));
  console.log('R35_MANDATE=PASS batch-limit=65 rejected-attempt-change=1 concurrent=1');
  await expect({ CASH: 66400, CAPITAL: 9000, SALES: 15200, operating: 10214 });
  const { preview: after } = await bi();
  assert.deepEqual(
    [after.closing.CASH, after.closing.CAPITAL, after.flow.gross, after.flow.operating],
    ['66400', '9000', '15014', '10214'],
  );
  const equity = await call(a, 'extensionBoard', { warehouse, module: '35', report: true });
  assert.equal(equity.preview.principal, '9000');
  assert.equal(equity.preview.movements.filter((m) => m.kind === 't.capPayout').length, 1);
  const owner = await user('owner3501', 'linkedOwner35');
  for (const [kind, scope] of [
    ['warehouse', warehouse],
    ['shareholder', holder],
    ['project', project],
    ['shareClass', '*'],
  ])
    await grant(owner, 'read,capitalView', company, '允许', scope, kind);
  const individual = await view(owner, tomorrow);
  assert.equal(individual.positions.length, 1);
  assert.equal(individual.positions[0].points, '50000000');
  for (const restricted of [recipient, projectB, account, 'CAP10', 'DEP100'])
    assert.ok(!JSON.stringify(individual).includes(restricted));
  await call(owner, 'extensionBoard', { module: '35', warehouse, report: true }, 403);
  await run(owner, 'capRelease', { ...base, amount: '1', resolution: 'outside' }, 403);
  console.log('R35_PERSONAL=PASS one-holder-one-project no-counterparty no-cash');
  const viewer = await user('viewer35', 'read35');
  await grant(viewer, 'read,capitalView,bi,cost,treasury', company);
  await grant(viewer, 'read', company, '拒绝', projectB);
  const local = await view(viewer);
  assert.ok(!local.full && !JSON.stringify(local).includes(projectB));
  assert.equal(row(local).refundable, '5500');
  assert.equal(row(local).unassigned, null);
  await bi(viewer, 403);
  await call(viewer, 'extensionBoard', { module: '35', warehouse, report: true }, 403, secondary);
  console.log('R35_E03_E05=PASS split=70+30 refund=10 hold=15 failed-release=55 scoped');
  console.log('R37_N27=PASS sales=152 cost=1.86 gross=150.14 operating=102.14 cash=574+90');
}
