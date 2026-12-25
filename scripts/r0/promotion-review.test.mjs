import test from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from './ci-inventory.mjs';
import { proposedChecks, reviewPromotion } from './promotion-review.mjs';

const digest = i => 'sha256:' + i.toString(16).padStart(64, '0');
function sample(scope = 'R2') {
  const binding = { sha: 'b'.repeat(40), digest: digest(1), config: digest(2),
    runId: 15, attempt: 1, target: 'isolated-site', scope };
  const policy = { ...binding, rollback: digest(3) };
  const checks = proposedChecks.map((name, i) => ({ ...binding, name, result: 'success',
    executed: 1, skipped: 0, failed: 0, evidence: digest(10 + i) }));
  const names = ['T18','T24','T29','T30', ...(scope === 'R2' ? [] : ['dependencies','T39-' + scope]), 'T40'];
  const decisions = names.map((stage, i) => ({ ...binding, stage, result: 'confirmed', evidence: digest(50 + i),
    authority: stage === 'T40' ? 'USER_H3' : ['T24','T29','dependencies'].includes(stage) ? 'VERIFIED' : 'USER_H2' }));
  return [{ ...policy, ref: 'refs/heads/main', event: 'push', workflow: 'pilot-release', mode: 'full',
    resume: false, skipped: 0, unresolved: 0, checks, decisions }, policy];
}
test('N03 rehearsal never deploys and rejects every missing check or acceptance', () => {
  assert.equal(proposedChecks.length, 21);
  for (const scope of ['R2','R31','R32','R33','R34','R35','R36','R37']) {
    const [c,p] = sample(scope);
    assert.deepEqual(reviewPromotion(c,p), { status: 'REVIEW_ONLY', blocks: [], deploymentAllowed: false });
    for (const key of ['checks','decisions']) {
      for (const r of c[key]) {
        const rest = c[key].filter(x => x !== r);
        assert.equal(reviewPromotion({ ...c, [key]: rest },p).status, 'HOLD');
        assert.equal(reviewPromotion({ ...c, [key]: [...rest, rest[0]] },p).status, 'HOLD');
      }
    }
  }
});
test('N03 rejects skipped checks, side routes, substitutions and agent self-approval', () => {
  const [c,p] = sample('R37');
  const hold = candidate => assert.equal(reviewPromotion(candidate,p).status, 'HOLD');
  for (const result of ['skipped','failure','cancelled','neutral','timed_out','unknown',null])
    hold({ ...c, checks: c.checks.map((r,i) => i ? r : { ...r, result }) });
  for (const diff of [{ sha: 'c'.repeat(40) }, { digest: digest(4) }, { config: digest(4) },
    { runId: 18 }, { attempt: 2 }, { scope: 'R2' }, { target: 'second-site' }]) {
    hold({ ...c, ...diff });
    for (const key of ['checks','decisions']) hold({ ...c, [key]: c[key].map((r,i) => i ? r : { ...r, ...diff }) });
  }
  for (const diff of [{ mode: 'css' }, { mode: 'web' }, { resume: true }, { workflow: 'deploy' },
    { event: 'workflow_dispatch' }, { unresolved: 1 }, { skipped: 1 }, { rollback: c.digest },
    { checks: null }, { decisions: [null] }, { ref: 'refs/pull/1/merge' }]) hold({ ...c, ...diff });
  for (const diff of [{ executed: 0 }, { skipped: 1 }, { failed: 1 }, { evidence: c.checks[1].evidence }])
    hold({ ...c, checks: c.checks.map((r,i) => i ? r : { ...r,...diff }) });
  for (const authority of ['AGENT','USER_H2'])
    hold({ ...c, decisions: c.decisions.map(d => d.stage === 'T40' ? { ...d, authority } : d) });
  assert.equal(reviewPromotion(c, {}).status, 'HOLD');
});
test('inventory counts jobs, event filters, permissions and unpinned references without emitting workflow bodies', () => {
  const report = inspect('example.yml', `on:
  pull_request:
    paths-ignore: ['docs/**']
  push:
jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      - uses: foo/bar@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
      - run: echo never-emit-this
`);
  assert.deepEqual([report.jobs, report.events, report.pathFilter, report.actionRefs,
    report.unpinnedRefs, report.explicitToken], [1,'pull_request|push',1,2,1,0]);
  assert.ok(!JSON.stringify(report).includes('never-emit-this'));
});
