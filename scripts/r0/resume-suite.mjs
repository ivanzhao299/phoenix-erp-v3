import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// Only invoked for a disposable restored database, after all old grants and sessions have been fenced.
export async function resumeSuite({ changeEdition, stockSnapshot, config, control, call, account, enroll, secondary, primary, stale }) {
  assert.equal(process.env.R0_DATABASE, 'phoenix_r0_restore');
  const reason = '隔离恢复复开演练';
  const view = (u) => call(u, 'view');
  const company = (await view(config)).items.find(
    (r) => r.kind === 'company' && r.data.registration === 'R2',
  )?.id;
  assert.ok(company);
  const admin = async (kind, name, data, org) => {
    const { id } = await call(config, 'submit', {
      entries: [{ kind, company: org, data: { name, ...data } }],
      reason,
    });
    const row = (await view(control)).requests.find((r) => r.id === id).entries[0];
    assert.equal((await call(control, 'approve', { id, reason }, 200, secondary)).stage, 'APPROVED');
    return row.id;
  };
  const member = async (login, actions, target = '*') => {
    await admin('account', login, { login, roster: login });
    const row = (await view(config)).accounts.find((r) => r.login === login);
    const { credential } = await call(config, 'reinvite', { id: row.id, version: row.version, reason });
    const person = account(login, credential);
    await enroll(person);
    assert.ok(!(await view(person)).items.some((i) => i.company === company));
    const set = await admin('set', '复开动作' + login, { actions });
    const role = await admin('role', '复开岗位' + login, { set });
    person.grantId = await admin(
      'grant',
      '复开授权' + login,
      { member: row.id, role, target, effect: '允许', scope: '*', reason },
      company,
    );
    return person;
  };
  if (process.env.R0_PACKAGE !== 'core') {
    const permissions = {
      31: 'shopLead', 32: 'expenseReview,claimReview', 33: 'fxReview,treasury', 34: 'checkView',
      35: 'capitalView,treasury', 36: 'monitor', 37: 'bi,cost,treasury',
    };
    const tasks = { 31: 'restock', 32: 'claim', 33: 'quote', 34: 'leaseCheck',
      35: 'capPlan', 36: 'lease', 37: 'prepareReport' };
    const selection = process.env.R0_PACKAGE || 'all';
    const modules = selection === 'all' ? Object.keys(permissions) : [selection];
    for (const module of modules) {
      const reader = await member('history' + module, 'read,' + permissions[module]);
      const snapshot = await view(reader);
      assert.deepEqual(snapshot.modules, []);
      const warehouse = snapshot.items.find((r) => r.kind === 'warehouse' &&
        (module === '31' ? r.data.owner === '门店一' || r.data.name.includes('门店仓') : r.data.name === '示例综合仓'))?.id;
      assert.ok(warehouse);
      const args = { company, module, warehouse };
      if (module === '37' && process.env.R0_ISSUE_DRILL === '1') {
        const input = { ...args, edition: process.env.R0_EDITION_ID, period: process.env.R0_EDITION_PERIOD };
        const limited = await member('sparse37', 'read,bi');
        for (const host of [undefined, secondary]) {
          const read = (actor, data, status = 403) => call(actor, 'extensionBoard', data, status, host);
          const issued = await read(reader, input, 200);
          assert.equal(issued.signature, process.env.R0_EDITION_DIGEST);
          assert.equal(issued.period, input.period);
          const { closing, flow } = issued.report;
          assert.deepEqual([closing.CASH, closing.AR, closing.AP, closing.inventory, flow.SALES, flow.COGS],
            ['24000', '4000', '6000', '9853', '12000', '147']);
          await read(reader, args);
          await read(reader, { ...input, download: true });
          await read(reader, { ...input, edition: randomUUID() });
          await read(reader, { ...input, company: randomUUID() });
          await read(reader, { ...input, period: '2000-01' });
          await read(limited, input);
          await call(reader, 'ops', { ...args, op: 'extension', task: 'prepareReport', proof: reason }, 403, host);
        }
        changeEdition(true);
        try {
          for (const host of [undefined, secondary]) {
            const invalid = await call(reader, 'extensionBoard', input, 409, host);
            assert.match(invalid.error, /报告摘要不一致/);
            assert.equal(invalid.report, undefined);
          }
        } finally {
          changeEdition(false);
        }
        assert.equal((await call(reader, 'extensionBoard', input)).signature, process.env.R0_EDITION_DIGEST);
        console.log('R37_CORRUPTION=PASS nodes=2 changed-cash=409 leaked=0 repaired=200');
        await call(config, 'freeze', { id: reader.grantId, version: 1, reason });
        for (const host of [undefined, secondary]) await call(reader, 'extensionBoard', input, 403, host);
        console.log('R37_RESTORED_EDITION=PASS nodes=2 frozen=240/40 limited=403 export=403 revoked=403');
        continue;
      }
      let observations;
      for (const host of [undefined, secondary]) {
        const disabled = await call(reader, 'ops',
          { op: 'extension', task: tasks[module], ...args, proof: reason }, 403, host);
        assert.match(disabled.error, /模块已停用/);
        const noEdition = module === '37';
        const readout = await call(reader, 'extensionBoard', args,
          noEdition ? 403 : 200, host);
        if (noEdition) {
          assert.match(readout.error, /扩围模块未启用/);
          continue;
        }
        assert.equal(readout.enabled, false);
        const count = module === '36' ? readout.cards.reduce((sum, r) =>
          sum + r.hourly.reduce((n, hour) => n + Number(hour.samples), 0), 0) : readout.docs.length;
        assert.ok(count > 0, 'No restored history for ' + module);
        if (observations !== undefined) assert.equal(observations, count);
        observations = count;
        if (module === '31') {
          assert.ok(readout.docs.some((d) => d.kind === 't.shift' && d.stage === 'SEALED'));
          assert.ok(readout.docs.some((d) => d.kind === 't.restockIn'));
          for (const doc of readout.docs) {
            assert.equal(doc.data.trade.cost, undefined);
            assert.equal(doc.data.moves, undefined);
            if (['t.loss', 't.restockIn'].includes(doc.kind)) assert.equal(doc.data.trade.amount, undefined);
          }
        }
        if (module === '32') assert.ok(readout.docs.some((d) => d.kind === 't.spend' && d.stage === 'POSTED'));
        if (module === '34' && selection === '34') {
          assert.ok(readout.view.rows.some(r => r.A === '4000' && r.B === '11000' && r.C === '11000'));
          assert.ok(readout.view.rows.some(r => r.B === '3000' && r.C === '3000'));
        }
        if (module === '35') {
          const deposit = readout.docs.find((d) => d.kind === 't.capDeposit' && d.stage === 'POSTED');
          assert.ok(deposit);
          assert.equal(deposit.data.trade.external, undefined);
          assert.equal(deposit.data.file, undefined);
        }
      }
      if (['31','32','33','34','35'].includes(module)) {
        await call(config, 'freeze', { id: reader.grantId, version: 1, reason });
        for (const host of [undefined, secondary]) {
          const denied = await call(reader, 'extensionBoard', args, 403, host);
          for (const key of ['docs','view','lots','accounts','report']) assert.equal(denied[key], undefined);
        }
        console.log('R3_HISTORY_REVOKED=PASS module=' + module + ' nodes=2 history=403' +
          (module === '31' ? ' cost=hidden moves=hidden' : ''));
      }
      if (module === '36') {
        assert.equal(observations, selection === '36' ? 2 : 14);
        const sampler = await member('sampler36', 'read,telemetry');
        await call(config, 'freeze', { id: reader.grantId, version: 1, reason });
        for (const host of [undefined, secondary]) {
          for (const actor of [reader, sampler]) await call(actor, 'extensionBoard', args, 403, host);
          await call(reader, 'ops', { op: 'extension', task: 'lease', ...args }, 403, host);
        }
        console.log('R36_RESTORED_SCOPE=PASS revoked=403 collector=403 lease=403 nodes=2');
      }
      const verdict = observations ? 'PASS' : module === '37' ? 'NO_EDITION' : 'HOLD';
      console.log('R3_POST_RESTORE=' + verdict + ' module=' + module + ' nodes=2 new-grant=1 writes=403 history=' +
        (observations ?? (module === '37' ? 'unissued' : 'unavailable')));
    }
    return;
  }
  const maker = await member('restore11', 'read,treasury,financeView'),
    reviewer = await member('restore12', 'read,treasury'),
    cashier = await member('restore13', 'read,treasury,pay,attachment');
  if (process.env.R0_PROOF_DIR) {
    const { readFileSync } = await import('node:fs');
    const { createHash } = await import('node:crypto');
    const { query, mime, digest } = JSON.parse(readFileSync(process.env.R0_PROOF_DIR + '/original.json', 'utf8'));
    for (const node of [undefined, secondary]) {
      const denied = await call(maker, 'file', query, 403, node);
      assert.equal(denied.bytes, undefined);
      const restored = await call(cashier, 'file', query, 200, node);
      assert.equal(restored.mime, mime);
      assert.equal(createHash('sha256').update(Buffer.from(restored.bytes, 'base64')).digest('hex'), digest);
    }
    console.log('T17_ORIGINAL_RECOVERED=PASS nodes=2 mime=equal bytes=equal no-permission=403');
    const { deskDrill } = await import('./desk-drill.mjs');
    await deskDrill({ config, control, maker, cashier, stale, call, primary, secondary });
  }
  const master = (await view(maker)).items;
  const warehouse = master.find((r) => r.kind === 'warehouse' && r.data.name === '示例综合仓')?.id;
  const cash = master.find((r) => r.kind === 'cash' && r.data.name === '试算账户')?.id;
  assert.ok(warehouse && cash);
  const board = () => call(maker, 'tradeBoard', { warehouse }, 200, secondary);
  const before = await board();
  const debt = before.docs.find((r) => r.kind === 't.signed' && r.open === '4000');
  assert.ok(debt && before.totals.CASH === '24000' && before.totals.AR === '4000');
  const ref = (d) => ({ id: d.id, version: d.version });
  const act = (who, task, args, status = 200, node) =>
    call(who, 'ops', { op: 'trade', warehouse, task, proof: reason, ...args }, status, node);
  // Exercise the restored inventory writer and both API nodes before collecting cash.
  const inspector = await member('restore15', 'read,inspect,attachment');
  const releaser = await member('restore16', 'read,release');
  const item = before.lots.find(l => l.status === 'AVAILABLE' && l.saleable > 0);
  assert.ok(item);
  const { lot, location } = item;
  const qty = (state, status) => Number(state.lots.find(l =>
    l.lot === lot && l.location === location && l.status === status)?.qty || 0);
  const original = stockSnapshot(lot, location);
  const attachment = await call(inspector, 'upload', {
    company, content: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  });
  const hold = { op:'inspect', type:'冻结', lot, location, qty:1, proof:reason, file:attachment.id, key:randomUUID() };
  await call(maker, 'ops', hold, 403);
  const check = await call(inspector, 'ops', hold);
  assert.equal(check.stage, 'PENDING');
  assert.equal((await call(inspector, 'ops', hold, 200, secondary)).id, check.id);
  const release = { op:'release', ...ref(check), reason, key:randomUUID() };
  await call(inspector, 'ops', release, 403, secondary);
  assert.deepEqual(stockSnapshot(lot, location), original);
  const applied = await call(releaser, 'ops', release, 200, secondary);
  assert.equal(applied.stage, 'APPLIED');
  const duplicate = await call(releaser, 'ops', release);
  assert.deepEqual({ ...duplicate, trace: applied.trace }, applied);
  for (const node of [primary, secondary]) {
    const now = await call(maker, 'tradeBoard', { warehouse }, 200, node);
    assert.equal(qty(now, 'AVAILABLE'), qty(before, 'AVAILABLE') - 1);
    assert.equal(qty(now, 'FROZEN'), qty(before, 'FROZEN') + 1);
    assert.deepEqual(now.totals, before.totals);
  }
  const current = stockSnapshot(lot, location);
  assert.notEqual(current.rows, original.rows);
  assert.deepEqual(current, { ...original, rows: current.rows, legs: original.legs + 2 });
  console.log('R2_RESTORED_STOCK=PASS nodes=2 approvals=1 replay=once legs=2 journal=0 balanced=1');
  const amount = '0.01';
  const limited = await member('restore14', 'read,treasury,pay', 'customer');
  await call(limited, 'tradeBoard', { warehouse }, 403, secondary);
  await act(limited, 'payment', { ...ref(debt), amount, account: cash }, 403);
  const pending = await act(maker, 'payment', { ...ref(debt), amount, account: cash });
  await act(maker, 'approvePayment', ref(pending), 403, secondary);
  const approved = await act(reviewer, 'approvePayment', ref(pending), 200, secondary);
  const file = await call(cashier, 'upload', {
    company,
    content: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  });
  const intent = randomUUID();
  const body = { ...ref(approved), key: intent, amount, external: 'AFTER-RECOVERY-01', file: file.id };
  await act(reviewer, 'execute', body, 403);
  const result = await act(cashier, 'execute', body);
  assert.equal(result.stage, 'POSTED');
  const replay = await act(cashier, 'execute', body, 200, secondary);
  assert.notEqual(replay.trace, result.trace);
  assert.deepEqual({ ...replay, trace: result.trace }, result);
  assert.equal((await call(cashier, 'opsReceipt', { intent }, 200, secondary)).id, result.id);
  const after = await board();
  assert.deepEqual(
    [after.totals.CASH, after.totals.AR, after.totals.AP, after.totals.inventory],
    ['24001', '3999', '6000', '9853'],
  );
  console.log(
    'R2_RECOVERED_WRITE=PASS authorized=3 limited=denied cross-node=once cash=240.01 AR=39.99 AP=60 inventory=98.53',
  );
}
