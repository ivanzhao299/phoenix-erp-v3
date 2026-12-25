import assert from 'node:assert/strict';
import { enrollmentCode } from './test-clock.mjs';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';

export async function suite({
  firstSite,
  fixture,
  config,
  control,
  call,
  primary,
  secondary,
  account,
  enroll,
  coldNode,
}) {
  const reason = '隔离验收';
  const view = async (a) => call(a, 'view');
  const entry = (kind, name, data = {}, company) => ({ kind, company, data: { name, ...data } });
  const submit = async (a, r, status = 200) => call(a, 'submit', { entries: [r], reason }, status);
  const approve = async (a, id, status = 200) => call(a, 'approve', { id, reason }, status);
  const approved = async (a, reviewer, r) => {
    const q = await submit(a, r);
    const target = (await view(reviewer)).requests.find((x) => x.id === q.id).entries[0];
    assert.equal((await approve(reviewer, q.id)).stage, 'APPROVED');
    return target.id;
  };
  const admin = (r) => approved(config, control, r);
  const site = {
    currency: 'LAK',
    timezone: 'Asia/Vientiane',
    cutoff: '21:00',
    digits: '0',
    language: '中文',
    region: 'LA',
  };
  const company = (reg) => entry('company', '同名公司', { ...site, registration: reg });
  await submit(config, company('A'));
  const first = (await view(control)).requests[0];
  await submit(config, company('B'), 409);
  await approve(config, first.id, 403);
  fixture('REVOKE INSERT ON r0_events FROM r0_runtime');
  try {
    await approve(control, first.id, 503);
  } finally {
    fixture('GRANT INSERT ON r0_events TO r0_runtime');
  }
  assert.equal(fixture("SELECT count(*) FROM r0_records WHERE kind='company'"), '0');
  await approve(control, first.id);
  await approve(control, first.id);
  fixture('REVOKE INSERT ON r0_inbox FROM r0_runtime');
  try {
    assert.ok((await view(config)).delayed > 0);
  } finally {
    fixture('GRANT INSERT ON r0_inbox TO r0_runtime');
  }
  const notification = (await view(config)).inbox.filter((n) => n.event === first.id + ':approved');
  assert.equal(notification.length, 1);
  assert.equal(fixture("SELECT count(*) FROM r0_records WHERE kind='company'"), '1');
  console.log('R0_AUDIT_ROLLBACK=PASS R0_INBOX_RETRY=PASS');
  const A = first.entries[0].id,
    B = await admin(company('B'));
  assert.notEqual(A, B);
  for (const [time, day] of [
    ['20:59:59', '24'],
    ['21:00:00', '25'],
    ['22:00:00', '25'],
  ]) {
    const result = await call(config, 'dates', { company: A, time: '2026-12-24T' + time + '+07:00' });
    assert.equal(result.production, '2026-12-' + day);
    assert.equal(result.inventory, '2026-12-24');
  }
  const number = { company: A, key: randomUUID() };
  const [n1, n2] = await Promise.all([
    call(config, 'number', number),
    call(config, 'number', number, 200, secondary),
  ]);
  assert.equal(n1.number, n2.number);
  await call(config, 'number', { ...number, company: B }, 409);
  const user = async (login, roster) => {
    await admin(entry('account', login, { login, roster }));
    const row = (await view(config)).accounts.find((u) => u.login === login);
    const { credential } = await call(config, 'reinvite', { id: row.id, version: row.version, reason });
    const member = account(login, credential);
    await enroll(member);
    member.id = row.id;
    return member;
  };
  const maker = await user('author01', 'member01'),
    reviewer = await user('reviewer02', 'member02');
  let sequence = 0;
  const grant = async (u, perms, company, effect = '允许', scope = '*', target = '*') => {
    const label = (u === maker ? '档案经办' : u === reviewer ? '档案复核' : '指定范围') + ' · ' + ++sequence;
    const set = await admin(entry('set', '动作 · ' + label, { actions: perms }));
    const role = await admin(entry('role', '岗位 · ' + label, { set }));
    return admin(entry('grant', '授权', { member: u.id, role, target, effect, reason, scope }, company));
  };
  const grantA = await grant(
    maker,
    'read,create,submit,edit,freeze,export,sensitive,credit,bank,attachment',
    A,
  );
  const unassigned = entry('project', '待分派验证', { leader: '合成' }, A);
  assert.equal((await call(maker, 'preflight', { entries: [unassigned], reason })).reviewers, 0);
  const unclaimed = await submit(maker, unassigned);
  assert.equal(unclaimed.reviewers, 0);
  assert.equal(unclaimed.stage, 'PENDING');
  assert.ok(!(await view(maker)).items.some((i) => i.data.name === '待分派验证'));
  assert.ok((await view(maker)).inbox.some((n) => n.event === unclaimed.id + ':waiting'));
  assert.ok((await view(control)).inbox.some((n) => n.event === unclaimed.id + ':assign'));
  await grant(reviewer, 'read,review,sensitive,credit,bank,attachment', A);
  assert.ok((await view(reviewer)).requests.some((q) => q.id === unclaimed.id && q.review));
  await call(maker, 'withdraw', { id: unclaimed.id });
  console.log('R0_WAITING=PASS preflight=0 pending=1 notices=2 assigned=1');
  const approvedGrant = (await view(config)).items.find((g) => g.id === grantA);
  await submit(config, { ...approvedGrant, data: { ...approvedGrant.data, mode: '个人特例' } }, 409);
  const add = (kind, name, data) => approved(maker, reviewer, entry(kind, name, data, A));
  console.log('R0_SETTINGS=PASS');
  const station = await add('station', '首场站', { timezone: site.timezone });
  const boundary = new Date(Date.now() + 2 * 86400000);
  boundary.setUTCHours(14, 0, 0, 0);
  const rule = entry(
    'policy',
    '新场站日历',
    {
      station,
      timezone: site.timezone,
      currency: 'LAK',
      digits: '0',
      language: '中文',
      cutoff: '22:00',
      start: boundary.toISOString(),
    },
    A,
  );
  await submit(
    config,
    { ...rule, data: { ...rule.data, start: new Date(boundary.getTime() + 60000).toISOString() } },
    409,
  );
  const calendarRequest = await submit(config, rule);
  assert.equal((await approve(control, calendarRequest.id)).stage, 'SCHEDULED');
  await submit(config, rule, 409);
  console.log('R0_POLICY_BOUNDARY=PASS');
  const farm = await add('farm', '首场', { station, purpose: '养殖' });
  const warehouse = await add('warehouse', '原料仓', {
    station,
    purpose: '原料',
    owner: '仓管',
    category: '饲料',
  });
  const egg = await add('warehouse', '蛋品仓', { station, purpose: '成品', owner: '仓管', category: '鸡蛋' });
  const zone = await add('zone', '原料区', { warehouse, purpose: '原料', local: 'Z1' });
  await add('location', '一号位', { zone, local: '01' });
  const material = {
    type: '饲料',
    unit: 'kg',
    purchaseUnit: '包',
    ratio: '25',
    expiry: '90',
    quality: '需检验',
  };
  await submit(maker, entry('material', '跨公司', material, B), 403);
  await submit(maker, entry('material', '非法', { ...material, purchaseUnit: '枚' }, A), 409);
  if (firstSite) {
    const buyer = await user('materialbuyer', 'sitebuyer');
    await grant(buyer, 'read', A);
    const example = entry('material', '独立归档物料', material, A);
    await submit(buyer, example, 403);
    const request = await submit(maker, example);
    const [pending] = (await view(reviewer)).requests.find(q => q.id === request.id).entries;
    const inspect = async (version, allowed) => {
      for (const host of [primary, secondary]) {
        const snapshot = await call(buyer, 'view', {}, 200, host);
        const usable = snapshot.items.filter(i => i.id === pending.id && i.active && i.usable);
        assert.equal(usable.length, Number(allowed));
        const linked = await call(buyer, 'checkReference', {
          id: pending.id, company: A, kind: 'material', version,
          businessDate: new Intl.DateTimeFormat('sv-SE', {timeZone: site.timezone}).format(new Date()),
        }, allowed ? 200 : version ? 409 : 403, host);
        if (allowed) assert.equal(linked.id, pending.id);
      }
    };
    await inspect(0, false);
    await approve(reviewer, request.id);
    await inspect(1, true);
    const current = async () => (await view(maker)).items.find(i => i.id === pending.id);
    await submit(buyer, { ...await current(), state: 'DISABLED' }, 403);
    await submit(maker, { ...await current(), state: 'ARCHIVED' }, 409);
    await approved(maker, reviewer, { ...await current(), state: 'DISABLED' });
    await inspect(2, false);
    await approved(maker, reviewer, { ...await current(), state: 'ARCHIVED' });
    await inspect(3, false);
    await submit(maker, { ...await current(), state: 'ACTIVE' }, 409);
    assert.deepEqual((await call(maker, 'history', {id: pending.id})).versions.map(v => v.snapshot.state),
      ['ARCHIVED', 'DISABLED', 'ACTIVE']);
    assert.equal(fixture("SELECT has_table_privilege('r0_runtime','r0_records','DELETE')"), 'f');
    console.log('SITE_MATERIAL=PASS nodes=2 create=403 change=403 pending=403 active=200 disabled=409 archived=409 reactivate=409 delete=false material=' + pending.id);
  }
  const mid = await add('material', '饲料', material);
  const sku = await add('sku', '饲料 SKU', { material: mid, barcode: 'F001', use: '采购及生产领用' });
  const businessDate = new Intl.DateTimeFormat('sv-SE', { timeZone: site.timezone }).format(new Date());
  const reference = { businessDate, id: sku, kind: 'sku', company: A, version: 1 };
  await call(maker, 'checkReference', reference);
  await call(maker, 'checkReference', { ...reference, businessDate: '1999-01-01' }, 409);
  const product = await add('product', '原料蛋', { unit: '枚', purpose: '原料', quality: '需检验' });
  const grade = await add('grade', 'A级', { product, scheme: '标准', min: '50', max: '60' });
  await submit(maker, entry('grade', '冲突', { product, scheme: '标准', min: '55', max: '65' }, A), 409);
  const pack = await add('pack', '双枚包', { pieces: '2', packs: '12', split: '否' });
  const carton = await add('pack', '十枚盒', { pieces: '10', packs: '12', split: '否' });
  const convert = { id: carton, version: 1, boxes: '2', packs: '3' };
  assert.equal((await call(maker, 'convert', convert)).pieces, '270');
  await call(maker, 'convert', { ...convert, boxes: '0.5' }, 400);
  await call(maker, 'convert', { ...convert, version: 0 }, 409);
  const second = await add('grade', 'B级', { product, scheme: '标准', min: '60', max: '70' });
  const packed = await add('product', '包装蛋', { unit: '枚', purpose: '成品', quality: '需检验' });
  const packedGrade = await add('grade', '成品 A 级', {
    product: packed,
    scheme: '标准',
    min: '50',
    max: '60',
  });
  const house = await add('house', '产蛋一舍', { farm, type: 'LAYER', local: 'H01', capacity: '1500' });
  const source = await add('source', '自产规则', {
    farm,
    house,
    type: 'LAYER',
    grades: [grade, second, packedGrade].join(','),
  });
  const rawSku = await add('sku', '原料蛋 A', { product, grade, source, barcode: 'R001', use: '原料蛋' });
  const secondSku = await add('sku', '原料蛋 B', {
    product,
    grade: second,
    source,
    barcode: 'R002',
    use: '原料蛋',
  });
  await submit(
    maker,
    entry('sku', '错装原料', { product, grade, pack, source, barcode: 'X001', use: '包装成品' }, A),
    409,
  );
  const productSku = await add('sku', '成品蛋', {
    product: packed,
    grade: packedGrade,
    pack,
    source,
    barcode: 'E001',
    use: '包装成品',
  });
  await call(maker, 'checkReference', { ...reference, id: productSku }, 409);
  const rejected = await submit(maker, entry('project', '待修改', { leader: 'A' }, A));
  await call(reviewer, 'reject', { id: rejected.id, reason });
  const resubmit = await call(maker, 'submit', {
    draftId: rejected.id,
    entries: [entry('project', '修改成功', { leader: 'A' }, A)],
    reason,
  });
  await call(maker, 'withdraw', { id: resubmit.id });
  await approve(reviewer, resubmit.id, 409);
  const pending = await submit(maker, entry('project', '同名项目', { leader: 'A' }, A));
  await approve(maker, pending.id, 403);
  await approve(reviewer, pending.id);
  const customer = entry(
    'customer',
    '同名客户',
    { currency: 'LAK', credit: '50', registration: 'C01', term: '10', type: '批发' },
    A,
  );
  const customerId = await approved(maker, reviewer, customer);
  await submit(maker, customer, 409);
  await call(
    maker,
    'upload',
    { company: A, content: Buffer.from('%PDF-1.4 synthetic').toString('base64') },
    400,
  );
  await call(
    maker,
    'upload',
    { company: A, content: Buffer.from('89504e470d0a1a0a', 'hex').toString('base64') },
    400,
  );
  const pdfLib = createRequire(new URL('../../apps/api/package.json', import.meta.url))('pdf-lib');
  const pdf = await pdfLib.PDFDocument.create();
  pdf.addPage();
  const file = await call(maker, 'upload', {
    company: A,
    content: Buffer.from(await pdf.save()).toString('base64'),
  });
  pdf.addJavaScript('active', 'void(0)');
  await call(maker, 'upload', { company: A, content: Buffer.from(await pdf.save()).toString('base64') }, 400);
  console.log('R0_ATTACHMENTS=PASS');
  const supplier = await submit(
    maker,
    entry(
      'supplier',
      '供应商',
      {
        type: '饲料',
        settlement: '月结',
        term: '30',
        currency: 'LAK',
        bank: 'TEST-123456789',
        attachment: file.id,
      },
      A,
    ),
  );
  await call(reviewer, 'file', { id: file.id, request: supplier.id });
  await call(config, 'file', { id: file.id, request: supplier.id }, 403);
  await approve(reviewer, supplier.id);
  await call(reviewer, 'file', { id: file.id, request: supplier.id }, 403);
  await call(reviewer, 'file', { id: file.id });
  await call(config, 'file', { id: file.id }, 403);
  const receipt = await call(maker, 'export', { kind: 'customer' });
  assert.equal((await call(maker, 'download', { id: receipt.id })).rows[0].data.credit, '••••');
  const lines = Array.from({ length: 1000 }, (_, i) => entry('project', '导入' + i, { leader: 'A' }, A));
  lines[999].company = B;
  await call(maker, 'preflight', { entries: lines, reason }, 409);
  assert.equal((await view(maker)).items.filter((i) => i.kind === 'project').length, 1);
  lines[999].company = A;
  assert.equal((await call(maker, 'preflight', { entries: lines, reason })).count, 1000);
  const batch = { key: randomUUID(), entries: lines, reason };
  const submitted = await call(maker, 'submit', batch);
  assert.equal((await call(maker, 'submit', batch, 200, secondary)).id, submitted.id);
  assert.equal((await view(reviewer)).requests.filter((q) => q.id === submitted.id).length, 1);
  await call(maker, 'withdraw', { id: submitted.id });
  const original = (await view(maker)).items.find((x) => x.id === mid);
  const oldStation = (await view(maker)).items.find((r) => r.id === station);
  const waiting = await submit(maker, entry('farm', '旧场站', { station, purpose: '养殖' }, A));
  await approved(maker, reviewer, { ...oldStation, data: { ...oldStation.data, name: '首场站（已核准）' } });
  await approve(reviewer, waiting.id, 409);
  await call(maker, 'withdraw', { id: waiting.id });
  if (firstSite) await submit(maker, { ...original, state: 'DISABLED' }, 409);
  const stale = await submit(maker, { ...original, data: { ...original.data, note: '旧页' } });
  await call(maker, 'freeze', { id: mid, version: 1, reason });
  await approve(reviewer, stale.id, 409);
  await call(maker, 'checkReference', reference, 409);
  assert.equal((await call(maker, 'history', { id: mid })).versions.length, 2);
  await call(maker, 'claim', { id: mid, version: 0, reason });
  await call(maker, 'fixed', { id: mid, version: 1, reason }, 409);
  await approved(maker, reviewer, { ...original, version: 2, state: 'ACTIVE' });
  if (firstSite) {
    assert.equal((await call(maker, 'checkReference', reference)).id, sku);
    console.log('SITE_MATERIAL_RESTORE=PASS downstream=409 stale=409 frozen=409 restored=200 sku=' + sku);
  }
  const delegate = await user('delegate11', 'delegated11');
  await grant(delegate, 'read,edit', A);
  await call(reviewer, 'reassign', { id: mid, version: 1, member: delegate.id, reason });
  await call(maker, 'fixed', { id: mid, version: 2, reason }, 403);
  await call(delegate, 'fixed', { id: mid, version: 2, reason });
  await call(delegate, 'recheck', { id: mid, version: 3, reason }, 403);
  await call(reviewer, 'recheck', { id: mid, version: 3, reason });
  await admin(
    entry('tenure', '任职核验', {
      member: delegate.id,
      until: new Date(Date.now() - 60000).toISOString(),
      proof: reason,
    }),
  );
  await call(delegate, 'view', {}, 401, secondary);
  await call(
    delegate,
    'login',
    { login: delegate.login, password: delegate.password, recovery: delegate.recovery },
    401,
  );
  console.log('R0_REASSIGN_TENURE=PASS');
  assert.equal((await view(reviewer)).quality.find((q) => q.record_id === mid).state, 'CLOSED');
  const restricted = await user('limited03', 'member03');
  await grant(restricted, 'read,edit', A, '允许', warehouse);
  await grant(restricted, 'read', B);
  let result = await view(restricted);
  assert.ok(result.items.some((i) => i.id === warehouse));
  assert.ok(!result.items.some((i) => i.id === egg || i.id === customerId));
  const deny = await grant(restricted, 'read', A, '拒绝', warehouse);
  await call(config, 'freeze', { id: deny, version: 1, reason }, 403);
  assert.ok(!(await view(config)).audit.some((e) => e.target === mid));
  await grant(reviewer, 'read,audit,export', A, '允许', '*', 'material');
  const audits = (await view(reviewer)).audit;
  assert.ok(audits.some((e) => e.target === mid) && !audits.some((e) => e.target === customerId));
  assert.equal((await view(restricted)).audit.length, 0);
  const alias = await user('alias04', 'member01');
  await grant(alias, 'read,review,sensitive', A);
  const masked = await view(alias);
  assert.equal(masked.items.find((r) => r.id === customerId).data.credit, '••••');
  assert.equal(masked.items.find((r) => r.kind === 'supplier').data.bank, '••••6789');
  await call(alias, 'file', { id: file.id }, 403);
  const creditChange = await submit(maker, {
    ...(await view(maker)).items.find((r) => r.id === customerId),
    data: { ...customer.data, credit: '60' },
  });
  assert.equal((await view(reviewer)).items.find((r) => r.id === customerId).data.credit, '50');
  await approve(reviewer, creditChange.id);
  await approve(reviewer, creditChange.id);
  assert.equal((await call(maker, 'history', { id: customerId })).versions.length, 2);
  const schedule = await submit(
    maker,
    entry('project', '预定项目', { leader: '经办', start: new Date(Date.now() + 3600000).toISOString() }, A),
  );
  assert.equal((await approve(reviewer, schedule.id)).stage, 'SCHEDULED');
  assert.ok(!(await view(maker)).items.some((r) => r.data.name === '预定项目'));
  const conflict = await submit(maker, entry('project', '不可自审', { leader: 'A' }, A));
  await approve(alias, conflict.id, 403);
  await call(maker, 'withdraw', { id: conflict.id });
  result = await call(restricted, 'view', {}, 200, secondary);
  assert.ok(!result.items.some((i) => i.id === warehouse));
  const before = JSON.stringify(
    (await view(maker)).items.filter((r) => ['project', 'customer'].includes(r.kind)),
  );
  await grant(restricted, 'read,create,submit,sensitive,credit', B);
  await grant(alias, 'read,review,sensitive,credit', B);
  await approved(restricted, alias, { ...customer, company: B });
  const additions = Array.from({ length: 10 }, (_, i) =>
    entry('project', i ? '项目 ' + i : '同名项目', { leader: 'B' }, B),
  );
  const ten = await call(restricted, 'submit', { entries: additions, reason });
  await approve(alias, ten.id);
  const after = await view(maker);
  assert.equal(JSON.stringify(after.items.filter((r) => ['project', 'customer'].includes(r.kind))), before);
  assert.equal((await call(maker, 'download', { id: receipt.id })).rows.length, 1);
  assert.equal(
    (await view(restricted)).items.filter((r) => r.kind === 'project' && r.company === B).length,
    10,
  );
  console.log('R0_TENANT_COUNTS=PASS R0_FIELD_SCOPES=PASS');
  let foreignSku;
  if (firstSite) {
    await grant(restricted, 'read,export', B);
    const { sameNames } = await import('./site-authority.mjs');
    await sameNames({ call, fixture, maker, peer: restricted, alias, view, primary, secondary, A, B });
    const addB = (kind, name, data) => approved(restricted, alias, entry(kind, name, data, B));
    const otherStation = await addB('station', '授权乙站', { timezone: 'Asia/Vientiane' });
    const otherWarehouse = await addB('warehouse', '授权乙仓', { station: otherStation, purpose: '原料', owner: '乙仓管', category: '饲料' });
    const otherZone = await addB('zone', '授权乙区', { warehouse: otherWarehouse, purpose: '原料', local: 'Z1' });
    const otherLocation = await addB('location', '乙一号位', { zone: otherZone, local: '01' });
    const unavailableZone = await add('zone', '拒绝区', { warehouse: egg, purpose: '待检', local: 'RZ1' });
    await add('location', '拒绝位', { zone: unavailableZone, local: 'R-01' });
    const cross = await user('dualwarehouse', 'dualwarehouse');
    await grant(cross, 'read,stock,export', A);
    await grant(cross, 'read', A, '拒绝', egg);
    await grant(cross, 'read', B, '允许', otherWarehouse);
    const previous = cross.sid;
    await call(cross, 'login', { login: cross.login, password: cross.password, recovery: cross.recovery });
    assert.notEqual(previous, cross.sid);
    const localBin = (await view(maker)).items.find(i => i.kind === 'location' && i.data.zone === zone).id;
    for (const host of [primary, secondary]) {
      const snapshot = await call(cross, 'view', {}, 200, host);
      const ids = kind => snapshot.items.filter(i => i.kind === kind).map(i => i.id).sort();
      assert.deepEqual(ids('warehouse'), [warehouse, otherWarehouse].sort());
      assert.deepEqual(ids('zone'), [zone, otherZone].sort());
      assert.deepEqual(ids('location'), [localBin, otherLocation].sort());
      const data = id => snapshot.items.find(i => i.id === id);
      assert.equal(data(customerId).data.credit, '••••');
      assert.ok(snapshot.items.filter(i => i.company === B).every(i => [otherWarehouse, otherZone, otherLocation].includes(i.id)));
      for (const id of [warehouse, zone, localBin]) {
        assert.ok(data(id).rights.includes('stock') && data(id).rights.includes('export'));
      }
      for (const id of [otherWarehouse, otherZone, otherLocation]) assert.deepEqual(data(id).rights, ['read']);
      const selection = { kind: 'location', selection: [localBin] };
      const ref = await call(cross, 'export', selection, 200, host);
      assert.deepEqual((await call(cross, 'download', { id: ref.id }, 200, host)).rows.map(r => r.id), [localBin]);
      await call(cross, 'export', { ...selection, selection: [localBin, otherLocation] }, 403, host);
      await call(cross, 'history', { id: unavailableZone }, 403, host);
    }
    console.log('SITE_DUAL_WAREHOUSE=PASS nodes=2 relogin=1 warehouses=2/3 zones=2/3 bins=2/3 credit=masked mixed=403 rights=stock/read bins=' + localBin + '/' + otherLocation);
    const foreignMaterial = await approved(restricted, alias, entry('material', '外公司物料', material, B));
    foreignSku = await approved(restricted, alias, entry('sku', '外公司SKU',
      { material: foreignMaterial, barcode: 'B-SCOPE-01', use: '采购及生产领用' }, B));
  }
  const getRestricted = async () => (await view(config)).accounts.find((x) => x.id === restricted.id);
  await call(restricted, 'factorRequest', { password: restricted.password });
  await call(restricted, 'factorBegin', {}, 403);
  await call(control, 'factorApprove', {
    id: restricted.id,
    version: (await getRestricted()).version,
    reason,
  });
  const replacement = await call(restricted, 'factorBegin');
  const { TOTP } = createRequire(new URL('../../apps/api/package.json', import.meta.url))('otpauth');
  const otp = new TOTP({ secret: replacement.secret });
  const changed = await call(restricted, 'factorFinish', {
    otp: await enrollmentCode(otp),
  });
  assert.ok(changed.recovery);
  await call(restricted, 'view', {}, 401, secondary);
  const credentials = { login: restricted.login, password: restricted.password };
  await call(restricted, 'login', { ...credentials, recovery: restricted.recovery }, 401);
  await call(restricted, 'login', { ...credentials, otp: otp.generate() });
  const status = async (action) =>
    call(config, action, { id: restricted.id, version: (await getRestricted()).version, reason });
  for (let i = 0; i < 5; i++)
    await call(restricted, 'login', { login: restricted.login, password: 'invalid' }, 401);
  assert.ok(Date.parse((await getRestricted()).locked_until) > Date.now());
  await status('unlock');
  assert.equal((await getRestricted()).locked_until, null);
  await status('disable');
  await call(restricted, 'view', {}, 401, secondary);
  await admin(entry('restore', '恢复测试账号', { member: restricted.id }));
  assert.equal((await getRestricted()).status, 'ACTIVE');
  if (firstSite) {
    const old = { ...restricted };
    await call(old, 'view', {}, 401, primary);
    await call(old, 'view', {}, 401, secondary);
    await call(restricted, 'login', { ...credentials, recovery: changed.recovery });
    assert.equal((await view(restricted)).me.id, restricted.id);
    await call(old, 'view', {}, 401, secondary);
    await status('disable');
    await status('archive');
    for (const host of [primary, secondary]) await call(restricted, 'view', {}, 401, host);
    console.log('SITE_LIFECYCLE=PASS disabled=401 restored-old=401 authenticated=new archived=401 nodes=2');
  } else {
    await status('disable');
    await status('archive');
  }
  assert.equal((await getRestricted()).status, 'ARCHIVED');
  fixture(
    "UPDATE r0_sessions SET seen=now()-interval '31 minutes' WHERE uid=(SELECT id FROM r0_users WHERE login='alias04')",
  );
  await call(alias, 'view', {}, 401, secondary);
  await call(alias, 'login', { login: alias.login, password: alias.password, recovery: alias.recovery });
  fixture(
    "UPDATE r0_sessions SET started=now()-interval '9 hours' WHERE uid=(SELECT id FROM r0_users WHERE login='alias04')",
  );
  await call(alias, 'view', {}, 401);
  if (firstSite) {
    const { authority } = await import('./site-authority.mjs');
    await authority({ config, control, maker, reviewer, user, grant, entry, call, submit, approve,
      fixture, view, primary, secondary, A, B, warehouse, egg, reason });
    const second = await user('peerentry', 'sitepeer');
    await grant(second, 'read,create,submit,sensitive,credit,bank', A);
    const another = (registration) => entry('customer', '首场同名客户', { ...customer.data, name: '首场同名客户', registration }, A);
    const [left, right] = await Promise.all([submit(maker, another('SITE-L')),
      call(second, 'submit', { entries: [another('SITE-R')], reason }, 200, secondary)]);
    for (const q of [left, right]) await approve(reviewer, q.id);
    const distinct = fixture("SELECT count(*),count(DISTINCT id),count(DISTINCT code) FROM r0_records WHERE data->>'name'='首场同名客户'");
    assert.equal(distinct, '2|2|2');
    await submit(second, another('SITE-L'), 409);
    const payload = { entries: [another('SITE-3')], reason };
    const preflight = await call(maker, 'preflight', payload);
    assert.equal(preflight.duplicateNames, 1);
    assert.ok(preflight.reviewers > 0);
    const q = await call(maker, 'submit', payload);
    await approve(maker, q.id, 403);
    const body = { id: q.id, key: randomUUID(), reason };
    const approvals = await Promise.all([call(reviewer, 'approve', body),
      call(reviewer, 'approve', body, 200, secondary)]);
    assert.ok(approvals.every((r) => r.stage === 'APPROVED'));
    assert.equal(fixture(`SELECT count(*) FROM r0_versions WHERE request_id='${q.id}'`), '1');
    assert.equal(fixture(`SELECT count(*) FROM r0_receipts WHERE idem='${body.key}'`), '1');
    console.log('SITE_MASTER=PASS M02 M06 distinct=2 duplicate=409 self=403 versions=1 receipts=1 request=' + q.id);
  }
  const { operationsSuite } = await import('./operations-suite.mjs');
  const opsUsers = await operationsSuite({
    firstSite,
    approveMasterChange: (entry) => approved(maker, reviewer, entry),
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
    restricted,
    submit,
    maker,
    view,
  });
  if (firstSite) return config;
  const { tradingSuite } = await import('./trading-suite.mjs');
  opsUsers.trade = await tradingSuite({
    foreignProject: process.env.R0_PACKAGE === 'core'
      ? (await view(maker)).items.find(i => i.kind === 'project' && i.company === A).id
      : undefined,
    call,
    coldNode,
    fixture,
    user,
    grant,
    admin,
    approved,
    entry,
    site,
    secondary,
    outsider: opsUsers.store,
  });
  if (process.env.R0_CAPACITY === '1') return;
  const thousand = await call(maker, 'submit', { entries: lines, reason });
  fixture("ALTER TABLE r0_records ADD CONSTRAINT simulated_last_row CHECK(data->>'name'<>'导入999')");
  try {
    await approve(reviewer, thousand.id, 503);
  } finally {
    fixture('ALTER TABLE r0_records DROP CONSTRAINT simulated_last_row');
  }
  assert.equal(fixture("SELECT count(*) FROM r0_records WHERE data->>'name' LIKE '导入%'"), '0');
  await approve(reviewer, thousand.id);
  assert.equal(fixture("SELECT count(*) FROM r0_records WHERE data->>'name' LIKE '导入%'"), '1000');
  console.log('R0_BULK=PASS rollback=1000 approved=1000');
  const supplierItem = (await view(maker)).items.find(
    (r) => r.kind === 'supplier' && r.data.attachment === file.id,
  );
  await call(maker, 'freeze', { id: supplierItem.id, version: supplierItem.version, reason });
  await call(reviewer, 'file', { id: file.id }, 403, secondary);
  console.log('R0_FROZEN_ATTACHMENT=PASS');
  const parent = await add('station', '导出验证场站', { timezone: site.timezone });
  const child = await add('warehouse', '导出验证仓', {
    station: parent,
    purpose: '原料',
    owner: '仓管',
    category: '饲料',
  });
  const selected = { kind: 'warehouse', selection: [child] };
  const prior = await call(maker, 'export', selected);
  assert.equal((await call(maker, 'download', { id: prior.id }, 200, secondary)).rows[0].id, child);
  await call(maker, 'freeze', { id: parent, version: 1, reason });
  await call(maker, 'download', { id: prior.id }, 403, secondary);
  await call(maker, 'export', selected, 403, secondary);
  await call(maker, 'export', { kind: 'warehouse', selection: [warehouse, child] }, 403, secondary);
  const current = await call(maker, 'export', { kind: 'warehouse' });
  const retained = (await call(maker, 'download', { id: current.id }, 200, secondary)).rows;
  assert.ok(retained.some((r) => r.id === warehouse) && !retained.some((r) => r.id === child));
  console.log('R0_ANCESTOR_EXPORT=PASS previous=403 explicit=403 mixed=403 active=retained');
  const successor = await user('successor01', 'member11');
  const handoff = await submit(
    config,
    entry('successor', '复核岗位轮换', { member: successor.id, office: 'CONTROL', proof: reason }),
  );
  await approve(control, handoff.id);
  await call(control, 'view', {}, 401, secondary);
  await call(successor, 'view', {}, 401);
  await call(successor, 'login', {
    login: successor.login,
    password: successor.password,
    recovery: successor.recovery,
  });
  assert.equal((await view(successor)).me.office, 'CONTROL');
  console.log('R0_HANDOFF=PASS');
  await call(config, 'freeze', { id: grantA, version: 1, reason });
  fixture(
    "UPDATE r0_requests SET effective_at=now()-interval '1 minute' WHERE stage='SCHEDULED' AND entries->0->>'kind'='project'",
  );
  await view(reviewer);
  assert.equal(
    fixture("SELECT stage FROM r0_requests WHERE entries->0->'data'->>'name'='预定项目'"),
    'REJECTED',
  );
  assert.ok(!(await call(maker, 'view', {}, 200, secondary)).items.some((r) => r.id === customerId));
  await call(maker, 'download', { id: receipt.id }, 403, secondary);
  await call(maker, 'file', { id: file.id }, 403);
  const session = (await view(maker)).me.sid;
  await call(config, 'revoke', { id: session, all: true });
  await call(maker, 'view', {}, 401, secondary);
  assert.ok(!JSON.stringify((await view(config)).audit).includes('TEST-123456789'));
  assert.equal(
    fixture(
      "SELECT count(*) FROM r0_requests WHERE stage='APPROVED' AND entries->0->>'kind'='account' AND entries->0->'data'->>'roster'<>'已核验'",
    ),
    '0',
  );
  assert.equal(
    fixture(
      "SELECT count(*) FROM r0_receipts WHERE result ?| array['secret','credential','session','recovery']",
    ),
    '0',
  );
  console.log('R0_LOCKOUT=PASS R0_IDLE=PASS R0_MAX_AGE=PASS');
  console.log('R0_MASTER=PASS R0_SCOPE=PASS');
  if (process.env.R0_BROWSER === '1') {
    const { browser } = await import('./browser.mjs');
    await browser(primary, config, reviewer, opsUsers);
  }
  return successor;
}
