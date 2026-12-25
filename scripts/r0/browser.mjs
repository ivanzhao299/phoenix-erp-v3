import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
const { chromium } = createRequire(new URL('../../apps/web/package.json', import.meta.url))(
  '@playwright/test',
);

export async function staleTab(origin, store, viewer, document) {
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 1366, height: 850 } });
    context.setDefaultTimeout(10000);
    const page = await context.newPage();
    const switchTo = async (u) => {
      const [name, value] = u.cookie.split('=');
      await context.addCookies([{ name, value, url: origin, httpOnly: true }]);
    };
    const open = async () => {
      await switchTo(store);
      await page.goto(origin);
      await page.locator('nav').getByRole('button', { name: '生产交接' }).click();
      const row = page.locator('details.task').filter({ hasText: document.code });
      await row.locator('summary').click();
      await row.getByRole('button', { name: '库存过账', exact: true }).click();
    };
    const submit = page.getByRole('button', { name: '确认办理' });
    const login = page.getByLabel('登录名');
    await open();
    // Simulate a suspended tab missing the storage event. Its old form must still fail.
    await switchTo(viewer);
    const denial = page.waitForResponse((r) => r.url().endsWith('/command') && r.request().postDataJSON().action === 'ops');
    await submit.click();
    const rejected = await denial;
    assert.equal(rejected.status(), 401);
    assert.equal(await rejected.headerValue('cache-control'), 'no-store');
    await login.waitFor();
    assert.equal(await page.getByText(document.code).count(), 0);
    const inspectCache = async () => {
      const cache = await page.evaluate(async () => ({
        persisted: JSON.stringify([localStorage, sessionStorage]),
        caches: await caches.keys(),
        workers: (await navigator.serviceWorker.getRegistrations()).length,
      }));
      assert.deepEqual(cache.caches, []);
      assert.equal(cache.workers, 0);
      for (const value of [document.code, document.id, store.login, store.sid, viewer.login, viewer.sid]) {
        assert.ok(value && !cache.persisted.includes(value), 'session or business detail persisted');
      }
    };
    await inspectCache();
    const oldRequest = rejected.request().postDataJSON().key;
    const seedIntent = id => page.evaluate(([account, value]) => new Promise((resolve, reject) => {
      const open = indexedDB.open('phoenix-pilot-intents', 1);
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction('pending', 'readwrite');
        const pending = tx.objectStore('pending');
        if (value) pending.put(value, 'pilot-request-' + account);
        else pending.delete('pilot-request-' + account);
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
        db.close();
      };
    }), [store.id, id]);
    await seedIntent(oldRequest);
    const check = page.waitForResponse(r => r.url().endsWith('/command') && r.request().postDataJSON().action === 'opsBoard');
    await page.reload();
    await page.locator('nav').getByRole('button', { name: '生产交接' }).click();
    const loaded = await check;
    assert.equal(loaded.status(), 200);
    assert.equal(await loaded.headerValue('cache-control'), 'no-store');
    await page.locator('details.task').filter({ hasText: document.code }).first().waitFor();
    assert.equal(await page.getByRole('button', { name: '查回执' }).count(), 0);
    assert.equal(await submit.count(), 0);
    assert.ok(!(await page.locator('body').innerText()).includes(oldRequest));
    await inspectCache();
    await seedIntent(null);

    // Finish the viewer's requests before replacing its cookie for the logout scenario.
    await page.goto('about:blank');
    // A genuine logout in a sibling tab must also discard the already-rendered form.
    await open();
    await switchTo(viewer);
    const peer = await context.newPage();
    await peer.goto(origin);
    await peer.getByRole('button', { name: '退出', exact: true }).click();
    await peer.getByLabel('登录名').waitFor();
    await login.waitFor();
    assert.equal(await submit.count(), 0);
    await peer.close();
    await inspectCache();
    console.log('T16_CACHE=PASS no-store=200/401 workers=0 cache=0 previous-request=hidden logout=cleared');

    // Drop a POST before delivery and check both choices of the missing receipt prompt.
    await open();
    let delayed;
    await page.route('**/api/r0/command', (route) => {
      const body = route.request().postDataJSON();
      if (body.action === 'ops') {
        delayed = body;
        return route.abort('connectionreset');
      }
      return route.continue();
    });
    await submit.click();
    const lookup = page.getByRole('button', { name: '查回执' });
    page.once('dialog', (dialog) => dialog.dismiss());
    await lookup.click();
    await page.getByText('尚未确认，已保留请求号').waitFor();
    assert.ok(await submit.isDisabled());
    page.once('dialog', (dialog) => dialog.accept());
    await lookup.click();
    await page.getByText('原请求已作废，可重新办理').waitFor();
    assert.equal(await lookup.count(), 0);
    assert.equal(delayed.id, document.id);
    assert.equal(delayed.op, 'post');
    return delayed;
  } finally {
    await browser.close();
  }
}

