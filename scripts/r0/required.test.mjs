import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { load } from 'js-yaml';
import { expectedProofs, jobs, proofMarkers, receipt, verify } from './required.mjs';
import { verifyBinding } from './candidate.mjs';

const read = file => readFileSync(new URL('../../' + file, import.meta.url), 'utf8');
const workflow = load(read('.github/workflows/deploy.yml'));
const env = { GITHUB_SHA: '1'.repeat(40), GITHUB_RUN_ID: '7', GITHUB_RUN_ATTEMPT: '2', GITHUB_REPOSITORY: 'company/erp' };
const needs = Object.fromEntries(jobs.map(key => [key, { result: 'success' }]));
const records = expectedProofs.map(name => receipt(name,
  proofMarkers(name).map(mark => /[ /]$/.test(mark) ? mark + '1' : mark).join('\n'), env));

test('every job must finish successfully including each independent reusable workflow', () => {
  const gate = workflow.jobs['phoenix-required'];
  // A release recheck must not create a second required check on the main push SHA.
  assert.equal(gate.name, "${{ github.event_name == 'workflow_dispatch' && 'phoenix-release-recheck' || 'phoenix-required' }}");
  assert.equal(gate.if, 'always()');
  assert.deepEqual(gate.needs, jobs);
  assert.deepEqual(Object.keys(workflow.on).sort(), ['merge_group', 'pull_request', 'pull_request_review', 'push', 'workflow_dispatch']);
  assert.deepEqual(workflow.on.pull_request_review.types, ['submitted','edited','dismissed']);
  assert.match(workflow.jobs['detect-changes'].steps.find(step => step.env?.IS_PR).env.IS_PR,/github.event_name == 'pull_request_review'/);
  assert.deepEqual(workflow.on.merge_group.types, ['checks_requested']);
  assert.deepEqual(workflow.on.push, { branches: ['main'] });
  assert.deepEqual(workflow.on.pull_request, { branches: ['main'],
    types: ['opened','synchronize','reopened','labeled','unlabeled','ready_for_review','converted_to_draft'] });
  for (const name of ['security', 'r3-trials']) {
    const called = workflow.jobs[name];
    assert.deepEqual(Object.keys(called).sort(), ['permissions', 'uses']);
    assert.deepEqual(called.permissions, name === 'security' ? { contents:'read', 'pull-requests':'read' } : { contents: 'read' });
    const child = load(read(called.uses));
    assert.ok(Object.hasOwn(child.on, 'workflow_call'));
    assert.doesNotMatch(read(called.uses), /secrets\.|continue-on-error: true/);
  }
  assert.equal(verify(needs, records, env).deploymentAllowed, false);
  for (const job of jobs) {
    for (const result of ['failure', 'cancelled', 'skipped', 'timed_out', 'unknown', undefined])
      assert.throws(() => verify({ ...needs, [job]: { result } }, records, env));
    assert.throws(() => verify(Object.fromEntries(Object.entries(needs).filter(([k]) => k !== job)), records, env));
  }
});

test('evidence from different revisions, re-runs, repositories and partial or duplicate runs is rejected', () => {
  assert.equal(expectedProofs.length, 12);
  for (const record of records) {
    const rest = records.filter(r => r !== record);
    assert.throws(() => verify(needs, rest, env));
    assert.throws(() => verify(needs, [...records, record], env));
    for (const patch of [{ sha: '2'.repeat(40) }, { attempt: '1' }, { run: '8' }, { repo: 'other/repo' },
      { name: 'unexpected' }, { status: 'skipped' }, { count: 0 }, { observed: [] }, { selected: ['forged'] }, { observed: record.observed.map(() => 'e'.repeat(64)) }, { log: 'no' }, { log: rest[0].log }])
      assert.throws(() => verify(needs, [...rest, { ...record, ...patch }], env));
  }
  const recovery = 'T16_UPLOAD_RECOVERY=PASS dropped=1 browser-crash=1 files=1 changed=409 foreign=403 openings=1 nodes=2';
  const ledger = 'SITE_SHIFT_LEDGER=PASS measured';
  const scope = 'T16_UPLOAD_SCOPE=PASS frozen-parent=1 nodes=2 replay=403 new=403 files=unchanged';
  const mark = [scope, recovery, ledger].join('\n');
  assert.equal(receipt('first-site', mark, env).count, 3);
  for (const log of ['', ledger, recovery, recovery + '\n' + ledger, scope + '\n' + ledger, mark.replace('files=1', 'files=2'), 'x' + mark,
    mark + '\n' + recovery, mark + '\n' + ledger, mark + '\nR0_HOLD=failed', mark + '\nnot ok 1'])
    assert.throws(() => receipt('first-site', log, env));
});

