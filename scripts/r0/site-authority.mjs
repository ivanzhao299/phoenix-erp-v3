import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
const { chromium } = createRequire(new URL('../../apps/web/package.json', import.meta.url))('@playwright/test');

// Disposable first-site database only. All grants, approvals and revocations run via HTTP.
export async function authority({
  config, control, maker, reviewer, user, grant, entry, call, submit, approve,
  fixture, view, primary, secondary, A, B, warehouse, egg, reason,
}) {
  const hosts = [primary, secondary];
  const reader = await user('zonescope', 'zone-test');
  const blank = await user('unassigned', 'blank-test');
  const base = await grant(reader, 'read,export', A, '允许', warehouse);
  const extra = await grant(reader, 'read,export', A, '允许', egg);
  const exportId = async (person, item) =>
    (await call(person, 'export', { kind: 'warehouse', selection: [item] })).id;
  const old = await exportId(reader, egg);
  const own = await exportId(reader, warehouse);
  const read = (actor, host) => call(actor, 'view', {}, 200, host);
  const role = async (id) => (await view(config)).items.find((r) => r.id === id).data.role;
  const freeze = (id) => call(config, 'freeze', { id, version: 1, reason }, 200, secondary);
  for (const person of [reader, blank]) {
    const oldId = person.sid;
    await call(person, 'login', { login: person.login, password: person.password, recovery: person.recovery });
    assert.notEqual(person.sid, oldId);
  }
  for (const host of hosts) {
    const free = await read(blank, host);
    assert.equal(free.items.length, 0);
    assert.equal(free.accounts.length, 0);
    const assigned = await read(reader, host);
    assert.deepEqual(assigned.items.filter((i) => i.kind === 'warehouse').map((i) => i.id).sort(), [warehouse, egg].sort());
    assert.ok(assigned.items.every((r) => r.company !== B));
    assert.ok(!assigned.kinds.warehouse.create);
    assert.equal(assigned.accounts.length, 0);
    const restricted = await call(blank, 'opsBoard', {}, 200, host);
    assert.equal(restricted.batches.length + restricted.docs.length + restricted.ledger.length, 0);
    await call(blank, 'history', { id: warehouse }, 403, host);
    await call(reader, 'disable', { id: blank.id, version: 1, reason }, 403, host);
    await call(config, 'opsBoard', {}, 403, host);
    assert.ok((await read(config, host)).accounts.length > 2);
  }
  const browser = await chromium.launch();
  try {
    for (const [person, width] of [[config, 1366], [blank, 390], [reader, 390]]) {
      const ctx = await browser.newContext({ viewport: { width, height: 850 }, isMobile: width < 500, hasTouch: width < 500 });
      try {
        const [name, value] = person.cookie.split('=');
        await ctx.addCookies([{ name, value, url: primary, httpOnly: true }]);
        const page = await ctx.newPage();
        page.setDefaultTimeout(9000);
        await page.goto(primary);
        if (width < 500) await page.getByLabel('展开导航').click();
        const nav = page.locator('nav');
        await nav.waitFor();
        assert.equal(await nav.getByText('系统设置', { exact: true }).count(), person === config ? 1 : 0);
        assert.equal(await nav.getByText('场站作业', { exact: true }).count(), person === reader ? 1 : 0);
        assert.equal(await nav.getByRole('button', { name: '生产交接' }).count(), person === reader ? 1 : 0);
      } finally {
        await ctx.close();
      }
    }
  } finally {
    await browser.close();
  }
  console.log('SITE_DEFAULT=PASS menus=admin/empty/warehouse desktop=1366 mobile=390 empty=0 admin-ops=403 member-admin=403 nodes=2');
  await freeze(extra);
  for (const host of hosts) {
    const ids = (await read(reader, host)).items.map((r) => r.id);
    assert.ok(ids.includes(warehouse) && !ids.includes(egg));
    await call(reader, 'download', { id: old }, 403, host);
    assert.equal((await call(reader, 'download', { id: own }, 200, host)).rows[0].id, warehouse);
    assert.ok((await read(maker, host)).items.some((r) => r.id === egg));
  }
  await freeze(await role(base));
  for (const host of hosts) {
    assert.ok(!(await read(reader, host)).items.some((r) => r.kind === 'warehouse'));
    await call(reader, 'download', { id: own }, 403, host);
    assert.ok((await read(maker, host)).items.some((r) => r.id === warehouse));
  }
  console.log('SITE_REVOKE=PASS warehouse=2/1/0 old-export=403 control=retained nodes=2 grant=' + extra);

  // Same login from both nodes, without relying on the name shown in the UI.
  const account = entry('account', '独立操作员', { login: 'sametest', roster: 'peerfixture' });
  const submitted = await Promise.all(hosts.map((host) =>
    call(config, 'submit', { entries: [account], reason }, [200, 409], host)));
  const candidates = submitted.filter((r) => r.id);
  const decisions = await Promise.all(candidates.map((r, i) =>
    call(control, 'approve', { id: r.id, reason }, [200, 409], hosts[i])));
  assert.equal(decisions.filter((r) => r.stage === 'APPROVED').length, 1);
  assert.equal(fixture("SELECT count(*) FROM r0_users WHERE login='sametest'"), '1');
  const admins = (await view(config)).accounts.filter((u) => u.office !== 'MEMBER');
  assert.equal(admins.length, 2);
  for (const { id, version } of admins) await call(config, 'disable', { id, version, reason }, 403);
  await submit(reader, entry('account', '越权操作', { login: 'denied01', roster: 'denied01' }), 403);
  assert.equal(fixture("SELECT count(DISTINCT person) FROM r0_users WHERE office<>'MEMBER' AND status='ACTIVE'"), '2');
  console.log('SITE_ADMIN=PASS same-login=1 protected=2 self-promotion=403');

  const alt = await user('independent', 'independent1');
  const allow = await grant(alt, 'read,review', A, '允许', '*', 'project');
  const item = await submit(maker, entry('project', '需及时撤销的复核事项', { leader: '专岗' }, A));
  assert.ok((await view(alt)).requests.some((r) => r.id === item.id && r.review));
  await freeze(allow);
  for (const host of hosts) {
    assert.ok(!(await read(alt, host)).requests.some((r) => r.id === item.id));
    await call(alt, 'approve', { id: item.id, reason }, 403, host);
  }
  const body = { key: randomUUID(), id: item.id, reason };
  const approved = await Promise.all(hosts.map((host) => call(reviewer, 'approve', body, 200, host)));
  assert.ok(approved.every((r) => r.stage === 'APPROVED'));
  await approve(reviewer, item.id);
  const event = item.id + ':approved';
  fixture('REVOKE INSERT ON r0_inbox FROM r0_runtime');
  try {
    assert.ok((await view(maker)).delayed > 0);
    assert.equal(fixture(`SELECT count(*) FROM r0_outbox WHERE event='${event}' AND delivered_at IS NULL AND attempts>0`), '1');
  } finally {
    fixture('GRANT INSERT ON r0_inbox TO r0_runtime');
  }
  for (const host of hosts) assert.equal((await read(maker, host)).inbox.filter((n) => n.event === event).length, 1);
  assert.equal(fixture(`SELECT count(*) FROM r0_versions WHERE request_id='${item.id}'`), '1');
  assert.equal(fixture(`SELECT count(*) FROM r0_events WHERE target='${item.id}' AND verb='approve' AND outcome='OK'`), '3');
  assert.equal(fixture(`SELECT count(*) FROM r0_outbox WHERE event='${event}'`), '1');
  console.log('SITE_CALLBACK=PASS version=1 requests=3 callback=1 delivered=1 retry=1 withdrawn-access=403 request=' + item.id);

  const vendor = (await view(maker)).items.find((r) => r.kind === 'supplier');
  const replacement = 'SYNTHETIC-' + randomUUID().slice(0, 8) + '8052';
  const change = await submit(maker, { ...vendor, data: { ...vendor.data, bank: replacement } });
  const current = async () => (await view(maker)).items.find((r) => r.id === vendor.id);
  const previous = vendor.data.bank;
  assert.notEqual(previous, replacement);
  assert.equal((await current()).data.bank, previous);
  const originalFlow = fixture(`SELECT flow FROM r0_requests WHERE id='${change.id}'`);
  assert.equal(originalFlow, 'independent-v1');
  fixture(`UPDATE r0_requests SET flow='' WHERE id='${change.id}'`);
  try {
    await approve(reviewer, change.id, 403);
    assert.equal((await current()).data.bank, previous);
    assert.equal(fixture(`SELECT count(*) FROM r0_versions WHERE request_id='${change.id}'`), '0');
  } finally {
    fixture(`UPDATE r0_requests SET flow='independent-v1' WHERE id='${change.id}'`);
  }
  await approve(maker, change.id, 403);
  await approve(reviewer, change.id);
  assert.equal((await current()).data.bank, replacement);
  await grant(alt, 'read,export,edit,submit', A, '允许', '*', 'supplier');
  assert.equal((await view(alt)).items.find((r) => r.id === vendor.id).data.bank, '••••8052');
  const withoutBank = (await view(alt)).items.find((r) => r.id === vendor.id);
  await submit(alt, { ...withoutBank, data: { ...withoutBank.data, bank: 'SYNTHETIC-0000' } }, 403);
  const history = await call(alt, 'history', { id: vendor.id });
  assert.deepEqual(history.versions.map(v => v.snapshot.data.bank), ['••••8052', '••••6789']);
  const capture = await call(alt, 'export', { kind: 'supplier', selection: [vendor.id] });
  const copy = await call(alt, 'download', { id: capture.id }, 200, secondary);
  assert.equal(copy.rows.length, 1);
  assert.ok(!JSON.stringify([copy, history]).includes(replacement));
  assert.equal((await current()).data.bank, replacement);
  assert.equal(fixture(`SELECT count(*) FROM r0_versions WHERE id='${vendor.id}'`), '2');
  assert.equal(fixture(`SELECT count(*) FROM r0_events WHERE detail::text LIKE '%${replacement}%' OR detail::text LIKE '%TEST-123456789%'`), '0');
  console.log('SITE_BANK=PASS previous-retained=1 missing-flow=403 self=403 versions=2 masked-history=2 export=masked unprivileged=403 plaintext-events=0 request=' + change.id);
}