// Drop exactly the first upload response after the server has committed it.
export async function lostOpeningUpload(origin, actor, location, proof, pixel, verifyPending) {
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  const profile = await mkdtemp(join(tmpdir(), 'phoenix-r0-upload-'));
  const launch = () => chromium.launchPersistentContext(profile, { viewport: { width: 390, height: 844 } });
  let context = await launch();
  try {
    const [name, value] = actor.cookie.split('=');
    const uploads = [], commands = [];
    async function prepare() {
      await context.addCookies([{ name, value, url: origin, httpOnly: true }]);
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      await page.route('**/*', async route => {
        const req = route.request(), url = new URL(req.url());
        if (url.origin !== origin) return route.abort();
        if (url.pathname === '/api/r0/command' && req.method() === 'POST') {
          const body = req.postDataJSON();
          if (body.action === 'ops') commands.push(body);
          if (body.action === 'upload') {
            const response = await route.fetch();
            if (!response.ok()) return route.fulfill({response});
            uploads.push({ body, id: (await response.json()).id });
            if (uploads.length === 1) return route.abort('connectionreset');
            return route.fulfill({response});
          }
        }
        return route.continue();
      });
      return page;
    }
    let page = await prepare();
    async function openAndSend() {
      await page.goto(origin);
      await page.getByLabel('展开导航').click();
      await page.locator('nav').getByRole('button', { name: '库存与质检' }).click();
      await page.getByRole('button', {name:'库存实盘', exact:true}).click();
      await page.locator('select[name=location]').selectOption(location);
      await page.locator('input[name=qty]').fill('0');
      await page.locator('input[name=proof]').fill(proof);
      await page.locator('input[name=file]').setInputFiles({
        name: 'inventory.png', mimeType: 'image/png', buffer:Buffer.from(pixel,'base64'),
      });
      await page.getByRole('button',{name:'确认办理'}).click();
    }
    await openAndSend();
    await page.getByText(/附件响应未确认/).waitFor();
    assert.equal(uploads.length,1);
    assert.equal(commands.length,0);
    await verifyPending(uploads[0]);
    const cdp = await context.newCDPSession(page);
    const closed = context.waitForEvent('close', { timeout: 15000 });
    void cdp.send('Browser.crash').catch(() => {});
    await closed;
    context = await launch();
    page = await prepare();
    const done = page.waitForResponse(r => r.url().endsWith('/command') && r.request().postDataJSON().action === 'ops');
    await openAndSend();
    const response = await done;
    assert.equal(response.status(),200);
    assert.equal(uploads.length,2);
    assert.equal(uploads[0].id, uploads[1].id);
    assert.equal(uploads[0].body.key, uploads[1].body.key);
    assert.equal(commands.length,1);
    assert.notEqual(commands[0].key, uploads[0].body.key);
    assert.equal(commands[0].file, uploads[0].id);
    return { document:await response.json(), command:commands[0] };
  } finally {
    await context.close();
    await rm(profile, { recursive: true, force: true });
  }
}

