import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const read = (name) => readFileSync(new URL('../../' + name, import.meta.url));
test('confirmed plan, 89 cases, 40 tasks and 158 legacy menus are pinned', () => {
  const h1 = JSON.parse(read('docs/closure/approval.json'));
  assert.equal(h1.revision, 'b8a711409b11d5f52969819c817e250052329df8');
  assert.equal(Object.keys(h1.sources).length, 5);
  for (const [file, digest] of Object.entries(h1.sources)) {
    assert.equal(createHash('sha256').update(read(file)).digest('hex'), digest, file);
  }
  for (const [file, rows] of [
    ['docs/r3c/acceptance.csv', 89],
    ['docs/r3c/status.csv', 40],
    ['docs/closure/entrypoints.csv', 158],
  ]) {
    const lines = read(file).toString().trim().split(/\r?\n/).slice(1);
    assert.equal(lines.length, rows);
    assert.equal(new Set(lines.map((row) => row.split(',')[0])).size, rows);
  }
  assert.deepEqual(h1.H2, []);
  assert.deepEqual(h1.H3, []);
});
test('legacy gaps stay individually tracked and cannot become direct dependencies of the pilot', () => {
  const shell = read('scripts/r0/rehearse-empty.sh').toString();
  const check = shell.slice(shell.indexOf('IFS=, read -ra gaps'), shell.indexOf('dump(){'));
  const expected = ['sys_settings', 'sys_cron_heartbeat', 'wms_zones', 'brd_immune_plans',
    'brd_withdrawal_alerts', 'pkg_label_print_logs', 'pkg_qc_inspections', 'qa_inspections', 'qa_non_conformance'];
  const audit = (missing) => spawnSync('bash', ['-euc', check], { encoding: 'utf8', env: { missing } });
  const handoff = read('docs/closure/t38-objects.csv').toString().trim().split(/\r?\n/).slice(1)
    .map(line => line.split(','));
  assert.deepEqual(handoff.map(row => row[0]), expected);
  const known = audit(expected.join(','));
  assert.equal(known.status, 0);
  for (const name of expected) {
    assert.ok(known.stdout.includes('T38_LEGACY_OBJECT=HOLD name=' + name + ' task=T'));
    assert.ok(shell.includes("'" + name + "'"));
  }
  for (const [name, task, scope, reference, link, remaining, decision] of handoff) {
    assert.ok(known.stdout.split('\n').includes('T38_LEGACY_OBJECT=HOLD name=' + name + ' task=' + task));
    assert.ok(scope && remaining);
    assert.equal(decision, 'HOLD');
    const [path, symbol] = reference.split('#');
    assert.match(path, /^apps\/api\/src\/r0\/[a-z-]+\.ts$/);
    assert.ok(read(path).toString().includes(symbol));
    const [log, key] = link.split('#');
    assert.match(log, /^(round[3-6]-)?evidence\.json$/);
    assert.ok(read('docs/closure/' + log).toString().includes('"' + key + '=PASS'), link);
  }
  assert.equal(audit('').status, 0);
  assert.equal(audit('wms_zones,brd_flocks').status, 1);
  const banned = new RegExp('\\b(' + expected.join('|') + ')\\b', 'i');
  for (const folder of ['apps/api/src/r0/', 'apps/api/src/database/migrations/r0/', 'apps/web/r0/app/']) {
    const files = readdirSync(new URL('../../' + folder, import.meta.url), { recursive: true })
      .filter((name) => /\.tsx?$/.test(name));
    assert.ok(files.length > 0);
    for (const name of files) assert.doesNotMatch(read(folder + name).toString(), banned, folder + name);
  }
});
