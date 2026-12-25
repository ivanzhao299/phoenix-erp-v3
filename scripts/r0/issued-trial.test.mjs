import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';
const { load } = createRequire(import.meta.url)('js-yaml');
test('R37 requires both a clean unissued database and a separate issued recovery drill', () => {
  const workflow = load(readFileSync(new URL('../../.github/workflows/r3-single-trials.yml', import.meta.url), 'utf8'));
  const job = workflow.jobs.trial;
  assert.equal(job.strategy['fail-fast'], false);
  assert.equal(job.strategy['max-parallel'], 4);
  assert.equal(job['continue-on-error'], undefined);
  assert.equal(workflow.jobs.issued.if, undefined);
  const runs = [...job.steps, ...workflow.jobs.issued.steps].filter(s => s.run?.includes('bash scripts/r0/acceptance.sh'));
  assert.equal(runs.length, 2);
  for (const step of runs) {
    assert.match(step.run, /set -euo pipefail/);
    assert.equal(step['continue-on-error'], undefined);
    assert.equal(step.env.R0_BROWSER, '0');
    assert.match(step.run, /R0_CLEAN_INSTALL=PASS R0_RESTORE=PASS/);
  }
  const issued = runs.find(s => s.env.R0_ISSUE_DRILL === '1');
  assert.equal(issued.if, undefined);
  assert.ok(workflow.jobs.issued.steps.includes(issued));
  assert.equal(issued.env.R0_PACKAGE, '37');
  assert.match(issued.run, /R3_RECOVERED_OFF=PASS persisted-editions=1/);
  assert.match(issued.run, /R37_CORRUPTION=PASS nodes=2 changed-cash=409 leaked=0 repaired=200/);
  assert.match(issued.run, /R37_RESTORED_EDITION=PASS nodes=2 frozen=240\/40 limited=403 export=403 revoked=403/);
  const standard = runs.find(s => !s.env.R0_ISSUE_DRILL);
  assert.equal(standard.if, undefined);
  assert.equal(standard.env.R0_PACKAGE, '${{ matrix.package }}');
  assert.match(standard.run, /R3_RECOVERED_OFF=PASS persisted-editions=0/);
  assert.match(standard.run, /R3_POST_RESTORE=NO_EDITION module=37/);
});