export async function lostPosting(origin, store, document) {
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  const profile = await mkdtemp(join(tmpdir(), 'phoenix-r0-posting-'));
  let context = await chromium.launchPersistentContext(profile, { viewport: { width: 390, height: 844 } });
  try {
    let page = context.pages()[0] || await context.newPage();
    page.setDefaultTimeout(8000);
    const [name, value] = store.cookie.split('=');
    await page.context().addCookies([{ name, value, url: origin, httpOnly: true }]);
    const posts = [];
    let committed;
    await page.route('**/*', async (route) => {
      const req = route.request(),
        url = new URL(req.url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === '/api/r0/command' && req.method() === 'POST') {
        const body = req.postDataJSON();
        if (body.action === 'ops' && body.op === 'post') {
          posts.push(body.key);
          try {
            const response = await route.fetch({ timeout: 6000 });
            if (response.ok()) committed = await response.json();
          } catch {
            committed = null;
          }
          return route.abort('connectionreset');
        }
      }
      return route.continue();
    });
    await page.goto(origin);
    await page.getByLabel('展开导航').click();
    const navigate = () => page.locator('nav').getByRole('button', { name: '生产交接' }).click();
    await navigate();
    const row = page.locator('details.task').filter({ hasText: document.code });
    await row.locator('summary').click();
    await row.getByRole('button', { name: '库存过账', exact: true }).click();
    const submit = page.getByRole('button', { name: '确认办理' });
    const peer = await context.newPage();
    peer.setDefaultTimeout(8000);
    await peer.goto(origin);
    await peer.getByLabel('展开导航').click();
    await peer.locator('nav').getByRole('button', { name: '生产交接' }).click();
    const other = peer.locator('details.task').filter({ hasText: document.code });
    await other.locator('summary').click();
    await other.getByRole('button', { name: '库存过账', exact: true }).click();
    const writes = [];
    peer.on('request', req => {
      if (req.url().endsWith('/command') && ['upload','ops'].includes(req.postDataJSON().action)) writes.push(req);
    });
    const originalStore = await peer.evaluateHandle(() => window.indexedDB);
    await peer.evaluate(() => { Object.defineProperty(window, 'indexedDB', { value: null, configurable: true }); });
    const peerSubmit = peer.getByRole('button', { name: '确认办理' });
    await peerSubmit.click();
    await peer.locator('p.bad[role=alert]').waitFor();
    assert.equal(writes.length, 0);
    await peer.evaluate(value => { Object.defineProperty(window, 'indexedDB', { value, configurable: true }); }, originalStore);
    await originalStore.dispose();
    assert.equal(await peer.evaluate(() => typeof indexedDB.open), 'function');
    await page.context().setOffline(true);
    await page.getByText(/网络已断开/).waitFor();
    assert.ok(await submit.isDisabled());
    assert.equal(posts.length, 0);
    await page.context().setOffline(false);
    await submit.click();
    await page.locator('p.bad[role=alert]').filter({ hasNotText: '网络已断开' }).waitFor();
    assert.equal(committed?.id, document.id);
    assert.equal(committed?.stage, 'POSTED');
    assert.ok(await submit.isDisabled());
    await peerSubmit.click();
    await peer.getByText(/另一个页面有未确认的请求/).waitFor();
    assert.equal(writes.length, 0);
    await peer.getByText('请求号 ' + posts[0], { exact: false }).waitFor();
    console.log('T16_TWO_TABS=PASS storage-denied=blocked stale-tab=blocked peer-writes=0');
    const cdp = await context.newCDPSession(page);
    const crashed = page.waitForEvent('crash');
    void cdp.send('Page.crash').catch(() => {});
    await crashed;
    const controller = await context.newCDPSession(peer);
    const closed = context.waitForEvent('close', { timeout: 10000 });
    void controller.send('Browser.crash').catch(() => {});
    await closed;
    context = await chromium.launchPersistentContext(profile, { viewport: { width: 1366, height: 850 } });
    await context.addCookies([{ name, value, url: origin, httpOnly: true }]);
    page = await context.newPage();
    page.setDefaultTimeout(10000);
    page.on('request', req => {
      if (req.url().endsWith('/command') && req.postDataJSON()?.op === 'post') posts.push(req.postDataJSON().key);
    });
    await page.goto(origin);
    await navigate();
    await page.getByText('请求号 ' + posts[0], { exact: false }).waitFor();
    const lookups = [];
    await page.route('**/api/r0/command', async route => {
      const body = route.request().postDataJSON();
      if (body.action === 'opsReceipt') {
        lookups.push(body.intent);
        if (lookups.length === 1) return route.fulfill({
          status: 503, contentType: 'application/json',
          body: JSON.stringify({ error: '测试回执查询暂不可用', trace: 't16-retry' }),
        });
      }
      await route.continue();
    });
    await page.getByRole('button', { name: '查回执' }).click();
    await page.getByText(/测试回执查询暂不可用/).first().waitFor();
    await page.getByText('请求号 ' + posts[0], { exact: false }).waitFor();
    assert.equal(posts.length, 1);
    // A second interruption during receipt lookup must retain the same intent after reload.
    await context.setOffline(true);
    await page.getByText(/网络已断开/).first().waitFor();
    assert.deepEqual(lookups, [posts[0]]);
    await context.setOffline(false);
    await page.reload();
    await navigate();
    await page.getByText('请求号 ' + posts[0], { exact: false }).waitFor();
    assert.equal(posts.length, 1);
    await page.getByRole('button', { name: '查回执' }).click();
    await page.getByText('已确认回执 ' + document.code, { exact: true }).waitFor();
    await page.reload();
    await navigate();
    await page.locator('details.task').first().waitFor();
    assert.equal(await page.getByRole('button', { name: '查回执' }).count(), 0);
    assert.equal(posts.length, 1);
    assert.deepEqual(lookups, [posts[0], posts[0]]);
    console.log('T16_RECONNECT=PASS offline-after-503=1 reload=1 lookups=2 posts=1');
    console.log('T16_LOOKUP_RETRY=PASS first=503 second=confirmed same-key=1 posts=1');
    console.log('T16_RENDERER=PASS crash=1 browser-crash=1 browser-relaunch=1 recovered=1 posts=1 cleared=1');
    return posts[0];
  } finally {
    await context.close();
    await rm(profile, { recursive: true, force: true });
  }
}

