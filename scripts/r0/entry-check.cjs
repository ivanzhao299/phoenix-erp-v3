// Requires build:api, the r0 static export and a locally installed Playwright Chromium.
const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { resolve } = require('node:path');
const { createInterface } = require('node:readline');
const { TOTP } = require('../../apps/api/node_modules/otpauth');
const { chromium } = require('../../apps/web/node_modules/@playwright/test');
const { withDatabase } = require('./access-check.cjs');
const children = [];
let step = 'boot';
async function start(runtime, name) {
  const proc = spawn(process.execPath, [resolve(__dirname, '../../apps/api/dist/r0/main.js')], {
    env: { ...runtime, R0_NODE: name, R0_ORIGIN: 'http://127.0.0.1:0' },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  children.push(proc);
  return new Promise((ok, fail) => {
    const timer = setTimeout(() => fail(new Error('timeout')), 20000);
    proc.once('exit', () => {
      clearTimeout(timer);
      fail(new Error('startup'));
    });
    const lines = createInterface({ input: proc.stdout });
    lines.on('line', (line) => {
      if (/^R0_BOUND=http:\/\/127\.0\.0\.1:\d+$/.test(line)) {
        clearTimeout(timer);
        ok(line.split('=')[1]);
      }
    });
  });
}
async function call(base, action, body = {}, auth = {}, expected = 200) {
  const headers = { 'content-type': 'application/json', origin: auth.origin || base, 'x-r0-client': '1' };
  if (auth.cookie) headers.cookie = auth.cookie;
  if (auth.sid) headers['x-r0-session'] = auth.sid;
  const response = await fetch(base + '/api/r0/command', {
    method: 'POST',
    headers,
    body: JSON.stringify({ action, key: randomUUID(), ...body }),
  });
  assert.equal(response.status, expected);
  const data = await response.json();
  assert.equal(data.trace, response.headers.get('x-request-id'));
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return data;
}
async function exercise({ runtime, args, appDb }) {
  let browser;
  try {
    const [base, other] = await Promise.all([start(runtime, 'one'), start(runtime, 'two')]);
    for (const url of [base, other]) assert.equal((await fetch(url + '/api/r0/ready')).status, 200);
    await call(base, 'view', {}, {}, 401);
    await call(base, 'view', {}, { origin: 'https://invalid.example' }, 403);
    async function enroll(office) {
      const login = args['R0_' + office + '_LOGIN'],
        ticket = args['R0_' + office + '_INVITE'];
      const { secret } = await call(base, 'begin', { login, ticket });
      const password = randomBytes(20).toString('hex');
      const otp = new TOTP({ secret }).generate();
      const { recovery } = await call(other, 'enroll', { login, ticket, password, otp });
      return { login, password, recovery };
    }
    step = 'enroll';
    const one = await enroll('CONFIG'),
      two = await enroll('CONTROL');
    step = 'chromium';
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    context.setDefaultTimeout(9000);
    const [a, b] = await Promise.all([context.newPage(), context.newPage()]);
    async function visit(tab) {
      await tab.goto(base);
      await tab.getByRole('heading', { name: '登录工作台' }).waitFor();
      await tab.waitForLoadState('networkidle');
    }
    await Promise.all([visit(a), visit(b)]);
    async function sign(tab, user) {
      await tab.getByRole('button', { name: '恢复登录' }).click();
      await tab.getByLabel('登录名').fill(user.login);
      await tab.getByLabel('密码').fill(user.password);
      await tab.getByLabel('一次性恢复码').fill(user.recovery);
      await tab.getByRole('button', { name: '登录', exact: true }).click();
      await tab.getByRole('heading', { name: '工作概览' }).waitFor();
      const [cookie] = (await context.cookies()).filter((c) => c.name === 'r0');
      assert.ok(cookie.httpOnly && cookie.sameSite === 'Strict');
      const auth = { cookie: cookie.name + '=' + cookie.value };
      const { me } = await call(other, 'view', {}, auth);
      assert.equal(me.login, user.login);
      return { ...auth, sid: me.sid };
    }
    step = 'first login';
    const config = await sign(a, one);
    assert.equal(await a.getByText('经营作业').count(), 0);
    const company = {
      kind: 'company',
      data: {
        name: '入口验证',
        region: 'LA',
        registration: 'browser',
        timezone: 'Asia/Vientiane',
        cutoff: '21:00',
        digits: '0',
        language: '中文',
        currency: 'LAK',
      },
    };
    step = 'offline and reconnect';
    const refresh = a.getByRole('button', { name: '刷新', exact: true });
    await context.setOffline(true);
    await a.waitForFunction(() => !navigator.onLine);
    await refresh.click();
    await a.getByText('网络已断开，已暂停提交').waitFor();
    await context.setOffline(false);
    await a.waitForFunction(() => navigator.onLine);
    await refresh.click();
    await a.getByText('已刷新', { exact: true }).waitFor();
    const body = { key: randomUUID(), reason: 'entry', entries: [company] };
    step = 'submit';
    // Drop the response only after the API has committed. Recover from the other node.
    const endpoint = base + '/api/r0/command';
    let committed = false;
    await a.route(
      endpoint,
      async (route) => {
        const response = await route.fetch();
        committed = response.status() === 200;
        await route.abort('connectionfailed');
      },
      { times: 1 },
    );
    const lost = await a.evaluate(
      async ({ sid, body }) => {
        try {
          await fetch('/api/r0/command', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-r0-client': '1', 'x-r0-session': sid },
            body: JSON.stringify({ action: 'submit', ...body }),
          });
          return false;
        } catch {
          return true;
        }
      },
      { sid: config.sid, body },
    );
    assert.ok(lost && committed);
    const { id } = await call(other, 'submit', body, config);
    const recovered = await call(base, 'view', {}, config);
    assert.deepEqual(
      recovered.requests.map((r) => r.id),
      [id],
    );
    assert.equal((await appDb.query('SELECT uid FROM r0_receipts WHERE idem=$1', [body.key])).length, 1);
    await call(base, 'approve', { id, reason: 'self' }, config, 403);
    step = 'switch';
    const control = await sign(b, two);
    await a.getByRole('heading', { name: '登录工作台' }).waitFor();
    assert.equal(await a.getByRole('heading', { name: '工作概览' }).count(), 0);
    step = 'reject previous session and stale form';
    const before = async () =>
      (
        await appDb.query(
          'SELECT (SELECT count(*) FROM r0_requests) AS requests,(SELECT count(*) FROM r0_versions) AS versions,(SELECT count(*) FROM r0_receipts) AS receipts',
        )
      )[0];
    const snapshot = await before();
    const current = await call(other, 'view', {}, control);
    assert.equal(current.me.login, two.login);
    const activity = async () =>
      (await appDb.query('SELECT seen::text FROM r0_sessions WHERE id=$1', [control.sid]))[0].seen;
    const previousActivity = await activity();
    const denied = await call(other, 'view', {}, config, 401);
    const stale = await call(base, 'approve', { id, reason: 'stale' }, { ...control, sid: config.sid }, 401);
    assert.equal(new Set([current.trace, denied.trace, stale.trace]).size, 3);
    assert.deepEqual(await before(), snapshot);
    assert.equal(await activity(), previousActivity);
    assert.equal(
      (
        await appDb.query(
          "SELECT trace FROM r0_events WHERE trace=ANY($1::uuid[]) AND outcome='DENIED' AND detail->>'status'='401'",
          [[denied.trace, stale.trace]],
        )
      ).length,
      2,
    );
    step = 'approve';
    assert.equal((await call(other, 'approve', { id, reason: 'verified' }, control)).stage, 'APPROVED');
    assert.equal((await before()).versions, '1');
    await b.reload();
    await b.getByRole('heading', { name: '工作概览' }).waitFor();
    await b.getByRole('button', { name: '退出', exact: true }).click();
    await b.getByRole('heading', { name: '登录工作台' }).waitFor();
    await call(other, 'view', {}, control, 401);
    console.log(
      'PASS PG18 + two Nest nodes + Chromium, same-origin, offline, lost response retry, dual approval, switch, previous session and stale tab 401, no stray writes, logout',
    );
  } finally {
    await browser?.close();
    await Promise.all(
      children.map(async (p) => {
        if (p.exitCode === null && p.signalCode === null) {
          const exited = once(p, 'exit');
          p.kill('SIGTERM');
          await exited;
        }
      }),
    );
  }
}
withDatabase(exercise).catch((e) => {
  console.error(
    'ENTRY_HOLD',
    step,
    e.name,
    e.code || '',
    String(e.stack)
      .split('\n')
      .find((l) => l.includes('entry-check.cjs')),
  );
  process.exitCode = 1;
});
