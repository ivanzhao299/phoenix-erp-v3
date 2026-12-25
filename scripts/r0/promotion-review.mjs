// Proposed N03 policy simulator only. Inputs are untrusted. No network access,
// deployment credential, approval or release token is ever produced here.
const sourceChecks = ['engineering', 'regression', 'security', 'first-site', 'r2-browser',
  'r3-combined', 'capacity', 'restore', ...Array.from({ length: 7 }, (_, i) => 'single-' + (31 + i)), 'issued-37'];
const artifactChecks = ['provenance', 'sbom', 'image-scan', 'image-smoke', 'recovery-probe'];
const digest = s => typeof s === 'string' && /^sha256:[0-9a-f]{64}$/.test(s);
const sameSet = (a, b) => Array.isArray(a) && a.length === b.length &&
  new Set(a).size === a.length && b.every(v => a.includes(v));
export const proposedChecks = Object.freeze([...sourceChecks, ...artifactChecks]);

// An eventual trusted caller must derive policy from a protected release register,
// never from a PR artifact or a workflow_dispatch input.
export function reviewPromotion(candidate, policy) {
  const blocks = [];
  const result = () => ({ status: blocks.length ? 'HOLD' : 'REVIEW_ONLY', blocks, deploymentAllowed: false });
  const target = policy?.target;
  const pack = policy?.scope;
  if (!candidate || typeof candidate !== 'object' || !policy ||
    !/^[a-f0-9]{40}$/.test(policy.sha) || !digest(policy.digest) || !digest(policy.rollback) ||
    policy.digest === policy.rollback || !['R2','R31','R32','R33','R34','R35','R36','R37'].includes(pack) ||
    typeof target !== 'string' || !target.trim() || !Number.isSafeInteger(policy.runId) || policy.runId < 1 ||
    !Number.isSafeInteger(policy.attempt) || policy.attempt < 1 || !digest(policy.config)) {
    blocks.push('POLICY');
    return result();
  }
  const binding = ['sha','digest','config','scope','target','runId','attempt'];
  const bound = r => binding.every(k => r?.[k] === policy[k]);
  if (!bound(candidate) || candidate.rollback !== policy.rollback || candidate.ref !== 'refs/heads/main' ||
    candidate.event !== 'push' || candidate.workflow !== 'pilot-release' || candidate.mode !== 'full' ||
    candidate.resume !== false || candidate.skipped !== 0 || candidate.unresolved !== 0) blocks.push('CANDIDATE');
  const checks = candidate.checks;
  if (!Array.isArray(checks) || !sameSet(checks.map(c => c?.name), proposedChecks) ||
    !checks.every(c => bound(c) && c.result === 'success' && c.skipped === 0 && c.failed === 0 &&
      Number.isSafeInteger(c.executed) && c.executed > 0 && digest(c.evidence)) ||
    new Set(checks.map(c => c.evidence)).size !== checks.length) blocks.push('CHECKS');
  // H2/T30 must exist before the separate H3 decision. Later increments also need
  // their own package acceptance and the release register's dependency check.
  const stages = ['T18','T24','T29','T30', ...(pack === 'R2' ? [] : ['dependencies', 'T39-' + pack]), 'T40'];
  const decisions = candidate.decisions;
  if (!Array.isArray(decisions) || !sameSet(decisions.map(d => d?.stage), stages) ||
    !decisions.every(d => bound(d) && d.result === 'confirmed' && digest(d.evidence) &&
      d.authority === (d.stage === 'T40' ? 'USER_H3' : ['T18','T30','T39-' + pack].includes(d.stage) ? 'USER_H2' : 'VERIFIED')) ||
    new Set(decisions.map(d => d.evidence)).size !== decisions.length) blocks.push('DECISIONS');
  return result();
}
