// Reviewed legacy controller methods. No remote targets or redirects are accepted.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// The approved handoff inventory remains open even if the old HTTP paths are unreachable.
export async function rejectRetired(origin, actor) {
  // The container smoke probe streams this module without the host's handoff inventory.
  const retired = process.env.R0_CASE_SOURCE === 'engineering'
    ? (await import('./engineering-fixture.mjs')).retiredTables
    : readFileSync(new URL('../../docs/closure/t38-objects.csv', import.meta.url), 'utf8')
    .trim().split(/\r?\n/).slice(1).map(line => line.split(',')[0]);
  assert.equal(new Set(retired).size, 9);
  assert.equal(retired.length, 9);
  assert.ok(retired.every(table => /^[a-z][a-z_]+$/.test(table)));
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  let denied = 0;
  for (const table of retired) {
    for (const [method, suffix] of [['GET',''],['POST',''],['PUT','/1'],['DELETE','/1'],['PUT','/id/1'],['DELETE','/id/1']]) {
      const path = '/api/crud/' + table + suffix;
      const response = await fetch(origin + path, {
        method, redirect: 'manual', signal: AbortSignal.timeout(6000),
        headers: { 'content-type': 'application/json', 'x-r0-client': '1', origin,
          ...(actor ? { cookie: actor.cookie, 'x-r0-session': actor.sid } : { cookie: 'legacy=obsolete-fixture' }) },
        body: method === 'GET' ? undefined : JSON.stringify({ reason: '已停写对象核验' }),
      });
      assert.equal(response.status, 404, method + ' ' + path);
      assert.deepEqual(await response.json(), {
        message: 'Cannot ' + method + ' ' + path, error: 'Not Found', statusCode: 404,
      });
      denied++;
    }
  }
  return denied;
}
const inbound = '/api/v2/inventory/production-inbound-documents';
const crud = '/api/crud/inv_batches';
export const routes = [
  ...['/api/farm/egg/inbound', '/api/farm/egg/outbound', '/api/farm/egg/write-off',
    '/api/farm/feed/scoped/day', '/api/farm/feed/cutover', '/api/farm/feed/ledger',
    '/api/farm/feed/houses', '/api/v3/farm/egg-withdrawal/reviews',
    '/api/v3/farm/egg-withdrawal/reviews/1/decision', '/api/chanjet/sync-ar',
    '/api/chanjet/ar-ledger-import', '/api/crud/brd_daily_logs', crud,
    ...['', '/handovers', '/posting-period', '/1/ready', '/1/post', '/1/cancel', '/1/reissue',
      '/1/reversals', '/1/approve', '/1/financial-clearance', '/handovers/1/cancel',
      '/handovers/1/confirm', '/handovers/1/custody/start', '/handovers/1/custody/accept',
      '/handovers/1/custody/return', '/handovers/1/custody/close'].map((s) => inbound + s),
  ].map((path) => ['POST', path]),
  ['PATCH', inbound + '/1'],
  ...['PUT', 'DELETE'].flatMap((method) => [[method, crud + '/1'], [method, crud + '/id/1']]),
  ...['production-cutovers', 'production-admissions'].flatMap((group) => {
    const root = '/api/v2/inventory/' + group;
    return [['PATCH', root + '/1'], ...['', '/inspect', '/inspect-extension', '/1/state', '/1/freeze',
      '/1/sign', '/1/cancel'].map((suffix) => ['POST', root + suffix])];
  }),
];
// Mobile daily production, old desktop edits, packing terminals, and the generic daily log routes.
const daily = '/api/v3/farm/daily-logs';
const logs = '/api/crud/brd_daily_logs';
export const terminals = [
  ['POST', daily], ['PUT', daily + '/1'],
  ...['PUT','DELETE'].flatMap(method => [[method, logs + '/1'], [method, logs + '/id/1']]),
  ...['shifts','shifts/1/complete','shifts/1/reopen','tasks/1/grade','tasks/1/pack-complete',
    'tasks/merge-remainder','tasks/1/reprint-log','submit'].map(path => ['POST', '/api/packaging/' + path]),
  ['POST','/api/grading/tasks/1/grade'],
  ...[daily + '/mobile-summary', daily + '/eggs-breakdown', daily + '/production-sources',
    '/api/v3/farm/daily-hen-report', logs, logs + '/export', '/api/inventory/egg-daily',
    '/api/inventory/egg-daily/options', '/api/inventory/egg-daily/details', '/api/inventory/egg-daily/attribution',
    '/api/packaging/daily-report','/api/packaging/daily-report-range'].map(path => ['GET', path]),
];
export async function rejectTerminals(origin, client) {
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(new Set([...routes, ...terminals].map(r => r.join(' '))).size, 77);
  for (const [method, path] of terminals) {
    const response = await fetch(origin + path, {
      method, redirect: 'manual', signal: AbortSignal.timeout(6000),
      headers: { 'content-type': 'application/json', 'x-r0-client': '1', origin,
        ...(client ? { cookie: client.cookie, 'x-r0-session': client.sid } : { cookie: 'legacy=obsolete-fixture' }) },
      body: method === 'GET' ? undefined : JSON.stringify({ date: '2026-12-25', house_code: 'H01', shift: '早班',
        eggs_produced: 100, dirty_eggs: 0, broken_eggs: 0, quantity: 100, items: [] }),
    });
    assert.equal(response.status, 404, method + ' ' + path);
    assert.deepEqual(await response.json(), {
      message: 'Cannot ' + method + ' ' + path, error: 'Not Found', statusCode: 404,
    });
  }
  return terminals.length;
}
export async function rejectLegacy(origin, client) {
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(new Set(routes.map((r) => r.join(' '))).size, 50);
  for (const [method, path] of routes) {
    const response = await fetch(origin + path, {
      method, redirect: 'manual', signal: AbortSignal.timeout(6000),
      headers: { 'content-type': 'application/json', 'x-r0-client': '1', origin,
        ...(client ? { cookie: client.cookie, 'x-r0-session': client.sid } : { cookie: 'legacy=obsolete-fixture' }) },
      body: JSON.stringify({ quantity: 1, reason: '停用路径隔离核验' }),
    });
    assert.equal(response.status, 404, method + ' ' + path);
    await response.arrayBuffer();
  }
  return routes.length;
}
