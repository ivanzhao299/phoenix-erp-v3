import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
const { chromium } = createRequire(new URL('../../apps/web/package.json', import.meta.url))('@playwright/test');

export async function shifts({
  primary, secondary, layer, checker, store, rawSku, secondSku, flock, location,
  board, row, op, call, ref, report, fixture, proof, reason, user, grant, A, B, warehouse, restricted, foreignSku, originFile, approveMasterChange, maker, view,
}) {
  assert.equal(process.env.R0_DATABASE, 'phoenix_r0_first');
  const evidence = { reports: [], deliveries: [] };
  const browser = await chromium.launch();
  const submit = async (width, shift, sku, qty, host) => {
    const context = await browser.newContext({
      viewport: { width, height: 850 }, timezoneId: 'UTC', isMobile: width < 500, hasTouch: width < 500,
    });
    try {
      const [name, value] = layer.cookie.split('=');
      await context.addCookies([{ name, value, httpOnly: true, url: host }]);
      const page = await context.newPage();
      page.setDefaultTimeout(12000);
      await page.goto(host);
      if (width < 500) await page.getByLabel('展开导航').click();
      await page.locator('nav').getByRole('button', { name: '养殖与报产' }).click();
      const group = page.locator('details.task').filter({ has: page.locator('summary b').filter({ hasText: flock.code }) });
      await group.locator('summary').click();
      await group.getByRole('button', { name: '生产日报', exact: true }).click();
      const form = page.locator('form.box');
      if (shift === '查选') {
        const offers = await form.locator('select[name=sku] option').evaluateAll(nodes => nodes.map(n => n.value).filter(Boolean));
        assert.deepEqual(offers, [rawSku]);
        return;
      }
      await form.locator('select[name=sku]').selectOption(sku);
      const start = new Date(Math.floor(Date.parse(report.start) / 60000) * 60000 - (shift === '早班' ? 1200000 : 0));
      const end = new Date(start.getTime() + 60000);
      for (const [key, val] of Object.entries({
        shift, start: start.toISOString().slice(0, 16), end: end.toISOString().slice(0, 16),
        qty, total: qty, broken: 0, abnormal: 0, proof, reason,
      })) await form.locator('input[name=' + key + ']').fill(String(val));
      if (width === 390) {
        const before = fixture("SELECT count(*) FROM r1_documents WHERE kind='report'");
        await context.setOffline(true);
        const warning = page.getByText(/网络已断开，已暂停提交/);
        await warning.waitFor();
        assert.ok(await form.getByRole('button', { name: '确认办理' }).isDisabled());
        await form.evaluate(node => node.requestSubmit());
        assert.equal(fixture("SELECT count(*) FROM r1_documents WHERE kind='report'"), before);
        assert.equal(await form.locator('input[name=qty]').inputValue(), '200');
        await context.setOffline(false);
        await warning.waitFor({ state: 'hidden' });
        assert.equal(await form.locator('input[name=qty]').inputValue(), '200');
      }
      if (width < 500) {
        const network = await context.newCDPSession(page);
        await network.send('Network.enable');
        await network.send('Network.emulateNetworkConditions', {
          offline: false, latency: 480, downloadThroughput: 64000, uploadThroughput: 24000, connectionType: 'cellular3g',
        });
      }
      const reply = page.waitForResponse((r) => r.url().endsWith('/command') && r.request().postDataJSON().op === 'report');
      const sendAt = Date.now();
      await form.getByRole('button', { name: '确认办理' }).click();
      const response = await reply;
      const result = await response.json();
      if (width < 500) {
        const elapsed = Date.now() - sendAt;
        assert.ok(elapsed >= 400);
        console.log('SITE_SLOW=PASS browser=3g latency=480 elapsed=' + elapsed);
      }
      assert.equal(response.status(), 200, result.error);
      assert.equal(result.stage, 'PENDING');
      const approved = await op(checker, 'confirmReport', ref(result), 200, secondary);
      const detail = await row(approved.id);
      assert.deepEqual([detail.data.qty, detail.data.shift, detail.data.sku], [qty, shift, sku]);
      assert.equal(fixture('SELECT count(*) FROM inv_ledger'), '0');
      evidence.reports.push({ code: approved.code, id: approved.id, shift, qty, width, sku });
      return approved;
    } finally {
      await context.close();
    }
  };
  try {
    const reportCount = () => Number(fixture("SELECT count(*) FROM r1_documents WHERE kind='report'"));
    const baseline = reportCount();
    // The expected duties come from the approved 100/200 sample, before any report exists.
    const duties = [['早班', rawSku, 100], ['晚班', secondSku, 200]];
    const missing = () => {
      const reported = fixture(`SELECT data->>'shift',data->>'sku',data->>'qty' FROM r1_documents
        WHERE kind='report' AND stage='CONFIRMED' AND data->>'flock'='${flock.id}'`).split('\n');
      return duties.filter(line => !reported.includes(line.join('|'))).map(line => line[0]);
    };
    assert.deepEqual(missing(), ['早班', '晚班']);
    const day = await submit(1366, ...duties[0], primary);
    assert.deepEqual(missing(), ['晚班']);
    const night = await submit(390, ...duties[1], secondary);
    assert.deepEqual(missing(), []);
    console.log('SITE_DUTIES=PASS sample=100/200 missing=2/1/0 flock=' + flock.id);
    assert.equal(reportCount(), baseline + 2);
    console.log('SITE_OFFLINE=PASS mobile=390 blocked=1 preserved=200 reconnect=once reports=2 ledger=0 report=' + night.id);
    const originals = () => fixture("SELECT id,version,data FROM r1_documents WHERE kind='report' ORDER BY id");
    const adjacent = Date.parse((await row(day.id)).data.end);
    const segment = { ...report, shift: '补录', qty: 0, total: 0, broken: 0, abnormal: 0,
      start: new Date(adjacent).toISOString(), end: new Date(adjacent + 60000).toISOString() };
    const extra = await op(checker, 'confirmReport', ref(await op(layer, 'report', segment)));
    assert.equal((await row(extra.id)).remaining, 0);
    const yesterday = Math.floor(Date.now() / 60000) * 60000 - 86400000;
    const previous = { ...segment, start: new Date(yesterday).toISOString(), end: new Date(yesterday + 60000).toISOString() };
    const deniedLate = await op(layer, 'report', { ...previous, qty: 1, total: 1, reason: '' }, 409, secondary);
    assert.match(deniedLate.error, /迟报须说明/);
    const late = await op(checker, 'confirmReport', ref(await op(layer, 'report', previous)));
    const previousRow = await row(late.id);
    assert.equal(previousRow.remaining, 0);
    const roster = [await row(day.id), await row(night.id)];
    assert.deepEqual(roster.map(r => [r.data.shift, r.data.qty]), [['早班', 100], ['晚班', 200]]);
    const prior = originals();
    for (const duty of roster) {
      const denial = await op(layer, 'report', { ...report, sku: duty.data.sku, shift: '全日',
        start: duty.data.start, end: duty.data.end }, 409, secondary);
      assert.match(denial.error, /重叠采集段/);
    }
    await op(layer, 'report', { ...segment, shift: '全日' }, 409, secondary);
    await op(layer, 'report', { ...segment, start: new Date(adjacent + 10000).toISOString(),
      end: new Date(adjacent + 20000).toISOString() }, 409);
    assert.equal(originals(), prior);
    assert.equal(fixture('SELECT count(*) FROM inv_ledger'), '0');
    console.log('SITE_LATE_SHIFT=PASS expected=100/200 full=409/409 late-unexplained=409 explained=confirmed quota=0 day=' + previousRow.data.day + ' report=' + late.id);
    console.log('SITE_OVERLAP=PASS adjacent=200 full=409 nested=409 stock=0 report=' + extra.id);
    console.log('SITE_SHIFT=PASS desktop=100 mobile=200 ledger=0');
    const alias = await user('aliaslayer', 'ops01');
    await grant(alias, 'read,receive,sign', A);
    assert.notEqual(alias.id, layer.id);
    assert.equal(fixture("SELECT count(DISTINCT person) FROM r0_users WHERE login IN ('aliaslayer','layer01')"), '1');
    const reader = await user('sitecheck', 'sitecheck01');
    await grant(reader, 'read', A);
    const send = (source, qty) => ({ report: source.id, version: source.version, qty });
    const dispatch = (lines) => ({ lines, location, proof });
    await grant(restricted, 'read,post,attachment,export', B);
    const isolated = async (host) => {
      const snapshot = await call(restricted, 'opsBoard', {}, 200, host);
      for (const key of ['docs', 'batches', 'ledger', 'houses', 'runs', 'checklist']) assert.equal(snapshot[key].length, 0, key);
      await call(restricted, 'file', { id: originFile, document: flock.id }, 403, host);
      await call(restricted, 'export', { kind: 'warehouse', selection: [warehouse] }, 403, host);
    };
    await call(checker, 'file', { id: originFile, document: flock.id });
    const validExport = await call(maker, 'export', { kind: 'warehouse', selection: [warehouse] });
    assert.equal((await call(maker, 'download', { id: validExport.id })).rows[0].id, warehouse);
    const one = await op(layer, 'dispatch', dispatch([send(day, 100), send(night, 50)]));
    await op(layer, 'dispatch', dispatch([send(night, 151)]), 409, secondary);
    const two = await op(layer, 'dispatch', dispatch([send(night, 150)]), 200, secondary);
    await op(layer, 'dispatch', dispatch([send(night, 1)]), 409);
    assert.deepEqual([(await row(day.id)).held, (await row(night.id)).held], [100, 200]);
    for (const [d, actual] of [[one, [100, 50]], [two, [150]]]) {
      await op(layer, 'receive', { ...ref(d), actual, proof }, 403);
      await op(alias, 'receive', { ...ref(d), actual, proof }, 403, secondary);
      const got = await op(store, 'receive', { ...ref(d), actual, proof });
      const locked = await op(store, 'lock', ref(got));
      await op(layer, 'sign', { ...ref(locked), reason }, 403);
      await op(store, 'sign', { ...ref(locked), reason }, 403, secondary);
      const signed = await op(checker, 'sign', { ...ref(locked), reason });
      await op(reader, 'post', ref(signed), 403, secondary);
      const attempt = { ...ref(signed), key: randomUUID() };
      const fingerprint = () => fixture(`SELECT (SELECT count(*) FROM inv_ledger),(SELECT count(*) FROM r1_steps),
        (SELECT count(*) FROM r1_lots),(SELECT count(*) FROM r0_receipts WHERE idem='${attempt.key}'),
        (SELECT count(*) FROM r0_exports),(SELECT version FROM r1_documents WHERE id='${signed.id}')`);
      const before = fingerprint();
      for (const host of [primary, secondary]) {
        await isolated(host);
        await op(restricted, 'post', attempt, 403, host);
        assert.equal(fingerprint(), before);
      }
      const request = { ...ref(signed), key: randomUUID() };
      const [result, replay] = await Promise.all([
        op(store, 'post', request), op(store, 'post', request, 200, secondary),
      ]);
      assert.deepEqual(ref(result), ref(replay));
      await op(store, 'post', { ...request, actual: [999] }, 409, secondary);
      const lookup = await call(store, 'opsReceipt', { intent: request.key }, 200, secondary);
      assert.deepEqual(ref(lookup), ref(result));
      assert.equal(fixture(`SELECT count(*) FROM r0_receipts WHERE idem='${request.key}'`), '1');
      assert.equal(result.stage, 'POSTED');
      assert.equal((await call(reader, 'opsBoard', {}, 200, secondary)).docs.find((r) => r.id === result.id).stage, 'POSTED');
      await op(store, 'post', ref(signed), 409, secondary);
      evidence.deliveries.push({ code: d.code, id: d.id, actual, signed: signed.version, posted: result.version, intent: request.key });
    }
    for (const host of [primary, secondary]) await isolated(host);
    console.log('SITE_CROSS_ORG=PASS nodes=2 signed=2 post=403 attachment=403 export=403 rows=0 effects=0 controls=ok doc=' + one.id);
    await grant(store, 'post', A, '拒绝');
    for (const result of evidence.deliveries) {
      await op(store, 'post', { id: result.id, version: result.signed }, 409, secondary);
      for (const host of [primary, secondary]) {
        const prior = await call(store, 'opsReceipt', { intent: result.intent }, 200, host);
        assert.equal(prior.id, result.id);
        assert.equal(prior.stage, 'POSTED');
      }
    }
    assert.equal(originals(), prior);
    const lines = fixture(`SELECT l.origin->>'report',l.doc,l.line,l.qty,e.qty,e.status
      FROM r1_lots l JOIN inv_ledger e ON e.lot=l.id AND e.doc=l.doc
      JOIN r0_receipts r ON e.intent=r.idem AND e.actor=r.uid AND r.result->>'id'=l.doc::text
      ORDER BY e.seq`);
    assert.deepEqual(lines.split('\n'), [
      [day.id, one.id, 1, 100, 100, 'QUARANTINE'], [night.id, one.id, 2, 50, 50, 'QUARANTINE'],
      [night.id, two.id, 1, 150, 150, 'QUARANTINE'],
    ].map((r) => r.join('|')));
    assert.deepEqual([(await row(day.id)).remaining, (await row(night.id)).remaining], [0, 0]);
    assert.equal((await board()).batches.filter((l) => l.saleable).length, 0);
    console.log('SITE_SHIFT_RIGHTS=PASS same-person-alias=403 read-only-post=403 after-revoke=readable replay=once changed=409 versions=stale');
    console.log('SITE_SHIFT_DETAIL=' + JSON.stringify({ ...evidence, lines: lines.split('\n') }));
    console.log('SITE_ALLOCATION=PASS split=100+50/150 self=denied excess=denied stale=denied originals=unchanged');
    // Independent segment outside the two original shifts. It never posts stock.
    const start = Math.floor(Date.parse(report.start) / 60000) * 60000 - 2400000;
    const nil = { ...report, start: new Date(start).toISOString(), end: new Date(start + 60000).toISOString(),
      shift: '补录', qty: 0, total: 0, broken: 0, abnormal: 0 };
    await op(layer, 'report', { ...nil, reason: '' }, 409);
    const empty = await op(checker, 'confirmReport', ref(await op(layer, 'report', nil)));
    assert.equal((await row(empty.id)).remaining, 0);
    await op(layer, 'dispatch', dispatch([send(empty, 1)]), 409);
    await op(layer, 'report', { ...nil, shift: '全日' }, 409, secondary);
    const correction = await op(layer, 'correct', { ...ref(empty), qty: 3, reason });
    await op(layer, 'approveCorrection', ref(correction), 403);
    assert.equal((await op(checker, 'approveCorrection', ref(correction))).stage, 'APPLIED');
    const changed = await row(empty.id);
    assert.deepEqual([changed.remaining, changed.data.ref, changed.data.qty], [3, correction.id, 3]);
    assert.equal(fixture(`SELECT snapshot->'data'->>'qty' FROM r1_steps WHERE doc='${empty.id}' AND op='confirmReport'`), '0');
    await op(layer, 'dispatch', dispatch([send(empty, 1)]), 409, secondary);
    const deliver = () => op(layer, 'dispatch', dispatch([send(changed, 3)]));
    const sent = await deliver();
    const accept = async (d) => op(store, 'lock', ref(await op(store, 'receive', { ...ref(d), actual: [3], proof })));
    await op(store, 'receive', { ...ref(sent), actual: [0], proof }, 409);
    await op(store, 'post', ref(sent), 409);
    assert.equal((await row(sent.id)).stage, 'SENT');
    const held = await accept(sent);
    const standard = (await view(maker)).items.find((item) => item.kind === 'standard' && item.data.sku === rawSku);
    await approveMasterChange({ ...standard, data: { ...standard.data, name: '首场修订检验标准' } });
    await op(checker, 'sign', { ...ref(held), reason }, 409, secondary);
    await op(checker, 'reject', { ...ref(held), reason });
    const revised = await accept(await deliver());
    await op(checker, 'sign', { ...ref(held), reason }, 409);
    const attested = await op(checker, 'sign', { ...ref(revised), reason });
    const revisedLine = (await row(attested.id)).data.lines[0];
    assert.deepEqual([attested.stage, revisedLine.standardVersion], ['SIGNED', standard.version + 1]);
    await op(store, 'reject', { ...ref(attested), reason });
    assert.equal((await row(empty.id)).remaining, 3);
    assert.equal(fixture("SELECT count(*) FROM inv_ledger"), '3');
    console.log('SITE_CORRECTION=PASS zero=approved original=0 corrected=3 duplicate=409 stale=409 self=403 empty-receive=409 empty-post=409 legs=0 report=' + empty.id + ' correction=' + correction.id);
    console.log('SITE_REFERENCE=PASS stale-standard=409 reject=ok new-sign=ok held=0 old=' + held.id + ' new=' + attested.id);
    assert.ok(foreignSku);
    const priorCount = () => fixture("SELECT (SELECT count(*) FROM r1_documents),(SELECT count(*) FROM r1_steps),(SELECT count(*) FROM inv_ledger)");
    const draft = await op(layer, 'report', { ...previous, draft: true, sku: secondSku });
    assert.equal((await row(draft.id)).data.day, previousRow.data.day);
    assert.equal(draft.stage, 'DRAFT');
    const beforeFreeze = priorCount();
    await call(maker, 'freeze', { id: secondSku, version: 1, reason });
    await submit(390, '查选', rawSku, 0, secondary);
    const actor = await view(layer);
    assert.ok(!actor.items.some(i => i.id === foreignSku || i.id === secondSku && i.active));
    assert.ok(actor.items.some(i => i.id === rawSku && i.active));
    for (const host of [primary, secondary]) {
      await op(layer, 'submitReport', ref(draft), 409, host);
      assert.equal((await row(draft.id)).stage, 'DRAFT');
      assert.equal((await row(night.id)).data.qty, 200);
      for (const sku of [foreignSku, secondSku]) {
        const refusal = await op(layer, 'report', { ...report, sku }, 409, host);
        assert.match(refusal.error, /引用对象、归属或有效期/);
      }
    }
    assert.equal(priorCount(), beforeFreeze);
    assert.equal(fixture(`SELECT data->>'qty' FROM r1_documents WHERE id='${night.id}'`), '200');
    const frozen = (await view(maker)).items.find(i => i.id === secondSku);
    assert.equal(frozen.state, 'FROZEN');
    await approveMasterChange({ ...frozen, state: 'ACTIVE' });
    const restored = (await view(layer)).items.find(i => i.id === secondSku);
    assert.ok(restored.active && restored.version === frozen.version + 1);
    assert.equal((await row(draft.id)).stage, 'DRAFT');
    assert.equal((await row(night.id)).data.qty, 200);
    assert.equal(priorCount(), beforeFreeze);
    assert.deepEqual(missing(), []);
    console.log('SITE_RESTORED_SKU=PASS version=3 previous-draft=held history=200 duties-missing=0 sku=' + secondSku);
    console.log('SITE_STALE_DRAFT=PASS nodes=2 frozen=409 history=200 steps=unchanged draft=' + draft.id);
    console.log('SITE_SKU_SCOPE=PASS active=1 frozen=409 foreign=409 nodes=2 effects=0 historic=200 sku=' + rawSku);
  } finally {
    await browser.close();
  }
}
