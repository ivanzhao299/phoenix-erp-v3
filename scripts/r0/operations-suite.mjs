import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(new URL('../../apps/api/package.json', import.meta.url));
const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
export async function operationsSuite({
  firstSite,
  approveMasterChange,
  call,
  user,
  grant,
  add,
  config,
  fixture,
  primary,
  secondary,
  A,
  B,
  house,
  warehouse,
  farm,
  rawSku,
  secondSku,
  foreignSku,
  submit,
  maker,
  view,
}) {
  const reason = '合成验收凭据',
    proof = reason;
  const layer = await user('layer01', 'ops01'),
    store = await user('store01', 'ops02'),
    checker = await user('checker01', 'ops03'),
    quality = await user('quality01', 'ops04');
  await grant(layer, 'read,breed,record,dispatch,attachment,sign', A);
  await grant(store, 'read,receive,post,stock,close,reverse,attachment,sign', A);
  await grant(checker, 'read,confirm,release,reverse,close,attachment', A);
  let signature = await grant(checker, 'read,sign', A);
  await grant(quality, 'read,inspect,attachment', A);
  const restricted = await user('outside01', 'ops05');
  await grant(restricted, 'read,record', B);
  const h2 = await add('house', '产蛋二舍', { farm, type: 'LAYER', local: 'H02', capacity: '500' });
  const z = await add('zone', '待检区', { warehouse, purpose: '待检', local: 'Q1' });
  const location = await add('location', '待检一位', { zone: z, local: 'Q1-1' });
  for (const [index, sku] of [rawSku, secondSku].entries())
    await add('standard', '合成标准' + index, {
      sku,
      indicator: '合成指标',
      unit: '点',
      minimum: '1',
      maximum: '3',
      samples: '5',
      life: '10',
    });
  const upload = async (u) => (await call(u, 'upload', { company: A, content: pixel })).id;
  const op = (u, op, values = {}, status = 200, origin = primary) =>
    call(u, 'ops', { op, ...values }, status, origin);
  const ref = (d) => ({ id: d.id, version: d.version });
  const board = async (u = store) => call(u, 'opsBoard');
  const row = async (id) => (await board()).docs.find((d) => d.id === id);
  const t = (n) => new Date(Date.now() - n * 60000).toISOString();
  const opening = {
    house,
    at: t(firstSite ? 1560 : 120),
    age: 154,
    qty: 1000,
    safe: t(firstSite ? 1570 : 130),
    origin: '合成期初',
    reason,
    file: await upload(layer),
  };
  const inaccurate = await op(layer, 'openFlock', opening);
  await op(layer, 'openFlock', opening, 409);
  await op(layer, 'rejectFlock', { ...ref(inaccurate), reason }, 403);
  await op(checker, 'rejectFlock', ref(inaccurate), 400);
  const previous = await user('leaver11', 'ops11');
  await grant(previous, 'read,breed,attachment', A);
  const rejectedFlock = await op(checker, 'rejectFlock', { ...ref(inaccurate), reason }, 200, secondary);
  assert.equal(rejectedFlock.stage, 'REJECTED');
  await op(checker, 'approveFlock', ref(inaccurate), 409);
  await op(checker, 'approveFlock', ref(rejectedFlock), 409);
  const inactive = await op(previous, 'openFlock', { ...opening, file: await upload(previous) });
  fixture("UPDATE r0_users SET valid_until=now()-interval '1 minute' WHERE login='leaver11'");
  await call(previous, 'view', {}, 401, secondary);
  await op(checker, 'approveFlock', ref(inactive), 403);
  await op(checker, 'rejectFlock', { ...ref(inactive), reason });
  const first = await op(layer, 'openFlock', opening);
  console.log('R1_REJECT_FLOCK=PASS occupied=blocked rejected=released stale=blocked');
  await op(layer, 'approveFlock', ref(first), 403);
  let flock = await op(checker, 'approveFlock', ref(first));
  await op(layer, 'openFlock', opening, 409);
  await op(layer, 'openFlock', { ...opening, house: h2 }, 409);
  for (const [type, qty] of [
    ['死亡', 3],
    ['淘汰', 7],
    ['转群', 20],
  ]) {
    const change = await op(layer, 'flockEvent', { ...ref(flock), type, qty, at: t(90), target: h2, reason });
    await op(checker, 'approveEvent', ref(change));
    await op(checker, 'approveEvent', ref(change), 409, secondary);
    flock = await row(flock.id);
  }
  assert.equal(flock.data.qty, 970);
  assert.equal((await board()).docs.find((d) => d.anchor === h2 && d.kind === 'flock').data.qty, 20);
  const oldHouse = (await view(maker)).items.find((d) => d.id === house);
  await submit(maker, { ...oldHouse, data: { ...oldHouse.data, capacity: '969' } }, 409);
  console.log('R1_PR01=PASS birds=970+20');
  const group2 = (await board()).docs.find((d) => d.anchor === h2 && d.kind === 'flock');
  if (firstSite) {
    const mapCheck = async (ok) => {
      for (const host of [primary, secondary]) {
        const snapshot = await call(store, 'opsBoard', {}, 200, host);
        const check = snapshot.checklist.find(item => item.warehouse === warehouse);
        assert.equal(check.ready, false);
        assert.equal(check.checks.find(i => i.name === '舍群、来源和质检映射').ok, ok);
      }
    };
    await mapCheck(false);
    const mapped = (await view(maker)).items.find(i => i.id === rawSku).data;
    const source2 = await add('source', '二舍来源', { farm, house: h2, type: 'LAYER', grades: mapped.grade });
    const sku2 = await add('sku', '二舍原料蛋', { product: mapped.product, grade: mapped.grade, source: source2,
      barcode: 'R-H02', use: '原料蛋' });
    await mapCheck(false);
    const standard2 = await add('standard', '二舍标准', { sku: sku2, indicator: '合成指标', unit: '点', minimum: '1', maximum: '3', samples: '5', life: '10' });
    await mapCheck(true);
    const { dates } = require('./dist/r0/calendar.js');
    const start = new Date(Math.floor(Date.parse(t(80)) / 60000) * 60000);
    const end = new Date(+start + 60000);
    assert.equal(dates('Asia/Vientiane', '21:00', start).production, dates('Asia/Vientiane', '21:00', new Date(+end - 1)).production);
    const segment = { flock: group2.id, sku: rawSku, qty: 0, broken: 0, abnormal: 0, total: 0, shift: '补录',
      start: start.toISOString(), end: end.toISOString(), reason, proof };
    const rejected = await op(layer, 'report', segment, 409, secondary);
    assert.match(rejected.error, /舍群、来源或等级不匹配/);
    const made = await op(layer, 'report', { ...segment, sku: sku2 });
    const confirmed = await op(checker, 'confirmReport', ref(made));
    assert.equal(confirmed.stage, 'CONFIRMED');
    assert.equal(fixture('SELECT count(*) FROM inv_ledger'), '0');
    await call(maker, 'freeze', { id: standard2, version: 1, reason });
    await mapCheck(false);
    console.log('SITE_MAPPING_CHANGE=PASS nodes=2 absent=0 missing-standard=0 configured=1 frozen=0 ready=0 standard=' + standard2);
    console.log('SITE_HOUSE_MAP=PASS active=2 mismatch=409 mapped=200 zero=0 report=' + confirmed.id);
  }
  const clear = await op(layer, 'flockEvent', { ...ref(group2), type: '淘汰', qty: 20, at: t(60), reason });
  await op(checker, 'approveEvent', ref(clear));
  const empty = await row(group2.id);
  assert.equal(empty.stage, 'CLEAN');
  const replacement = { ...opening, house: h2, qty: 20, at: t(1), origin: '新群' };
  await op(layer, 'openFlock', replacement, 409);
  const washing = await op(layer, 'clean', { ...ref(empty), reason });
  await op(layer, 'clean', { ...ref(empty), reason }, 409, secondary);
  await op(layer, 'approveCleaning', ref(washing), 403);
  await op(checker, 'approveCleaning', ref(washing));
  await op(layer, 'openFlock', replacement, 409);
  const closed = await row(group2.id);
  const newGroup = await op(layer, 'openFlock', { ...replacement, at: closed.data.closed });
  await op(checker, 'approveFlock', ref(newGroup));
  assert.equal((await row(group2.id)).stage, 'CLOSED');
  assert.equal((await row(newGroup.id)).stage, 'ACTIVE');
  console.log('R1_REOCCUPY=PASS cleaned=1 overlap=blocked previous=closed new=20');
  let init;
  if (process.env.R0_BROWSER === '1') {
    const { lostOpeningUpload } = await import('./browser.mjs');
    const files = () => Number(fixture('SELECT count(*) FROM r0_files'));
    const openings = () => Number(fixture("SELECT count(*) FROM r1_documents WHERE kind='opening'"));
    const initialFiles = files(), initialOpenings = openings();
    const result = await lostOpeningUpload(primary, store, location, proof, pixel, async ({body,id}) => {
      assert.equal(files(), initialFiles + 1);
      assert.equal(openings(), initialOpenings);
      assert.equal(fixture('SELECT count(*) FROM inv_ledger'),'0');
      assert.equal((await call(store,'upload',body,200,secondary)).id,id);
      await call(store,'upload',{...body,content:pixel+'A'},409,secondary);
      await call(restricted,'upload',body,403,secondary);
    });
    init = result.document;
    assert.equal((await call(store,'ops',result.command,200,secondary)).id,init.id);
    assert.equal(files(),initialFiles + 1);
    assert.equal(openings(),initialOpenings + 1);
    console.log('T16_UPLOAD_RECOVERY=PASS dropped=1 browser-crash=1 files=1 changed=409 foreign=403 openings=1 nodes=2');
  } else {
    init = await op(store, 'opening', { location, qty: 0, proof, file: await upload(store) });
  }
  await op(checker, 'approveOpening', ref(init));
  const report = {
    flock: flock.id,
    sku: rawSku,
    qty: 1000,
    broken: 8,
    abnormal: 4,
    total: 1012,
    shift: '早班',
    start: t(2),
    end: t(1),
    reason,
    proof,
  };
  // Choose an interval entirely inside one production day, even if this suite starts at the cutoff.
  const { dates } = require('./dist/r0/calendar.js');
  if (
    dates('Asia/Vientiane', '21:00', new Date(report.start)).production !==
    dates('Asia/Vientiane', '21:00', new Date(report.end)).production
  ) {
    report.start = t(5);
    report.end = t(4);
  }
  if (firstSite || process.env.R0_PACKAGE === 'core') {
    const original = fixture("SELECT count(*) FROM r1_documents WHERE kind='report'");
    const late = await op(layer, 'report', { ...report, flock: group2.id, start: t(80), end: t(79) }, 409, secondary);
    const mismatch = await op(layer, 'report', { ...report, flock: newGroup.id }, 409);
    assert.match(mismatch.error, /舍群、来源或等级不匹配/);
    assert.ok(late.error);
    assert.equal(fixture("SELECT count(*) FROM r1_documents WHERE kind='report'"), original);
    assert.equal(fixture("SELECT sum((data->>'qty')::int) FROM r1_documents WHERE kind='flock' AND stage='ACTIVE'"), '990');
    console.log('SITE_FLOCK_HISTORY=PASS start=1000 death=3 culled=27 new=20 active=970+20 old=409 mismatch=409 retired=' + group2.id);
  }
  if (firstSite) {
    const { shifts } = await import('./shift-check.mjs');
    await shifts({ primary, secondary, layer, checker, store, rawSku, secondSku, flock, location,
      board, row, op, call, ref, report, fixture, proof, reason, user, grant, A, B, warehouse, restricted, foreignSku, originFile: opening.file, approveMasterChange, maker, view });
    const parent = await add('station', '首场撤权站', { timezone: 'Asia/Vientiane' });
    const child = await add('warehouse', '首场撤权仓', { station: parent, purpose: '原料', owner: '仓管', category: '鸡蛋' });
    const zone = await add('zone', '撤权待检区', { warehouse: child, purpose: '待检', local: 'Q2' });
    const bin = await add('location', '撤权待检位', { zone, local: 'Q2-1' });
    const evidence = { company: A, anchor: bin, content: pixel, key: randomUUID() };
    const file = (await call(store, 'upload', evidence)).id;
    assert.equal((await call(store, 'upload', evidence, 200, secondary)).id, file);
    const item = { location: bin, qty: 0, proof, file };
    const beforeOpening = fixture("SELECT count(*) FROM r1_documents WHERE kind='opening'");
    for (const host of [primary, secondary]) {
      const wrong = await op(store, 'opening', { ...item, qty: 1, sku: rawSku }, 409, host);
      assert.match(wrong.error, /不能接收其他场站的期初/);
    }
    assert.equal(fixture("SELECT count(*) FROM r1_documents WHERE kind='opening'"), beforeOpening);
    const pending = await op(store, 'opening', item);
    console.log('SITE_STATION=PASS cross=409 nodes=2 effects=0 empty=accepted warehouse=' + child);
    const attachment = { id: item.file, document: pending.id };
    const subset = { kind: 'warehouse', selection: [child] };
    const download = await call(maker, 'export', subset);
    const conflict = await user('conflict05', 'matrix05');
    await grant(conflict, 'read,export', A, '允许', child);
    const prior = await call(conflict, 'export', subset);
    for (const host of [primary, secondary]) {
      await call(checker, 'file', attachment, 200, host);
      assert.equal((await call(conflict, 'download', { id: prior.id }, 200, host)).rows[0].id, child);
    }
    await grant(conflict, 'read', A, '拒绝', child);
    for (const host of [primary, secondary]) {
      assert.ok(!(await call(conflict, 'view', {}, 200, host)).items.some(i => i.id === child));
      await call(conflict, 'download', { id: prior.id }, 403, host);
      await call(conflict, 'export', subset, 403, host);
      assert.equal((await call(maker, 'download', { id: download.id }, 200, host)).rows[0].id, child);
    }
    console.log('SITE_DENY=PASS allow=1 deny=1 visible=0 export=403 prior=403 control=1 nodes=2 warehouse=' + child);
    const before = () => fixture(`SELECT (SELECT count(*) FROM inv_ledger),(SELECT count(*) FROM r1_documents),
      (SELECT count(*) FROM r1_steps),(SELECT stage FROM r1_documents WHERE id='${pending.id}')`);
    const original = before();
    const beforeFiles = fixture('SELECT count(*) FROM r0_files');
    await call(maker, 'freeze', { id: parent, version: 1, reason });
    for (const host of [primary, secondary]) {
      await call(store, 'upload', evidence, 403, host);
      await call(store, 'upload', { ...evidence, key: randomUUID() }, 403, host);
      assert.equal(fixture('SELECT count(*) FROM r0_files'), beforeFiles);
      await call(maker, 'download', { id: download.id }, 403, host);
      await call(checker, 'file', attachment, 403, host);
      await op(checker, 'approveOpening', ref(pending), 409, host);
      await op(store, 'opening', item, 409, host);
      await call(checker, 'file', { id: opening.file, document: flock.id }, 200, host);
      assert.equal(before(), original);
    }
    console.log('T16_UPLOAD_SCOPE=PASS frozen-parent=1 nodes=2 replay=403 new=403 files=unchanged');
    console.log('SITE_PARENT=PASS nodes=2 previous=403 attachment=403 new=409 approval=409 unchanged=1 control=200 opening=' + pending.id);
    return;
  }
  const beforeInvalid = fixture("SELECT count(*) FROM r1_documents WHERE kind='report'");
  for (const qty of [-1, 0.5, 100000000]) await op(layer, 'report', { ...report, qty }, 400);
  await op(layer, 'report', { ...report, sku: randomUUID() }, 409);
  await op(layer, 'report', { ...report, total: 1000 }, 409);
  await op(layer, 'report', { ...report, total: 0, qty: 0, broken: 0, abnormal: 0, reason: '' }, 409);
  assert.equal(fixture("SELECT count(*) FROM r1_documents WHERE kind='report'"), beforeInvalid);
  await op(restricted, 'report', report, 403);
  const draft = await op(layer, 'report', { ...report, draft: true });
  const submitted = await op(layer, 'submitReport', ref(draft));
  await op(layer, 'report', report, 409);
  const r = await op(checker, 'confirmReport', ref(submitted));
  await op(layer, 'report', {
    ...report, shift: '全日',
    start: new Date(Date.parse(report.start) + 10000).toISOString(),
    end: new Date(Date.parse(report.end) - 10000).toISOString(),
  }, 409, secondary);
  assert.equal(fixture("SELECT count(*) FROM r1_documents WHERE kind='report'"), String(Number(beforeInvalid) + 1));
  console.log('SITE_OVERLAP=PASS P08 duplicate=denied nested=denied reports=1');
  await call(layer, 'checkReference', {
    id: rawSku,
    company: A,
    kind: 'sku',
    version: 1,
    businessDate: dates('Asia/Vientiane', '21:00', new Date()).inventory,
  });
  const r2 = await op(
    checker,
    'confirmReport',
    ref(
      await op(layer, 'report', { ...report, sku: secondSku, qty: 300, total: 300, broken: 0, abnormal: 0 }),
    ),
  );
  const send = (r, qty) => ({ report: r.id, version: r.version, qty });
  const dispatch = (lines) => ({ lines, location, proof });
  await op(layer, 'dispatch', dispatch([send(r, 0)]), 400);
  await op(layer, 'dispatch', dispatch([send(r, 1001)]), 409, secondary);
  assert.equal(fixture("SELECT count(*) FROM r1_documents WHERE kind='handover'"), '0');
  assert.equal(fixture('SELECT count(*) FROM inv_ledger'), '0');
  console.log('SITE_QUANTITY=PASS P06 negative decimal overflow missing-sku mismatch zero-without-reason zero-dispatch excess ledger=0');
  const sign = async (d, actual) => {
    const received = await op(store, 'receive', { ...ref(d), actual, proof });
    const locked = await op(store, 'lock', ref(received));
    await op(layer, 'sign', { ...ref(locked), reason }, 403);
    await op(store, 'sign', { ...ref(locked), reason }, 403);
    return op(checker, 'sign', { ...ref(locked), reason });
  };
  const zero = await sign(await op(layer, 'dispatch', dispatch([send(r, 10), send(r2, 10)])), [0, 9]);
  assert.equal((await row(r.id)).held, 0);
  assert.equal((await row(r2.id)).held, 9);
  await op(store, 'reject', { ...ref(zero), reason });
  const fail = await sign(await op(layer, 'dispatch', dispatch([send(r, 10), send(r2, 10)])), [10, 10]);
  fixture('ALTER TABLE r1_lots ADD CONSTRAINT simulated_second_line_failure CHECK(line<>2)');
  try {
    await op(store, 'post', ref(fail), 503);
  } finally {
    fixture('ALTER TABLE r1_lots DROP CONSTRAINT simulated_second_line_failure');
  }
  assert.equal(fixture('SELECT count(*) FROM r1_lots'), '0');
  assert.equal((await row(fail.id)).stage, 'SIGNED');
  assert.equal(fixture("SELECT count(*) FROM r1_steps WHERE op='post'"), '0');
  assert.equal(fixture("SELECT count(*) FROM inv_ledger"), '0');
  assert.equal((await row(r.id)).held, 10);
  assert.equal((await row(r2.id)).held, 10);
  await op(store, 'reject', { ...ref(fail), reason });
  const firstPart = await sign(await op(layer, 'dispatch', dispatch([send(r, 100)])), [100]);
  assert.equal((await board()).ledger.length, 0);
  const viewer = await user('siteviewer', 'opsviewer');
  await grant(viewer, 'read', A);
  await op(viewer, 'post', ref(firstPart), 403, secondary);
  const retired = randomUUID();
  const cancel = { intent: retired, retireMissing: true };
  assert.equal((await call(store, 'opsReceipt', { intent: retired })).found, false);
  assert.equal((await call(store, 'opsReceipt', cancel, 200, secondary)).retired, true);
  assert.equal((await call(store, 'opsReceipt', cancel)).retired, true);
  await op(store, 'post', { ...ref(firstPart), key: retired }, 409);
  await op({ cookie: store.cookie, sid: layer.sid }, 'post', ref(firstPart), 401, secondary);
  await op({ cookie: store.cookie }, 'post', ref(firstPart), 401);
  assert.equal(fixture("SELECT count(*) FROM inv_ledger"), '0');
  console.log('T16_PENDING=PASS retired=once late=409 stale=401 missing-session=401 ledger=0');
  await call(config, 'freeze', { id: signature, version: 1, reason });
  await op(store, 'post', ref(firstPart), 403, secondary);
  signature = await grant(checker, 'read,sign', A, '允许', warehouse);
  const intent = randomUUID(),
    body = { key: intent, ...ref(firstPart) };
  const [posted, retry] = await Promise.all([
    op(store, 'post', body),
    op(store, 'post', body, 200, secondary),
  ]);
  assert.equal(posted.id, retry.id);
  assert.equal((await call(store, 'opsReceipt', { intent })).id, posted.id);
  assert.equal((await call(layer, 'opsReceipt', { intent })).found, false);
  assert.equal((await call(viewer, 'opsReceipt', { intent })).found, false);
  assert.equal((await board(viewer)).docs.find((d) => d.id === posted.id)?.stage, 'POSTED');
  assert.equal((await call(store, 'opsReceipt', { intent, retireMissing: true }, 200, secondary)).id, posted.id);
  await op(store, 'post', { ...body, actual: [99] }, 409, secondary);
  assert.equal(fixture(`SELECT count(*) FROM inv_ledger WHERE doc='${posted.id}' AND qty=100`), '1');
  assert.equal(fixture(`SELECT count(*) FROM r0_receipts WHERE idem='${intent}' AND result->>'stage'='POSTED'`), '1');
  console.log('SITE_POST=PASS P04 P05 P13 viewer=read-only owner-receipt=1 wrong-body=409 posted=100');
  await op(store, 'post', { ...body, version: 1 }, 409);
  await op(store, 'post', ref(firstPart), 409);
  const race = async (origin) => {
    const response = await fetch(origin + '/api/r0/command', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin, 'x-r0-client': '1', cookie: layer.cookie, 'x-r0-session': layer.sid },
      body: JSON.stringify({ action: 'ops', op: 'dispatch', key: randomUUID(), ...dispatch([send(r, 900)]) }),
    });
    return { status: response.status, body: await response.json() };
  };
  const both = await Promise.all([race(primary), race(secondary)]);
  assert.deepEqual(both.map((v) => v.status).sort(), [200, 409]);
  assert.equal((await row(r.id)).held, 900);
  assert.equal(fixture("SELECT count(*) FROM r1_documents WHERE kind='handover' AND stage='SENT'"), '1');
  console.log('SITE_RACE=PASS P12 second-line=rollback lots=0 legs=0 held=10+10 competing=200/409 won=900');
  const secondPart = await sign(both.find((v) => v.status === 200).body, [900]);
  if (process.env.R0_BROWSER === '1') {
    const { staleTab, lostPosting } = await import('./browser.mjs');
    const delayed = await staleTab(primary, store, viewer, secondPart);
    await call(store, 'ops', delayed, 409, secondary);
    assert.equal((await board()).ledger.length, 1);
    assert.equal((await row(secondPart.id)).stage, 'SIGNED');
    console.log('SITE_TABS=PASS N12 stale=401 peer-logout=cleared missing=held retired=confirmed delayed=409 legs=1');
    const key = await lostPosting(primary, store, secondPart);
    const found = await call(store, 'opsReceipt', { intent: key }, 200, secondary);
    assert.equal(found.id, secondPart.id);
    assert.equal(found.stage, 'POSTED');
    assert.equal((await op(store, 'post', { ...ref(secondPart), key }, 200, secondary)).id, found.id);
    console.log('R1_LOST_RESPONSE=PASS offline=blocked mobile=post reload=desktop cross_node=replayed');
  } else await op(store, 'post', ref(secondPart));
  const current = await board();
  assert.equal(current.ledger.length, 2);
  assert.equal(
    current.batches.reduce((n, b) => n + Number(b.qty), 0),
    1000,
  );
  assert.ok(
    current.batches.every((b) => b.status === 'QUARANTINE' && b.cost_state === 'UNKNOWN' && !b.saleable),
  );
  assert.equal((await board(restricted)).ledger.length, 0);
  const limited = await user('audit06', 'ops06');
  await grant(limited, 'read,inspect,close,attachment,record,reverse', A);
  const correctIntent = randomUUID(),
    revIntent = randomUUID();
  const correction = await op(limited, 'correct', { ...ref(r), qty: 999, reason, key: correctIntent });
  await op(checker, 'approveCorrection', ref(correction), 409);
  console.log('R1_PR02_IV01=PASS qty=1000 saleable=0 R1_RACE_ROLLBACK=PASS');
  const short = await sign(await op(layer, 'dispatch', dispatch([send(r2, 300)])), [280]);
  assert.equal((await row(r2.id)).remaining, 20);
  const postedShort = await op(store, 'post', ref(short));
  const extra = await sign(await op(layer, 'dispatch', dispatch([send(r2, 20)])), [70]);
  assert.equal((await row(r2.id)).extra, 50);
  const more = await op(store, 'post', ref(extra));
  const beforeReversal = () => fixture("SELECT count(*),sum(qty),max(seq),(SELECT count(*) FROM r1_steps) FROM inv_ledger");
  const unsettled = beforeReversal();
  assert.match((await op(store, 'reverse', { ...ref(more), reason }, 409)).error, /结清差额/);
  assert.equal(beforeReversal(), unsettled);
  const pendingReturn = await op(store, 'returnExtra', { ...ref(more), actual: [20], reason });
  assert.equal((await row(r2.id)).extra, 50);
  await op(store, 'confirmExtra', { ...ref(pendingReturn), reason }, 403);
  const partial = await op(layer, 'confirmExtra', { ...ref(pendingReturn), reason });
  await op(layer, 'confirmExtra', { ...ref(pendingReturn), reason }, 409, secondary);
  assert.equal((await row(r2.id)).extra, 30);
  const lastReturn = await op(store, 'returnExtra', { ...ref(partial), actual: [30], reason });
  const cleared = await op(layer, 'confirmExtra', { ...ref(lastReturn), reason });
  assert.equal((await row(r2.id)).extra, 0);
  console.log('R1_EXTRA_SIGN=PASS pending=50 signed=20+30 replay=blocked');
  const reverseBody = { ...ref(cleared), reason, key: revIntent };
  const rev = await op(limited, 'reverse', reverseBody);
  const beforeSelf = beforeReversal();
  assert.match((await op(limited, 'approveReverse', ref(rev), 403)).error, /自然人/);
  assert.equal(beforeReversal(), beforeSelf);
  await op(checker, 'approveReverse', ref(rev));
  assert.equal((await row(cleared.id)).stage, 'REVERSED');
  assert.equal((await row(rev.id)).stage, 'APPLIED');
  const corrected = await row(r2.id);
  assert.deepEqual([corrected.posted, corrected.remaining, corrected.extra], [280, 20, 0]);
  const lot = current.batches.find((b) => Number(b.qty) === 100).lot;
  const test = {
    type: '放行',
    qty: 90,
    lot,
    location,
    proof,
    sample: 5,
    value: 2,
    file: await upload(quality),
  };
  await op(quality, 'inspect', { ...test, value: 4 }, 409);
  const inspection = await op(quality, 'inspect', test);
  await op(quality, 'release', { ...ref(inspection), reason }, 403);
  await op(checker, 'release', { ...ref(inspection), reason });
  const consumed = beforeReversal();
  assert.match((await op(store, 'reverse', { ...ref(posted), reason }, 409)).error, /下游流水/);
  assert.equal(beforeReversal(), consumed);
  const parts = (await board()).batches.filter((b) => b.lot === lot);
  assert.deepEqual(parts.map((v) => [v.status, Number(v.qty), v.saleable]).sort(), [
    ['AVAILABLE', 90, 0],
    ['QUARANTINE', 10, 0],
  ]);
  assert.equal(fixture('SELECT sum(qty) FROM inv_ledger'), '1280');
  assert.equal(fixture('SELECT sum(qty) FROM inv_batches'), '1280');
  assert.equal(fixture('SELECT count(*) FROM inv_ledger WHERE reversal IS NOT NULL'), '1');
  assert.equal((await board(restricted)).batches.length, 0);
  console.log('R1_PR03_PR04_IV03_IV08=PASS net=1280 available=90 quarantine=1190 saleable=0');
  await call(restricted, 'file', { id: opening.file, document: flock.id }, 403);
  await call(checker, 'file', { id: opening.file, document: flock.id });
  if (process.env.R0_PACKAGE === 'core' && process.env.R0_CAPACITY !== '1') {
    const outsider = await user('qatest02', 'ops61');
    await grant(outsider, 'read,inspect,attachment,export', B);
    const selection = { selection: [inspection.id] };
    await call(quality, 'inspectionExport', selection, 403, primary);
    await grant(quality, 'read,export', A);
    const journal = () => fixture(`SELECT (SELECT count(*) FROM inv_ledger),
      (SELECT count(*) FROM r1_documents),(SELECT count(*) FROM r1_steps),(SELECT sum(qty) FROM inv_batches)`);
    const baseline = journal();
    const attachment = { id: test.file, document: inspection.id };
    for (const host of [primary, secondary]) {
      const own = await call(quality, 'opsBoard', {}, 200, host);
      assert.ok(own.docs.some(d => d.id === inspection.id));
      await call(quality, 'file', attachment, 200, host);
      const exported = await call(quality, 'inspectionExport', selection, 200, host);
      assert.equal(exported.count, 1);
      assert.equal(exported.total, test.qty);
      assert.equal(exported.rows[0].code, own.docs.find(d => d.id === inspection.id).code);
      for (const privateId of [test.file, lot, location]) assert.ok(!JSON.stringify(exported).includes(privateId));
      await call(quality, 'inspectionExport', { selection: [inspection.id, inspection.id] }, 403, host);
      await call(quality, 'inspectionExport', { selection: [inspection.id, flock.id] }, 403, host);
      await call(outsider, 'inspectionExport', selection, 403, host);
      const outside = await call(outsider, 'opsBoard', {}, 200, host);
      for (const privateId of [inspection.id, test.file, lot, location]) assert.ok(!JSON.stringify(outside).includes(privateId));
      assert.deepEqual([outside.batches.length, outside.ledger.length], [0, 0]);
      await call(outsider, 'file', attachment, 403, host);
      await op(outsider, 'inspect', { ...test, qty: 1 }, 403, host);
    }
    fixture('REVOKE SELECT ON r1_documents FROM r0_runtime');
    try {
      for (const host of [primary, secondary]) {
        const unavailable = await call(quality, 'inspectionExport', selection, 503, host);
        assert.ok(unavailable.trace && !('rows' in unavailable) && !('total' in unavailable));
        const failure = await call(quality, 'opsBoard', {}, 503, host);
        assert.match(failure.error, /服务暂不可用/);
        assert.ok(failure.trace && !('docs' in failure) && !('batches' in failure) && !('ledger' in failure));
      }
    } finally {
      fixture('GRANT SELECT ON r1_documents TO r0_runtime');
    }
    assert.equal(journal(), baseline);
    assert.ok((await board(quality)).docs.some(d => d.id === inspection.id));
    await grant(quality, 'export', A, '拒绝', location);
    for (const host of [primary, secondary]) await call(quality, 'inspectionExport', selection, 403, host);
    console.log('N06_EXPORT=PASS nodes=2 foreign=403 duplicate=403 mixed=403 db=503 revoked=403 no-file=1');
    console.log('SITE_QA_SCOPE=PASS nodes=2 companies=2 list=filtered file=403 inspect=403 db=503 recovered=1 unchanged=1');
  }
  const today = dates('Asia/Vientiane', '21:00', new Date()).inventory;
  await op(store, 'preview', { warehouse, day: today }, 409);
  const { database, locked } = require('./dist/r0/core.js'),
    { load } = require('./dist/r0/workflow.js');
  const { Operations, plus } = require('./dist/r0/operations-store.js'),
    { daily, scheduled, runMode } = require('./dist/r0/daily.js');
  assert.equal(runMode('STARTUP', true, false), 'CATCHUP');
  assert.equal(runMode('INTERVAL', true, false), 'TIMER');
  assert.equal(runMode('INTERVAL', false, false), 'CATCHUP');
  assert.equal(runMode('INTERVAL', true, true), 'SIMULATION');
  assert.equal((await call(store, 'opsBoard', { beforeSeq: '1' })).ledger.length, 0);
  await call(store, 'opsBoard', { beforeSeq: '9999999999999999999' }, 400);
  console.log('R1_STARTUP=PASS startup=catchup cursor=bounded');
  const ds = await database().initialize();
  try {
    await locked(ds, async (db) => {
      const c = await load(db);
      if (process.env.R0_PACKAGE === 'core') {
        const { stock } = require('./dist/r0/stock.js');
        const { husbandry } = require('./dist/r0/husbandry.js');
        const perform = async (fn, actor, op, data) => {
          const [who] = await db.query('SELECT id,person,office FROM r0_users WHERE id=$1', [actor.id]);
          const x = await new Operations(db, c, who, { op, ...data, key: randomUUID() }, randomUUID()).init();
          return fn(x);
        };
        const balance = () => db.query('SELECT status,qty::int FROM inv_batches WHERE lot=$1 AND qty<>0 ORDER BY status', [lot]);
        const original = await balance();
        await db.query('SAVEPOINT safety');
        try {
          // Twenty eggs were credited back to the report. The flock cannot close over this obligation.
          const removal = await perform(husbandry, layer, 'flockEvent',
            { ...ref(flock), type: '淘汰', qty: 970, at: t(0.5), reason });
          await assert.rejects(perform(husbandry, checker, 'approveEvent', ref(removal)), /日报或交接未结/);
          const [active] = await db.query("SELECT stage,data->>'qty' AS qty FROM r1_documents WHERE id=$1", [flock.id]);
          assert.deepEqual(active, { stage: 'ACTIVE', qty: '970' });
          await assert.rejects(perform(stock, quality, 'inspect', { ...test, qty: 10, proof: '' }), /证据/);
          const freeze = await perform(stock, quality, 'inspect', { ...test, type: '冻结', qty: 90 });
          await perform(stock, checker, 'release', { ...ref(freeze), reason });
          const frozen = [{ status: 'FROZEN', qty: 90 }, { status: 'QUARANTINE', qty: 10 }];
          assert.deepEqual(await balance(), frozen);
          await perform(husbandry, layer, 'flockEvent', {
            ...ref(flock), type: '限制', qty: 1, at: t(0.5), safe: new Date(Date.now()+3600000).toISOString(), reason,
          });
          await assert.rejects(perform(stock, quality, 'inspect', { ...test, qty: 10 }), /安全限制/);
          assert.deepEqual(await balance(), frozen);
        } finally {
          await db.query('ROLLBACK TO SAVEPOINT safety');
        }
        assert.deepEqual(await balance(), original);
        const dispositions = [];
        await db.query('SAVEPOINT retest');
        try {
          const dispose = async (type, qty, legs) => {
            const request = await perform(stock, quality, 'inspect', { ...test, type, qty });
            const applied = await perform(stock, checker, 'release', { ...ref(request), reason });
            assert.equal(applied.stage, 'APPLIED');
            const lines = await db.query(
              "SELECT status,qty::int FROM inv_ledger WHERE doc=$1 AND actor=$2 AND lot=$3 ORDER BY seq",
              [request.id, checker.id, lot],
            );
            assert.deepEqual(lines.map(r => [r.status, r.qty]), legs);
            dispositions.push(request.id);
          };
          await assert.rejects(perform(stock, quality, 'inspect', { ...test, qty: 10, value: 4 }), /实测限值/);
          assert.deepEqual(await balance(), original);
          await dispose('隔离破损', 4, [['QUARANTINE', -4], ['DAMAGED', 4]]);
          await dispose('销毁', 2, [['DAMAGED', -2]]);
          assert.deepEqual(await balance(), [
            { status: 'AVAILABLE', qty: 90 }, { status: 'DAMAGED', qty: 2 }, { status: 'QUARANTINE', qty: 6 },
          ]);
          await assert.rejects(perform(stock, quality, 'inspect', { ...test, qty: 7 }), /实存不足/);
          await dispose('放行', 6, [['QUARANTINE', -6], ['AVAILABLE', 6]]);
          await dispose('销毁', 2, [['DAMAGED', -2]]);
          assert.deepEqual(await balance(), [{ status: 'AVAILABLE', qty: 96 }]);
          const [proofs] = await db.query(`SELECT count(*)::int AS n FROM r1_documents WHERE id=ANY($1::uuid[])
            AND author=$2 AND data->>'reviewer'=$3 AND stage='APPLIED' AND data->>'file'=$4`,
            [dispositions, quality.id, checker.id, test.file]);
          assert.equal(proofs.n, 4);
        } finally {
          await db.query('ROLLBACK TO SAVEPOINT retest');
        }
        assert.deepEqual(await balance(), original);
        console.log('SITE_RETEST=PASS lot=' + lot + ' failed=10 damaged=4 destroy=2+2 retest=6 left=96 over=denied approvals=4 rolled-back=1 docs=' + dispositions.join('/'));
        console.log('SITE_SAFETY=PASS missing-proof=denied withdrawal=denied frozen=90 untested=10 available=0 restored=90/10 lot=' + lot);
        console.log('SITE_FLOCK_DUE=PASS remaining=20 clear=denied active=970 flock=' + flock.id);
      }
      for (let i = 0; i < 3; i++) {
        const day = plus(today, i),
          now = new Date(day + 'T17:00:30.000Z');
        await scheduled(db, c, now);
        await scheduled(db, c, now);
        const simulate = async (actor, b) => {
          const [a] = await db.query('SELECT id,person,office FROM r0_users WHERE id=$1', [actor.id]);
          const x = await new Operations(db, c, a, b, randomUUID()).init();
          x.now = now;
          return daily(x);
        };
        if (i === 1) {
          await assert.rejects(simulate(store, { op: 'preview', warehouse, day: today }), /连续封存/);
        }
        const p = await simulate(store, { op: 'preview', warehouse, day });
        assert.equal(p.data.summary.closing, 1280);
        if (i) assert.ok(p.data.summary.rows.every((r) => r.opening === r.closing));
        await assert.rejects(simulate(store, { op: 'seal', ...ref(p), reason }), /自然人/);
        const seal = { op: 'seal', ...ref(p), reason };
        if (!i && process.env.R0_PACKAGE === 'core') {
          await db.query('SAVEPOINT stale_preview');
          try {
            const { command } = require('./dist/r0/service.js');
            const change = async (user, data) => {
              const [who] = await db.query('SELECT id,person,office FROM r0_users WHERE id=$1', [user.id]);
              return command(db, c, who, { action: 'ops', ...data, key: randomUUID() }, randomUUID());
            };
            const hold = await change(quality, { ...test, op: 'inspect', type: '冻结', qty: 90 });
            await change(checker, { op: 'release', ...ref(hold), reason });
            await assert.rejects(simulate(checker, seal), /预览已变化/);
            const [row] = await db.query('SELECT stage FROM r1_documents WHERE id=$1', [p.id]);
            assert.equal(row.stage, 'PENDING');
          } finally {
            await db.query('ROLLBACK TO SAVEPOINT stale_preview');
          }
          console.log('SITE_STALE_CLOSE=PASS simulation=1 changed=90 refused=1 preview=PENDING rollback=1');
        }
        await simulate(checker, seal);
        await assert.rejects(simulate(checker, seal));
        await assert.rejects(simulate(store, { op: 'preview', warehouse, day }), /连续封存/);
      }
    });
  } finally {
    await ds.destroy();
  }
  assert.equal(fixture("SELECT count(*) FROM r1_runs WHERE mode='SIMULATION'"), '3');
  assert.equal(fixture("SELECT count(*) FROM r1_runs WHERE mode='TIMER'"), '0');
  assert.equal(fixture("SELECT count(*) FROM r1_documents WHERE stage='SEALED'"), '3');
  const evidence = readFileSync(new URL('./inventory-days.sql', import.meta.url), 'utf8');
  assert.equal(fixture('SELECT count(*) FROM (' + evidence + ') d WHERE agrees AND NOT timer_window'), '3');
  console.log('R1_TIMER_GATE=PASS matched=3 qualifying-windows=0');
  // Use the current posted version. A stale signed version only proves optimistic locking.
  const beforeCloseAttempt = beforeReversal();
  assert.equal((await row(postedShort.id)).version, postedShort.version);
  assert.equal(fixture(`SELECT count(*),sum(qty) FROM inv_ledger WHERE doc='${postedShort.id}'`), '1|280');
  const afterSeal = await op(store, 'reverse', { ...ref(postedShort), reason }, 409, secondary);
  assert.match(afterSeal.error, /已封存/);
  assert.equal(beforeReversal(), beforeCloseAttempt);
  assert.equal(fixture(`SELECT count(*) FROM r1_documents WHERE kind='reversal' AND data->>'ref'='${postedShort.id}'`), '0');
  assert.equal(fixture(`SELECT count(*) FROM inv_ledger n JOIN inv_ledger p ON n.reversal=p.seq
    WHERE p.doc='${cleared.id}' AND n.doc='${rev.id}' AND p.qty=20 AND n.qty=-p.qty
    AND p.lot=n.lot AND p.location=n.location AND p.status=n.status`), '1');
  console.log('SITE_REVERSE=PASS self=403 pair=20/-20 downstream=409 sealed-current=409 unchanged=1280 reversal=' + rev.id + ' sealed=' + postedShort.id);
  console.log('SITE_SEAL=PASS simulated=3 self=denied duplicate=denied stale=denied real=0');
  const before = await board(limited);
  assert.equal(before.runs.length, 3);
  assert.ok(before.docs.some((d) => d.kind === 'close' && d.data.summary.closing === 1280));
  await call(limited, 'file', { id: test.file, document: inspection.id });
  for (const intent of [revIntent, correctIntent])
    assert.ok((await call(limited, 'opsReceipt', { intent })).found);
  await grant(limited, 'read', A, '拒绝', '*', 'sku');
  for (const intent of [revIntent, correctIntent])
    await call(limited, 'opsReceipt', { intent }, 403, secondary);
  await op(limited, 'reverse', reverseBody, 403);
  await op(limited, 'correct', { ...ref(r), qty: 999, reason }, 403);
  await op(checker, 'approveCorrection', ref(correction), 403);
  const after = await call(limited, 'opsBoard', {}, 200, secondary);
  assert.ok(!after.batches.length && !after.ledger.length && !after.checklist.length && !after.runs.length);
  assert.ok(
    !after.docs.some((d) =>
      ['report', 'close', 'handover', 'inspection', 'reversal', 'correction'].includes(d.kind),
    ),
  );
  await call(limited, 'file', { id: test.file, document: inspection.id }, 403);
  await op(limited, 'preview', { warehouse, day: today }, 403);
  await op(limited, 'inspect', { ...test, qty: 1, file: await upload(limited) }, 403);
  console.log('R1_SKU_DENIAL=PASS runs=0 daily=0 receipts=denied attachment=denied inspection=denied');
  console.log('R1_SIMULATED_DAYS=3 sealed=3 continuous=1280 REAL_DAYS=0');
  return { layer, store, checker };
}
