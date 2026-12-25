import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { load } from 'js-yaml';
import { inspect } from './ci-inventory.mjs';
import { classify, joinRegistry } from './ci-sdlc.mjs';

test('the static smoke job has no network targets or production context', () => {
  const source = readFileSync(new URL('../../.github/workflows/ci-smoke.yml',import.meta.url),'utf8');
  const wf = load(source);
  const row = classify(inspect('ci-smoke.yml',source),source);
  assert.equal(row.unpinnedRefs + row.remoteNoEnv + row.secretRef + row.writeToken, 0);
  assert.deepEqual(wf.permissions, {contents:'read'});
  assert.deepEqual(wf.on.workflow_dispatch.inputs.target.options, ['documented-only']);
  assert.deepEqual(Object.keys(wf.jobs), ['runtime-smoke']);
  const steps = wf.jobs['runtime-smoke'].steps;
  assert.match(steps[0].if,/inputs.target != 'documented-only'/);
  assert.equal(steps[0].run,'exit 1');
  const commands = steps.slice(1).flatMap(step => (step.run || '').trim().split('\n')).filter(Boolean);
  assert.equal(commands.length,11);
  assert.ok(commands.every(line => /^node --check scripts\/ops\/[a-z0-9-]+\.mjs$/.test(line) || line === 'bash -n scripts/smoke-test.sh'));
  assert.deepEqual(steps.filter(s => s.uses).map(s => s.uses.split('@')[0]), ['actions/checkout','actions/setup-node']);
  assert.equal(steps[1].with['persist-credentials'],false);
});
test('unprotected jobs in a mixed workflow cannot hide behind a protected job', () => {
  const source = [
    'on: [workflow_dispatch, pull_request]', 'permissions: { contents: read }', 'jobs:',
    '  privileged:', '    runs-on: ubuntu-latest', '    environment: target', '    steps: [{run: echo}]',
    '  open:', '    runs-on: ubuntu-latest', '    permissions: { packages: write }',
    '    steps:', '      - run: ssh example', '        env:', '          INPUT: "${{ secrets.EXAMPLE }}"',
  ].join('\n');
  const row = classify(inspect('mixed.yml',source),source);
  assert.equal(row.secretNoEnv,1);
  assert.equal(row.remoteNoEnv,1);
  assert.equal(row.writeToken,1);
  assert.equal(row.priority,'P0');
  assert.ok(!JSON.stringify(row).includes('EXAMPLE'));
  const tsv = '1\t.github/workflows/old.yml\tactive\n2\t.github/workflows/mixed.yml\tdisabled_manually';
  const seen = joinRegistry([row],tsv);
  assert.deepEqual(seen.map(r => r.next), ['retain-disabled','registry-only']);
  assert.throws(() => joinRegistry([row],tsv + '\n' + tsv));
  assert.throws(() => joinRegistry([row],'1\t.github/workflows/../x.yml\tactive'));
});
