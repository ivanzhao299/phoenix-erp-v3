import assert from 'node:assert/strict';
import { expect, test } from '@playwright/test';

const production = 'https://erp.eggslao.com';
const date = '2026-12-04';
const farms = [
  { code: 'LPH_MENGSAI', label: '孟赛', profile: 'egg-daily-mengsai' },
  { code: 'FARM-DP', label: '东鹏', profile: 'egg-daily-dongpeng' },
];

// This public CI job publishes neither production captures nor auth traces.
test.use({ trace: 'off', screenshot: 'off', video: 'off' });

async function jsonEvidence(response: { json: () => Promise<unknown> }, label: string) {
  try { return await response.json(); }
  catch { throw new Error(`${label}: expected JSON response`); }
}

test.describe('production egg daily print', () => {
  for (const farm of farms) {
    test(`${farm.label} prints the live report and hides expanded details`, async ({ page }) => {
      test.skip(process.env.PLAYWRIGHT_BASE_URL !== production, 'Use the scoped production print audit workflow.');
      const credentials = process.env.ROLE_SMOKE_CREDENTIALS_JSON;
      assert(credentials, 'No scoped role audit account is configured.');
      test.setTimeout(90_000);
      let profiles: Array<{ profile: string; username: string; password: string }>;
      try { profiles = JSON.parse(credentials).profiles ?? []; }
      catch { throw new Error('Configured audit account list is invalid.'); }
      const candidate = profiles.find((p) => p.profile === farm.profile) ?? profiles.find((p) => p.profile === 'warehouse');
      assert(candidate, 'No configured warehouse audit account is available.');
      const auth = await fetch(`${production}/api/auth/login`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: candidate.username, password: candidate.password }),
      });
      assert(auth.ok, 'The scoped audit login was rejected.');
      const { token, user_info: profile } = await jsonEvidence(auth, 'Scoped login') as {
        token: string; user_info: { permissions: string[]; role: string; roles?: string[] };
      };
      assert(typeof token === 'string' && Array.isArray(profile?.permissions), 'Expected a normal authenticated session.');
      let claims: { role?: string; roles?: string[]; permissions?: string[] };
      try { claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')); }
      catch { throw new Error('Expected a signed session with readable role claims.'); }
      assert(![...profile.permissions, ...(claims.permissions ?? [])].includes('*') &&
        ![profile.role, ...(profile.roles ?? []), claims.role, ...(claims.roles ?? [])].includes('ROLE_ADMIN'),
        'Production browser acceptance requires a restricted audit account.');
      const optionsResponse = await fetch(`${production}/api/inventory/egg-daily/options`, {
        headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(15_000),
      });
      assert(optionsResponse.ok, 'The audit account could not access the report options.');
      const optionsBody = await jsonEvidence(optionsResponse, 'Farm options') as { data?: { data?: { farms?: { code: string }[] }; farms?: { code: string }[] } };
      const visible = optionsBody?.data?.data?.farms ?? optionsBody?.data?.farms;
      assert(Array.isArray(visible), 'Expected farm options from the deployed API.');
      assert(!farms.every((f) => visible.some((v: { code: string }) => v.code === f.code)),
        'A single farm audit account must not see both farms.');
      assert(visible.some((v: { code: string }) => v.code === farm.code), 'No configured browser account covers this farm.');

      let stage = 'secure browser setup';
      try {
        await page.context().route('**/*', async (route) => {
          const request = route.request();
          const url = new URL(request.url());
          if (url.origin !== production || !['GET', 'HEAD'].includes(request.method()) ||
            (url.pathname.startsWith('/api/') && !/^\/api\/inventory\/egg-daily(?:\/options|\/attribution)?$/.test(url.pathname))) {
            await route.abort();
            return;
          }
          await route.continue();
        });
        await page.context().addCookies([{
          name: 'phoenix_access_token', value: token, url: production, httpOnly: true, secure: true,
        }]);
        await page.addInitScript(({ origin, authToken, authUser }) => {
          if (location.origin !== origin) return;
          sessionStorage.setItem('phoenix_session_version', 'v6');
          sessionStorage.setItem('phoenix_token', authToken);
          sessionStorage.setItem('phoenix_user', JSON.stringify(authUser));
          localStorage.setItem('phoenix_lang', 'zh');
        }, { origin: production, authToken: token, authUser: profile });

        stage = 'render actual report';
        const reportResponse = page.waitForResponse((response) => {
          const url = new URL(response.url());
          return response.ok() && url.origin === production && url.pathname === '/api/inventory/egg-daily' &&
            url.searchParams.get('farmCode') === farm.code && url.searchParams.get('date') === date;
        }, { timeout: 35_000 });
        await page.goto('/warehouse/egg-daily');
        await page.getByLabel('鸡场', { exact: true }).selectOption(farm.code);
        await page.getByLabel('营业日', { exact: true }).fill(date);
        const body = await (await reportResponse).json();
        const report = body?.data?.data ?? body?.data ?? body;
        assert(Number.isFinite(report?.total?.closing), 'The production API must return a numeric closing total.');

        const section = page.locator('.egg-daily-print-area');
        await expect(section.getByRole('heading', { name: new RegExp(farm.label + '.*' + date) })).toBeVisible();
        const table = section.getByRole('table').filter({ has: page.getByRole('columnheader', { name: '摘要', exact: true }) });
        const closing = table.getByRole('row', { name: /期末库存/ }).getByRole('cell').last();
        await expect(closing).toBeVisible();
        assert(Number((await closing.innerText()).replaceAll(',', '')) === report.total.closing,
          'The displayed closing total must match the real report without exposing the amount.');

        const pending = section.getByRole('button', { name: /本场相关待核|公司可见仓待归属/ }).first();
        const detail = section.getByRole('table').filter({ has: page.getByRole('columnheader', { name: '待核原因', exact: true }) });
        stage = 'expand production attribution evidence';
        if (report.attribution?.farmCount > 0 || report.attribution?.companyCount > 0) {
          const detailResponse = page.waitForResponse((response) => {
            const url = new URL(response.url());
            return response.ok() && url.pathname === '/api/inventory/egg-daily/attribution' && url.searchParams.get('farmCode') === farm.code;
          });
          await pending.click();
          const payload = await (await detailResponse).json();
          const rows = payload?.data?.data?.rows ?? payload?.data?.rows;
          assert(Array.isArray(rows) && rows.length > 0 && rows.length <= 50,
            'Expected one real page of attribution evidence.');
          await expect(detail).toBeVisible();
        }

        stage = 'verify print media and landscape PDF';
        const printButton = page.getByRole('button', { name: '打印日报' });
        await expect(printButton).toBeEnabled();
        await page.emulateMedia({ media: 'print' });
        await expect(section.getByRole('heading', { name: new RegExp(farm.label + '.*' + date) })).toBeVisible();
        await expect(closing).toBeVisible();
        await expect(printButton).toBeHidden();
        await expect(detail).toBeHidden();
        if (report.attribution?.farmCount > 0 || report.attribution?.companyCount > 0) {
          await expect(section.getByText(/本场相关待核：\d+/)).toBeVisible();
        }
        const pdf = await page.pdf({ format: 'A4', landscape: true, preferCSSPageSize: true, printBackground: true });
        assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
        assert.equal((pdf.toString('latin1').match(/\/Type\s*\/Page\b/g) ?? []).length, 1,
          'The live report should fit on one printable landscape page.');
      } catch {
        throw new Error(`${farm.label} production print check failed at: ${stage}`);
      }
    });
  }
});
