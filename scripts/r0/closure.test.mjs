import test from 'node:test';
import assert from 'node:assert/strict';
import { retiredTables } from './engineering-fixture.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const read = (name) => readFileSync(new URL('../../' + name, import.meta.url));
test('streamed smoke probe loads without a manifest, but retirement checks still require it', async () => {
  const source = read('scripts/r0/legacy-writes.mjs').toString('base64');
  const probe = await import('data:text/javascript;base64,' + source);
  assert.equal(typeof probe.rejectLegacy, 'function');
  assert.equal(typeof probe.rejectTerminals, 'function');
  await assert.rejects(probe.rejectRetired('http://127.0.0.1:3100'), { code: 'ERR_INVALID_URL' });
});
test('all nine retired tables stay explicit and outside pilot source dependencies', () => {
  const shell = read('scripts/r0/rehearse-empty.sh').toString();
  const check = shell.slice(shell.indexOf('IFS=, read -ra gaps'), shell.indexOf('dump(){'));
  const audit = missing => spawnSync('bash',['-euc',check],{encoding:'utf8',env:{missing}});
  assert.equal(new Set(retiredTables).size,9);
  const known=audit(retiredTables.join(','));
  assert.equal(known.status,0);
  for (const name of retiredTables) assert.ok(known.stdout.includes('T38_LEGACY_OBJECT=HOLD name='+name+' task=T'));
  assert.equal(audit('wms_zones,brd_flocks').status,1);
  const banned = new RegExp('\\b(' + retiredTables.join('|') + ')\\b','i');
  for (const folder of ['apps/api/src/r0/', 'apps/api/src/database/migrations/r0/', 'apps/web/r0/app/']) {
    const files=readdirSync(new URL('../../'+folder,import.meta.url),{recursive:true}).filter(n=>/\.tsx?$/.test(n));
    assert.ok(files.length);
    for(const file of files) assert.doesNotMatch(read(folder+file).toString(),banned,file);
  }
});
test('isolated short-lived trials accept only an explicit set of distinct known modules', () => {
  const shell =
    read('scripts/r0/trials.sh').toString() +
    `
    local_db(){ if [[ $2 == SELECT* ]]; then echo 0;else echo "MUTATE";fi; }
    enable_trials "$selection"`;
  for (const [selection, valid] of [
    ['', true],
    ['31', true],
    ['35,37', true],
    ['31,31', false],
    ['31,', false],
    ['38', false],
    [' 31', false],
    ['31;32', false],
  ]) {
    const r = spawnSync('bash', ['-euc', shell], {
      env: { PATH: process.env.PATH, selection, purpose: 'r0preview', R0_DATABASE: 'phoenix_r0_preview' },
      encoding: 'utf8',
    });
    assert.equal(r.status === 0, valid, selection);
    assert.equal(r.stdout.includes('MUTATE'), valid && selection !== '');
  }
  const restricted = spawnSync('bash', ['-euc', shell], {
    env: { PATH: process.env.PATH, selection: '31', purpose: 'r0preview', R0_DATABASE: 'phoenix_r0_window' },
  });
  assert.notEqual(restricted.status, 0);
});
test('both release profiles and recovery are required independently of volume runs', () => {
  const ci = read('.github/workflows/deploy.yml').toString();
  for (const profile of ['core', 'all'])
    assert.ok(ci.includes('R0_PACKAGE=' + profile + ' bash scripts/r0/acceptance.sh'));
  const gate = read('scripts/r0/acceptance.sh').toString();
  assert.match(gate, /prepare_follower;fi/);
  assert.match(gate, /\nfence_and_promote\n/);
  assert.match(gate, /R0_CAPACITY[^\n]*R0_BROWSER/);
  assert.match(ci,/R0_CAPACITY: "1"\s+R0_PACKAGE: core\s+R0_BROWSER: "0"\s+run: \|\s+set -euo pipefail\s+bash scripts\/r0\/acceptance\.sh \| tee/);
});
