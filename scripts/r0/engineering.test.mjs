import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { assess } from './scan-result.mjs';

const yaml = createRequire(import.meta.url)('js-yaml');
const read = file => readFileSync(new URL('../../' + file, import.meta.url), 'utf8');
const source = read('.github/workflows/deploy.yml');
const { jobs } = yaml.load(source);
const detect = jobs['detect-changes'].steps;
const build = jobs['build-push'];
const deploy = jobs.deploy.steps.find(step => step.name === 'Deploy via SSH');
const shell = (script, env = {}) => spawnSync('bash', ['-c', 'set -euo pipefail\n' + script],
  { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });

test('upgrade rehearsal covers the top-level and pilot trees, both manifests and migration runners', () => {
  const path = '.github/workflows/production-remediation-acceptance.yml';
  const wf = yaml.load(read(path));
  const scope = wf.jobs.upgrade.steps.find(s => s.id === 'scope').run;
  for (const name of ['apps/api/src/database/migrations/','apps/api/package.json','apps/web/package.json',
    'apps/api/Dockerfile','pnpm-lock.yaml','pnpm-workspace.yaml','package.json','scripts/ops/production-modern-schema-*.mjs',
    'scripts/test/production-remediation-*','scripts/db-migrate.sh','scripts/bridge-schema-migrations-to-typeorm.sh',path]) {
    for (const event of ['push','pull_request']) {
      assert.ok(wf.on[event].paths.some(v => v === name || (v.endsWith('/**') && name.startsWith(v.slice(0,-2)))), name);
    }
    assert.ok(scope.includes("'" + name + "'"), name);
  }
  const exercise = (rev, diff) => shell(`git() {
    if [[ "$1" == rev-parse ]]; then return ${rev}; fi
    [[ "$1" == diff && "$2" == --quiet ]] || exit 99
    return ${diff}
  }
  ${scope.replaceAll('>> "$GITHUB_OUTPUT"', '')}`);
  assert.equal(exercise(0,0).stdout.trim(),'required=false');
  assert.equal(exercise(0,1).stdout.trim(),'required=true');
  assert.notEqual(exercise(1,0).status,0);
  assert.equal(exercise(0,128).status,128);
});

test('CSS uses the normal Web job and cannot hide changes to API or infrastructure', () => {
  assert.doesNotMatch(source, /fast-css|appleboy\/scp-action/);
  const patterns = yaml.load(detect.find(step => step.id === 'changes').with.filters);
  assert.ok(patterns.web_only.includes('apps/web/**'));
  const decide = detect.find(step => step.id === 'decide').run;
  const part = decide.slice(decide.indexOf('# 自动判定'), decide.indexOf('echo "::notice::自动判定'));
  for (const [api, infra, wanted] of [['false','false','web'], ['true','false','full'], ['false','true','full']]) {
    const result = shell(part + '\necho "$MODE"', {API_OR_DB: api, WEB_ONLY: 'true', WEB_DEPS: 'false', INFRA: infra, OPS_ONLY: 'false'});
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), wanted);
  }
  assert.match(read('nginx/erp.eggslao.com.conf'), /location = \/runtime-design-system\.css\s*\{\s*proxy_pass/);
  assert.match(deploy.with.script, /HOLD_NGINX_RECOVERY_REQUIRED/);
  assert.match(deploy.with.script, /bash scripts\/ops\/verify-web-css\.sh/);
  assert.match(read('scripts/ops/verify-web-css.sh'), /curl .*--resolve [\s\S]*https:\/\/erp\.eggslao\.com\/\$css/);
});

test('new image promotion fails closed for missing, failed, skipped and cancelled checks', () => {
  // Parse the actual top-level conjuncts, without evaluating workflow text as code.
  const conjuncts = build.if.trim().split(/\s*&&\s*\n\s*/);
  const gates = conjuncts.filter(s => /needs\.[\w-]+\.result/.test(s)).map(s => {
    const atom = /^needs\.([\w-]+)\.result == 'success'$/.exec(s);
    assert.ok(atom, 'review non-mandatory CI predicate: ' + s);
    return atom[1];
  });
  assert.deepEqual(gates.sort(), ['engineering', 'phoenix-required', 'test', 'validation']);
  assert.ok(conjuncts.every(s => !s.includes('||') || (s.startsWith('(') && s.endsWith(')'))));
  const ok = Object.fromEntries(gates.map(g => [g, 'success']));
  const admitted = results => gates.every(g => results[g] === 'success');
  assert.ok(admitted(ok));
  let refused = 0;
  for (const gate of gates) {
    for (const outcome of [undefined, 'failure', 'cancelled', 'skipped']) {
      const states = { ...ok };
      if (outcome === undefined) delete states[gate];
      else states[gate] = outcome;
      assert.equal(admitted(states), false);
      refused++;
    }
  }
  assert.equal(refused, 16);
});