async function confirmOffline(page, label) {
  const before = await page.evaluate(() => JSON.stringify(sessionStorage));
  const button = page.getByRole('button', { name: label, exact: true });
  await button.waitFor();
  assert.ok(await button.isEnabled());
  await page.context().setOffline(true);
  try {
    await page.getByText('网络已断开，已暂停提交。恢复后请先核对回执。').waitFor();
    assert.ok(await button.isDisabled());
    assert.equal(await page.evaluate(() => JSON.stringify(sessionStorage)), before);
  } finally {
    await page.context().setOffline(false);
  }
  await page.getByText('网络已断开，已暂停提交。恢复后请先核对回执。').waitFor({ state: 'hidden' });
  assert.ok(await button.isEnabled());
  console.log('T16_OFFLINE=PASS form=' + label + ' pending=unchanged online=enabled');
}

// Abort the browser response only after the real API committed. A new tab has a
// separate sessionStorage but must resolve the very same idempotency key.
async function recoverCommerce(page, origin, task, label, tab, lookup) {
  let committed, key, posts = 0;
  const submit = page.getByRole('button', { name: label, exact: true });
  const intercept = async route => {
    const req = route.request();
    const body = req.postDataJSON();
    if (body?.action !== 'ops') return route.fallback();
    posts++;
    if (body.task !== task) return route.abort('blockedbyclient');
    key = body.key;
    const response = await route.fetch({ timeout: 10000 });
    committed = { status: response.status(), result: await response.json() };
    await route.abort('connectionreset');
  };
  await page.route('**/api/r0/command', intercept);
  try {
    const saved = await page.evaluateHandle(() => window.indexedDB);
    await page.evaluate(() => { Object.defineProperty(window, 'indexedDB', { value: null, configurable: true }); });
    await submit.click();
    await page.getByText(/无法安全保存待查请求号/).first().waitFor();
    assert.equal(posts, 0);
    await page.evaluate(value => { Object.defineProperty(window, 'indexedDB', { value, configurable: true }); }, saved);
    await saved.dispose();
    await submit.click();
    await page.getByRole('button', { name: lookup, exact: true }).waitFor();
    await page.waitForFunction(() => Array.from(document.querySelectorAll('button')).some(b =>
      /查上次回执|查询上笔回执/.test(b.textContent) && !b.disabled));
    assert.equal(committed?.status, 200);
    assert.equal(committed.result.stage, task === 'lease' ? 'OPEN' : 'PENDING');
    const other = await page.context().newPage();
    other.setDefaultTimeout(9000);
    const checks = [];
    other.on('request', req => {
      if (!req.url().endsWith('/command')) return;
      const body = req.postDataJSON();
      if (body.action === 'ops') posts++;
      if (body.action === 'opsReceipt') checks.push(body.intent);
    });
    try {
      await other.goto(origin);
      await other.locator('nav').getByRole('button', { name: tab, exact: true }).click();
      await other.getByRole('button', { name: lookup, exact: true }).click();
      if (task === 'lease') await other.getByText(/仅确认了采集租约，样本尚未提交/).waitFor();
      else await other.getByText('已确认回执 ' + committed.result.code, { exact: true }).waitFor();
      assert.deepEqual(checks, [key]);
      assert.equal(posts, 1);
    } finally {
      await other.close();
    }
    await page.reload();
    await page.locator('nav').getByRole('button', { name: tab, exact: true }).click();
    await page.getByRole('button', { name: task === 'request' ? '采购申请' : task === 'lease' ? '采集或补传' : '申请补货', exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: lookup, exact: true }).count(), 0);
    console.log('T16_COMMERCE=PASS task=' + task + ' storage-denied=0 dropped=1 fresh-tab=1 posts=1 cleared=1');
  } finally {
    await page.unroute('**/api/r0/command', intercept);
  }
}