test('registry stage requires an approved protected private main revision and produces no deployment', () => {
  const job = workflow.jobs.candidate;
  assert.equal(job.needs, 'phoenix-required');
  for (const s of ["github.event_name == 'push'", "github.ref == 'refs/heads/main'", 'github.ref_protected == true',
    'github.event.repository.private == true', 'vars.PHOENIX_CANDIDATE_SHA == github.sha'])
    assert.ok(job.if.includes(s));
  assert.doesNotMatch(job.if, /\|\|/);
  const body = JSON.stringify(job);
  assert.doesNotMatch(body, /docker build|ssh-action|secrets\.|production-/);
  assert.match(body, /gh attestation verify/);
  assert.match(body, /--source-digest/);
  for (const step of job.steps) if (step.uses) assert.match(step.uses, /@[a-f0-9]{40}$/);
  const evidence = { profile: 'R2', imageId: 'sha256:' + 'b'.repeat(64), config: 'sha256:' + 'e'.repeat(64), deploymentAllowed: false,
    lock: 'a', sbom: 'b', schema: 'c', archive: 'd', sha: env.GITHUB_SHA, attempt: '2', run: '7', workflow: 'e', format:'phoenix-pilot/2', actions:'f', workflowTree:'g', ciTree:'h' };
  assert.equal(verifyBinding({ ...evidence }, evidence), evidence.imageId);
  for (const key of Object.keys(evidence))
    assert.throws(() => verifyBinding({ ...evidence, [key]: 'changed' }, evidence));
});

test('the manual release rechecks current main policy before interpreting payloads or opening transport',()=>{
  const steps=workflow.jobs.deploy.steps;
  const at=steps.findIndex(s=>s.run?.includes('github-readiness.mjs --release-check'));
  assert.equal(at,1);
  assert.equal(steps[0].with['persist-credentials'],false);
  assert.ok(!steps[at].if && !steps[at]['continue-on-error']);
  assert.match(steps[at].run,/git rev-parse HEAD/);
  assert.match(steps[at].run,/set -euo pipefail/);
  assert.ok(steps.findIndex(s=>s.uses?.startsWith('appleboy/'))>at);
});

test('engineering fixtures cannot stand in for field records or authorize publishing', () => {
  const validation = workflow.jobs.validation;
  assert.equal(validation.env.R0_CASE_SOURCE, "${{ github.event.repository.private && 'controlled' || 'engineering' }}");
  const verify = validation.steps.find(step => step.run === 'pnpm r0:field-verify');
  assert.equal(verify.if, 'github.event.repository.private == true');
  assert.equal(JSON.parse(read('package.json')).scripts['r0:field-verify'],
    'node --test scripts/r0/*.field.mjs && node scripts/r0/scope-trace.mjs');
  for (const job of ['build-push','candidate','deploy']) assert.match(workflow.jobs[job].if,
    /github\.event\.repository\.private == true/);
  for (const key of ['closure','review-desk','t18-gate']) assert.ok(read('scripts/r0/'+key+'.field.mjs').includes('docs/closure/'));
  assert.doesNotMatch(read('scripts/r0/t18-gate.mjs'),/R0_CASE_SOURCE|engineering-fixture/);
  assert.doesNotMatch(read('scripts/r0/scope-trace.mjs'),/R0_CASE_SOURCE|engineering-fixture/);
});