test('regression and source checks are independent and both required for new releases', () => {
  assert.deepEqual(build.needs, ['detect-changes', 'test', 'engineering', 'validation', 'phoenix-required']);
  assert.ok(build.if.includes("needs.phoenix-required.result == 'success'"));
  for (const name of ['test', 'engineering', 'validation']) {
    assert.equal(jobs[name].needs, 'detect-changes');
    assert.ok(build.if.includes("needs." + name + ".result == 'success'"));
    assert.ok(!build.if.includes('skipped'));
  }
  const validation = jobs.validation.steps.map(step => step.run).join('\n');
  assert.match(validation, /rehearse-empty\.sh/);
  assert.match(validation, /jest --runInBand/);
  assert.match(validation, /pnpm test:web/);
  assert.match(validation, /check-ts-migration-down\.sh apps\/api\/src\/database\/migrations\/r0/);
  assert.match(validation, /check-ts-migration-no-data-dml\.sh apps\/api\/src\/database\/migrations\/r0/);
  assert.match(validation, /pnpm --filter web run build:r0/);
  assert.equal(jobs.validation.steps.find(step => step.run?.includes('scripts/r0/acceptance.sh')).env.R0_BROWSER, '1');
  const pilot = jobs.validation.steps.find(step => step.run?.includes('scripts/r0/image-smoke.sh')).run;
  assert.match(pilot,/set -euo pipefail/);
  assert.ok(pilot.indexOf('supply-chain.sh pilot') > pilot.indexOf('scripts\/r0\/image.sh'));
  assert.ok(pilot.indexOf('image-smoke.sh') > pilot.indexOf('supply-chain.sh pilot'));
  assert.match(jobs.engineering.steps.at(-1).run, /supply-chain\.sh source/);
  assert.match(jobs.deploy.if, /workflow_dispatch/);
  assert.match(jobs.deploy.if, /inputs.approve_production == true/);
  assert.match(jobs.deploy.if, /needs.build-push.result == 'success'/);
  assert.equal(build.steps.find(step => step.id === 'build').with.sbom, true);
  const evidence = build.steps.find(step => step.id === 'evidence').run;
  assert.match(evidence, /\.Provenance\.SLSA/);
  assert.match(evidence, /\.SBOM\.SPDX/);
  assert.ok(evidence.indexOf('supply-chain.sh image') > 0);
  assert.ok(evidence.indexOf('imagetools create') > evidence.indexOf('supply-chain.sh image'));
  assert.ok(evidence.indexOf('>> "$GITHUB_OUTPUT"') > evidence.indexOf('imagetools create'));
});

for (const name of ['API', 'WEB']) test(name + ' accepts only a scanned repository digest', () => {
  const key = 'VERIFIED_' + name + '_DIGEST';
  assert.ok(deploy.with.envs.split(',').includes(key));
  assert.ok(deploy.env[key].includes('needs.build-push.outputs.' + name.toLowerCase() + '_digest'));
  const lines = deploy.with.script.split('\n').filter(line => line.includes('$' + key));
  assert.equal(lines.length, 2);
  const repo = 'ghcr.io/provider/phoenix-erp-v3/' + name.toLowerCase();
  const digest = 'sha256:' + 'a'.repeat(64);
  const script = 'docker() { echo "$FIXTURE"; }\n' + lines.join('\n');
  for (const [expected, actual, success] of [
    [digest, repo + '@' + digest, true], ['', repo + '@' + digest, false],
    [digest, repo + '@sha256:' + 'b'.repeat(64), false], [digest, 'other@' + digest, false]
  ]) {
    const result = shell(script, { [key]: expected, [name + '_IMAGE']: repo + ':sha-test', FIXTURE: actual });
    assert.equal(result.status === 0, success);
  }
});

const inventory = {Target: 'pnpm-lock.yaml', Packages: [{Name: 'example'}]};
const report = (...Results) => ({SchemaVersion: 2, Results});
test('fail on empty evidence, missing lock or scanner findings, never print sensitive text', () => {
  assert.throws(() => assess({}, 'image'));
  assert.throws(() => assess(report({Packages: [{}]}), 'source'));
  assert.throws(() => assess(report({Target: 'pnpm-lock.yaml'}), 'source'));
  assert.equal(assess(report(inventory), 'source').passed, true);
  for (const row of [{Secrets: [{Match: 'SENTINEL'}]}, {Misconfigurations: [{Status: 'FAIL'}]},
    {Vulnerabilities: [{Severity: 'CRITICAL', VulnerabilityID: 'X'}]}]) {
    const result = assess(report(inventory, row), 'source');
    assert.equal(result.passed, false);
    assert.ok(!JSON.stringify(result).includes('SENTINEL'));
  }
});

test('reject mutable images, external DB targets and mismatched revisions before creating a fixture', () => {
  assert.equal(shell('bash scripts/r0/supply-chain.sh image api:latest').status, 1);
  assert.equal(shell('bash scripts/r0/supply-chain.sh pilot api:latest').status, 1);
  for (const env of [{PGUSER: 'fixture'}, {R0_EXPECTED_SHA: 'wrong'}]) {
    const result = shell('bash scripts/r0/rehearse-empty.sh', env);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /R0_HOLD=(external_database_or_override|revision_or_environment)/);
    assert.doesNotMatch(result.stdout, /Evidence/);
  }
});

test('pilot packages the frozen workspace graph without a second dependency resolution', () => {
  const script = read('scripts/r0/image.sh');
  assert.doesNotMatch(script, /\bpnpm --filter [^\n]+\bdeploy\b/);
  assert.match(script, /cp package\.json pnpm-lock\.yaml pnpm-workspace\.yaml/);
  for (const app of ['api', 'web']) assert.ok(script.includes('cp apps/' + app + '/package.json '));
  assert.match(script, /pnpm --filter phoenix-erp-v3-nest install --frozen-lockfile --offline --prod --ignore-scripts/);
  assert.match(script, /--virtual-store-dir=apps\/api\/node_modules\/\.pnpm/);
  assert.ok(script.includes('--config.hoist-workspace-packages=false'));
  assert.ok(script.includes('cmp pnpm-lock.yaml "$dir/deps/pnpm-lock.yaml"'));
  assert.ok(script.includes('mv "$dir/deps/apps/api/node_modules" "$dir/context/node_modules"'));
  const verified = script.indexOf('PILOT_LOCKED_RUNTIME=PASS');
  assert.ok(verified > 0 && verified < script.indexOf('docker build --network=none'));
});