export async function browser(origin, user, reviewer, opsUsers) {
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  const instance = await chromium.launch({ headless: true });
  try {
    const shots = (process.env.R0_PROOF_DIR || 'tmp') + '/';
    const context = await instance.newContext({ viewport: { width: 1366, height: 850 } });
    const page = await context.newPage();
    const core = process.env.R0_PACKAGE === 'core';
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.name));
    await page.route('**/*', (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    );
    page.setDefaultTimeout(7000);
    await page.goto(origin);
    await page.getByText('恢复登录', { exact: true }).click();
    await page.getByLabel('登录名').fill(user.login);
    await page.getByLabel('密码', { exact: true }).fill(user.password);
    await page.getByLabel('一次性恢复码').fill(user.recovery);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.getByRole('heading', { name: '工作概览' }).waitFor();
    await page.screenshot({ path: shots + 'r0-desktop.png' });
    await page.locator('nav').getByRole('button', { name: '公司档案' }).click();
    await page.getByRole('heading', { name: '公司档案' }).waitFor();
    assert.equal(await page.locator('.line').count(), core ? 3 : 4);
    assert.equal(await page.locator('.line').filter({ hasText: '集团乙公司' }).count(), core ? 0 : 1);
    await page.getByRole('button', { name: '新建申请' }).click();
    await page.getByLabel('名称 *', { exact: true }).fill('浏览器验证');
    await page.getByLabel('时区 *').fill('Asia/Vientiane');
    await page.getByLabel('本币 *').selectOption('LAK');
    await page.getByLabel('生产切日 *').fill('21:00');
    await page.getByLabel('金额小数位 *').fill('0');
    await page.getByLabel('默认语言 *').selectOption('中文');
    await page.getByLabel('国家或地区 *').fill('LA');
    await page.getByLabel('登记标识 *').fill('R0-BROWSER');
    await page.getByLabel('申请理由 *').fill('浏览器用例');
    await page.getByRole('button', { name: '预检', exact: true }).click();
    await page.getByText(/预检通过/).waitFor();
    await page.getByRole('button', { name: '提交复核' }).click();
    await page.getByText('申请已提交，复核后生效').waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByLabel('展开导航').click();
    await page.locator('nav').getByRole('button', { name: '申请与复核' }).click();
    await page.getByText('浏览器验证', { exact: true }).first().waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await page.screenshot({ path: shots + 'r0-mobile.png' });
    await page.getByLabel('退出', { exact: true }).click();
    await page.getByRole('heading', { name: '登录工作台' }).waitFor();
    await page.setViewportSize({ width: 1366, height: 850 });
    await page.getByText('恢复登录', { exact: true }).click();
    await page.getByLabel('登录名').fill(reviewer.login);
    await page.getByLabel('密码', { exact: true }).fill(reviewer.password);
    await page.getByLabel('一次性恢复码').fill(reviewer.recovery);
    // Login is followed by a separate session-scoped view request. Diagnose each step without logging headers.
    const expectAction = (action) =>
      page.waitForResponse(
        (res) =>
          res.url() === origin + '/api/r0/command' &&
          res.request().method() === 'POST' &&
          res.request().postDataJSON().action === action,
        { timeout: 30000 },
      );
    const beforeLogin = Date.now();
    const [loginReply, viewReply] = await Promise.all([
      expectAction('login'),
      expectAction('view'),
      page.getByRole('button', { name: '登录', exact: true }).click(),
    ]);
    assert.equal(loginReply.status(), 200);
    assert.equal(viewReply.status(), 200);
    const reviewerView = await viewReply.json();
    assert.ok(reviewerView.kinds.sku);
    const responseMs = Date.now() - beforeLogin;
    console.log('R0_REVIEWER_VIEW_MS=' + responseMs);
    assert.ok(responseMs <= 7000, 'reviewer login and catalog exceeded the original browser budget');
    await page.getByRole('heading', { name: '工作概览' }).waitFor();
    await page.locator('nav').getByRole('button', { name: 'SKU 档案' }).click();
    await page.getByRole('heading', { name: 'SKU 档案' }).waitFor();
    assert.equal(await page.locator('.line').count(), 4);
    assert.equal(await page.getByRole('button', { name: '新建申请' }).count(), 0);
    await page.getByLabel('搜索').fill('原料蛋');
    assert.equal(await page.locator('.line').count(), 2);
    await page.getByRole('button', { name: '详情与版本' }).first().click();
    await page
      .getByText(/版本 1 · 已启用/)
      .first()
      .waitFor();
    await page.screenshot({ path: shots + 'r0-master.png' });
    await page.getByRole('button', { name: '关闭', exact: true }).last().click();
    await page.getByLabel('退出', { exact: true }).click();
    await page.getByRole('heading', { name: '登录工作台' }).waitFor();
    const operator = opsUsers.store;
    await page.getByText('恢复登录', { exact: true }).click();
    await page.getByLabel('登录名').fill(operator.login);
    await page.getByLabel('密码', { exact: true }).fill(operator.password);
    await page.getByLabel('一次性恢复码').fill(operator.recovery);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.locator('nav').getByRole('button', { name: '库存与质检' }).click();
    await page.getByText('1280', { exact: true }).waitFor();
    await page.getByText('1190', { exact: true }).waitFor();
    await page.getByText('90', { exact: true }).waitFor();
    await page.screenshot({ path: shots + 'r1-inventory.png' });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByText(/出入库流水 ·/).click();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await page.screenshot({ path: shots + 'r1-ledger.png', fullPage: true });
    await page.getByLabel('展开导航').click();
    await page.locator('nav').getByRole('button', { name: '生产交接' }).click();
    await page.getByText(/交接与冲销 ·/).waitFor();
    await page.getByLabel('展开导航').click();
    await page.locator('nav').getByRole('button', { name: '养殖与报产' }).click();
    await page.getByText('已报', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await page.screenshot({ path: shots + 'r1-production.png' });
    console.log('R1_BROWSER=PASS stock=1280 desktop+mobile');
    await page.getByLabel('退出', { exact: true }).click();
    await page.getByRole('heading', { name: '登录工作台' }).waitFor();
    const trader = opsUsers.trade.a;
    await page.getByText('恢复登录', { exact: true }).click();
    await page.getByLabel('登录名').fill(trader.login);
    await page.getByLabel('密码', { exact: true }).fill(trader.password);
    await page.getByLabel('一次性恢复码').fill(trader.recovery);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.getByLabel('展开导航').click();
    await page.locator('nav').getByRole('button', { name: '财务结算中心' }).click();

    await page.getByText(core ? '240.00' : '664.00', { exact: true }).waitFor();
    await page.getByText(core ? '98.53' : '98.14', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await page.screenshot({ path: shots + 'r2-cash.png' });
    if (core) {
      await page.getByRole('button', { name: '申请收付', exact: true }).click();
      const lines = page.locator('input[name^="allocate-"]');
      assert.equal(await lines.count(), 3);
      await page.getByLabel('结算账户').selectOption({ index: 1 });
      await page.getByLabel('本币金额', { exact: true }).fill('60');
      const payables = page
        .locator('label')
        .filter({ hasText: /合格验收/ })
        .locator('input[name^="allocate-"]');
      assert.equal(await payables.count(), 2);
      for (const label of await payables.all()) {
        const title = await label.locator('..').innerText();
        await label.fill(title.includes('20.00') ? '20' : '40');
      }
      await page.getByLabel('业务说明及核验依据').fill('跨两张债项核销');
      await confirmOffline(page, '确认申请收付');
      await page.screenshot({ path: shots + 'r2-split.png', fullPage: true });
      await page.getByRole('button', { name: '确认申请收付' }).click();
      await page.locator('p[role=status]').filter({ hasText: '待复核' }).first().waitFor();
      console.log('R2_BROWSER_SPLIT=PASS total=60 pending=1');
    }
    await page.setViewportSize({ width: 1366, height: 850 });
    const liveLot = opsUsers.trade.liveLot;
    if (core) {
      assert.ok(liveLot?.code);
      await page.locator('nav').getByRole('button', { name: '库存与质检' }).click();
      const rows = page.locator('div.line').filter({ hasText: liveLot.code + ' /' });
      await rows.nth(4).waitFor();
      assert.equal(await rows.count(), 5);
      for (const [state, qty] of [['已冻结',4],['已放行',20],['破损',2],['待检',2],['已预留',10]]) {
        assert.match(await rows.filter({ hasText: state }).locator('strong').innerText(), new RegExp('· ' + qty + ' 枚'));
      }
    }
    await page.locator('nav').getByRole('button', { name: '销售履约' }).click();
    if (core) {
      await page.getByRole('button', { name: '整包预留', exact: true }).click();
      const option = page.locator('select[name="lot"] option[value="' + liveLot.lot + '|' + liveLot.location + '"]');
      assert.equal(await option.count(), 1);
      assert.match(await option.textContent(), / · 20枚 · /);
      assert.deepEqual(await page.locator('select[name="lot"] option').evaluateAll((rows, id) =>
        rows.filter(r => r.value.startsWith(id + '|')).map(r => r.value), liveLot.lot),
        [liveLot.lot + '|' + liveLot.location]);
      console.log('W06_BROWSER=PASS five-labels=5 quantities=5 selectable=20');
    }
    await page
      .getByText(/配送签收 · OP-/)
      .first()
      .waitFor();
    await page.screenshot({ path: shots + 'r2-sale.png' });
    await page.locator('nav').getByRole('button', { name: '采购管理' }).click();
    await page.getByRole('button', { name: '采购申请', exact: true }).click();
    const offer = opsUsers.trade.offer;
    for (const [field, selected] of [['所属项目', offer?.project], ['饲料 SKU', offer?.feed]]) {
      const selector = page.getByLabel(field);
      if (core) {
        const options = await selector.locator('option').evaluateAll(list => list.map(option => option.value).filter(Boolean));
        if (field === '所属项目') {
          for (const denied of [offer.foreignProject, offer.blockedProject]) {
            assert.ok(denied && denied !== selected);
            assert.equal(await selector.locator('option[value="' + denied + '"]').count(), 0);
          }
        }
        assert.deepEqual(options, [selected]);
        await selector.selectOption(selected);
      } else await selector.selectOption({ index: 1 });
    }
    await page.getByLabel('申请数量').fill('1');
    if (core) {
      const history = page.waitForRequest(r => r.url().endsWith('/command') && r.postDataJSON().action === 'history');
      await page.getByRole('button', { name: '查看项目档案' }).click();
      assert.equal((await history).postDataJSON().id, offer.project);
      const panel = page.locator('aside.shade');
      await panel.getByRole('heading', { name: '养殖项目' }).waitFor();
      await panel.getByRole('button', { name: '关闭', exact: true }).click();
      assert.equal(await page.getByLabel('申请数量').inputValue(), '1');
      assert.equal(await page.getByLabel('所属项目').inputValue(), offer.project);
      console.log('SITE_PO_HISTORY=PASS exact-project=1 draft=preserved');
    }
    await page.getByLabel('业务说明及核验依据').fill('浏览器申请核对');
    const orderRequest = page.waitForRequest(r => r.url().endsWith('/command') && r.postDataJSON()?.task === 'request');
    if (core) await recoverCommerce(page, origin, 'request', '确认采购申请', '采购管理', '查上次回执');
    else await page.getByRole('button', { name: '确认采购申请' }).click();
    const request = (await orderRequest).postDataJSON();
    if (core) {
      assert.deepEqual([request.project, request.sku], [offer.project, offer.feed]);
      console.log('SITE_PO_SELECTOR=PASS projects=1 feeds=1 frozen=0 foreign=0 project=' + request.project + ' sku=' + request.sku);
    }
    if (!core) await page
      .getByRole('status')
      .getByText(/待复核/)
      .or(page.locator('p[role=status]').filter({ hasText: '待复核' }))
      .first()
      .waitFor();
    console.log('R2_BROWSER=PASS finance+sales+request');
    if (core) {
      assert.equal(
        await page
          .locator('nav')
          .getByText(
            /门店与收银|费用与报销|环境监测|跨公司与多币种|好业财三方核对|股东权益与资本流|经营分析与 BI/,
          )
          .count(),
        0,
      );
      assert.deepEqual(errors, []);
      console.log('R2_ONLY_BROWSER=PASS');
      return;
    }
    for (const [tab, marker, shot] of [
      ['门店与收银', '可售（枚）', 'pos'],
      ['费用与报销', '登记费用', 'money'],
      ['环境监测', '有效样本 12', 'monitor'],
      ['跨公司与多币种', '外币账户与未结原单', 'fx'],
      ['好业财三方核对', '客户期末余额', 'check'],
      ['股东权益与资本流', '项目权益', 'capital'],
      ['经营分析与 BI', '签收净收入', 'bi'],
    ]) {
      await page.locator('nav').getByRole('button', { name: tab, exact: true }).click();
      await page.getByText(marker, { exact: true }).first().waitFor();
      if (shot === 'pos') {
        await page.getByText(/TEST-DESK-1/).waitFor();
        await page.getByRole('button', { name: '开班', exact: true }).click();
        await page.getByLabel('期初备用金').fill('116');
        await page.getByLabel('操作说明与核验依据').fill('浏览器试开班');
        await page.getByRole('button', { name: '确认开班', exact: true }).click();
        await page.getByText(/TEST-DESK-1.*在班/).waitFor();
        await page.getByRole('button', { name: '申请补货', exact: true }).click();
        await page.locator('select[name="sku"]').selectOption({ index: 1 });
        await page.locator('input[name="qty"]').fill('100');
        await page.locator('input[name="date"]').fill(new Date(Date.now() + 86400000).toISOString().slice(0,10));
        await page.locator('input[name="external"]').fill('RECEIPT-STORE');
        await page.locator('input[name="proof"]').first().fill('门店补货回执查回');
        await recoverCommerce(page, origin, 'restock', '确认申请补货', tab, '查询上笔回执');
        await page.getByRole('button', { name: '开票暂占' }).click();
        await page.getByLabel('已核准价目').selectOption({ index: 1 });
        await page.getByLabel('可用批次及库位').selectOption({ index: 1 });
        await page.context().setOffline(true);
        await page.getByText('离线 · 暂停提交').waitFor();
        assert.ok(await page.getByRole('button', { name: '确认开票暂占' }).isDisabled());
        await page.context().setOffline(false);
        await page.getByText('在线', { exact: true }).first().waitFor();
      }
      if (shot === 'money') {
        await page.getByRole('button', { name: '登记费用' }).click();
        await page.getByLabel('核算项目').selectOption({ index: 1 });
        await page.getByLabel('收款供应商').selectOption({ index: 1 });
      }
      if (shot === 'monitor') {
        await page.getByText('小时统计（UTC）与质量记录').first().click();
        await page
          .getByText(/有效 12 · 缺失 0/)
          .first()
          .waitFor();
        await page.getByRole('button', { name: '采集或补传', exact: true }).click();
        await page.locator('select[name="sensor"]').selectOption({ index: 1 });
        await page.locator('textarea[name="samples"]').fill('[{"value":25}]');
        await page.getByLabel('操作说明与核验依据', { exact: true }).fill('核对采集租约丢响应');
        await recoverCommerce(page, origin, 'lease', '确认采集或补传', tab, '查询上笔回执');
      }
      if (shot === 'capital') {
        await page
          .getByText(/可退 55.00/)
          .first()
          .waitFor();
        await page.getByRole('button', { name: '实缴到账', exact: true }).click();
        await page.getByLabel('实际付款股东').selectOption({ index: 1 });
        await page.getByRole('button', { name: '增加分配行' }).click();
        assert.equal(await page.locator('select[name="lineProject"]').count(), 2);
        await confirmOffline(page, '确认实缴到账');
      }
      if (shot === 'bi') {
        await page.getByText('150.14', { exact: true }).first().waitFor();
        await page.getByText('102.14', { exact: true }).first().waitFor();
        await page.getByText('分录与原单', { exact: true }).click();
        await page.getByLabel('按原单或往来对象筛选').fill('不存在的单号');
        await page.getByText('未匹配到分录').waitFor();
        await page.getByLabel('按原单或往来对象筛选').fill('');
      }
      if (shot === 'fx') {
        await page.getByRole('button', { name: '登记直接报价', exact: true }).click();
        await page.getByLabel('外币及精度').selectOption({ index: 1 });
        await page.getByLabel('报价用途').selectOption('交易');
        await confirmOffline(page, '确认登记直接报价');
      }
      if (shot === 'check') {
        await page.getByText('118.00', { exact: true }).first().waitFor();
        await page.getByText('40.00', { exact: true }).first().waitFor();
      }
      if (['bi', 'capital'].includes(shot))
        await page.getByRole('heading', { name: tab, exact: true }).scrollIntoViewIfNeeded();
      await page.screenshot({ path: shots + 'r3-' + shot + '.png' });
      await page.setViewportSize({ width: 390, height: 844 });
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        true,
        tab,
      );
      await page.screenshot({ path: shots + 'r3-' + shot + '-mobile.png' });
      await page.setViewportSize({ width: 1366, height: 850 });
      if (shot === 'pos') {
        await page.getByLabel('数量（枚，按整包）').fill('2');
        await page.getByLabel('实收现金').fill('4');
        await page.getByLabel('业务或回执编号').fill('UI-TRY-2');
        await page.getByLabel('操作说明与核验依据').fill('浏览器暂占演练');
        await page.getByRole('button', { name: '确认开票暂占' }).click();
        await page.locator('.metrics').getByText('78', { exact: true }).waitFor();
        await page.getByRole('button', { name: '撤销原票' }).click();
        await page.getByLabel('原始记录').selectOption({ index: 1 });
        await page.getByLabel('操作说明与核验依据').fill('现金未收，释放暂占');
        await page.getByRole('button', { name: '确认撤销原票' }).click();
        await page.locator('.metrics').getByText('80', { exact: true }).waitFor();
      }
    }
    assert.deepEqual(errors, []);
    console.log('R3_BROWSER=PASS POS+offline+expense+monitor+fx+check+capital+bi desktop+mobile');
    console.log('R0_BROWSER=PASS desktop+mobile');
  } finally {
    await instance.close();
  }
}
