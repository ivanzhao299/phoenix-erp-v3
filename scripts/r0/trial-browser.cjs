// Exercises the static export against the disposable fixture using two independently started API nodes.
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { TOTP } = require('../../apps/api/node_modules/otpauth');
const { chromium } = require('../../apps/web/node_modules/@playwright/test');
const { invite } = require('../../apps/api/dist/r0/core');
const { start, call, stopNodes } = require('./entry-check.cjs');

async function browserTrial({ runtime, appDb }, { company, seed, proof }, name, actions, exercise) {
  let browser, page;
  try {
    const [base, peer] = await Promise.all([start(runtime, 'trial-a'), start(runtime, 'trial-b')]);
    browser = await chromium.launch({ headless: true });
    const errors = [];
    async function signIn(login, actions, site = peer) {
      const { id, credential: ticket } = await invite(appDb.manager, login, login, login, 'MEMBER', proof);
      const set = await seed('set', { actions: 'read,' + actions }, 'ROOT');
      const role = await seed('role', { set }, 'ROOT');
      const grant = await seed(
        'grant',
        { member: id, role, scope: '*', target: '*', effect: '允许' },
        company,
      );
      const { secret } = await call(base, 'begin', { login, ticket });
      const password = randomBytes(20).toString('hex');
      const { recovery } = await call(peer, 'enroll', {
        login,
        ticket,
        password,
        otp: new TOTP({ secret }).generate(),
      });
      // Separate identity per role, with multiple tabs sharing that role's pending requests.
      const context = await browser.newContext({ viewport: { width: 1360, height: 880 } });
      const page = await context.newPage();
      page.setDefaultTimeout(12000);
      page.on('pageerror', (e) => errors.push(e.name));
      const button = (name) => page.getByRole('button', { name, exact: true });
      await page.goto(site);
      await page.getByRole('button', { name: '恢复登录' }).click();
      await page.getByLabel('登录名').fill(login);
      await page.getByLabel('密码').fill(password);
      await page.getByLabel('一次性恢复码').fill(recovery);
      await button('登录').click();
      await button(name).click();
      const submit = async (action) => {
        await page.getByLabel('办理依据').fill(proof);
        await button('确认' + action).click();
        await page
          .getByText(action + '已提交', { exact: false })
          .first()
          .waitFor();
      };
      return { page, button, submit, id, grant };
    }
    const first = await signIn('pilot-browser', actions, base);
    page = first.page;
    const { button, grant } = first;
    await exercise({ ...first, signIn });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('heading', { name, exact: true }).first().waitFor();
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
      'mobile overflow',
    );
    await appDb.query("UPDATE r0_records SET state='FROZEN' WHERE id=$1", [grant]);
    await page.reload();
    await button('退出').waitFor({ state: 'attached' });
    assert.equal(await button(name).count(), 0);
    assert.deepEqual(errors, []);
    console.log('BROWSER_PASS', name, 'nodes=2 mobile=390 revoked=hidden');
  } catch (e) {
    if (page)
      console.error(
        'BROWSER_STEP',
        e.name,
        (
          await page
            .locator('[role=alert],[role=status]')
            .allTextContents()
            .catch(() => [])
        ).map((t) => t.slice(0, 55)),
      );
    throw e;
  } finally {
    await browser?.close();
    await stopNodes();
  }
}
module.exports = { browserTrial };