export async function sameNames({ call, fixture, maker, peer, alias, view, primary, secondary, A, B }) {
  const browser = await chromium.launch();
  const ids = [];
  try {
    const orgs = [await view(maker), await view(peer)];
    const restricted = await view(alias);
    for (const [i, actor] of [maker, peer].entries()) {
      const host = [primary, secondary][i];
      const ctx = await browser.newContext({ viewport: { width: 1366, height: 950 } });
      try {
        const [name, value] = actor.cookie.split('=');
        await ctx.addCookies([{ name, value, url: host, httpOnly: true }]);
        const page = await ctx.newPage();
        page.setDefaultTimeout(8000);
        await page.goto(host);
        for (const [kind, label, match] of [['project', '项目档案', '同名项目'], ['customer', '客户', '同名客户']]) {
          const choose = (row) => row.kind === kind && row.data.name === match;
          const rows = orgs[i].items.filter(choose);
          assert.equal(rows.length, 1);
          const own = rows[0], other = orgs[1-i].items.find(choose);
          assert.equal(own.company, [A, B][i]);
          assert.notEqual(own.id, other.id);
          ids.push(own.id);
          const source = kind === 'project' ? 'biz_projects' : 'r0_records';
          assert.equal(fixture(`SELECT code FROM ${source} WHERE id='${own.id}' AND company='${own.company}'`), own.code);
          assert.ok(orgs[i].trend.some(t => t.id === own.id && t.version === own.version));
          assert.ok(!orgs[i].trend.some(t => t.id === other.id));
          if (i === 0 && kind === 'customer') assert.equal(restricted.items.find(r => r.id === own.id).data.credit, '••••');
          await page.locator('nav').getByRole('button', { name: label, exact: true }).click();
          await page.getByLabel('搜索', { exact: true }).fill(match);
          const visible = page.locator('.line').filter({ hasText: match });
          await visible.first().waitFor();
          assert.equal(await visible.count(), 1);
          const text = await visible.innerText();
          assert.ok(text.includes(own.code) && !text.includes(other.code));
          const selection = await call(actor, 'export', { kind, selection: [own.id] });
          const download = await call(actor, 'download', { id: selection.id }, 200, host);
          assert.deepEqual(download.rows.map(r => r.id), [own.id]);
          await call(actor, 'export', { kind, selection: [own.id, other.id] }, 403, host);
          await call(actor, 'history', { id: other.id }, 403, host);
        }
      } finally {
        await ctx.close();
      }
    }
  } finally {
    await browser.close();
  }
  assert.equal(new Set(ids).size, 4);
  console.log('SITE_NAMES=PASS orgs=2 projects=2 customers=2 search=4 trends=4 exports=4 credit=masked mixed=403 ids=' + ids.join('/'));
}
