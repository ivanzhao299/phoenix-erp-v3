// Read-only GitHub preflight. The emitted plan never changes the repository or issues an approval.
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const repo = 'ivanzhao299/phoenix-erp-v3';
const context = 'phoenix-required';
const appId = 15368;
const environments = ['production', 'production-business-write', 'production-readonly', 'phoenix-candidate', 'ci-notifications'];
const workflow = '.github/workflows/deploy.yml';
const positive = n => Number.isSafeInteger(n) && n > 0;
const hash = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
const list = xs => Array.isArray(xs) ? xs : [];
function read(path) {
  try {
    return JSON.parse(execFileSync('gh', ['api', '--hostname', 'github.com', '--method', 'GET', path],
      { timeout: 20000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  } catch (err) {
    return { unavailable: /HTTP (403|404)/.exec(String(err.stderr))?.[1] || 'unknown' };
  }
}

// Separate additive rulesets: introducing PR controls must not make a nonexistent job mandatory.
export function plan(singleMaintainer = false) {
  const base = { target: 'branch', enforcement: 'active', bypass_actors: [],
    conditions: { ref_name: { include: ['refs/heads/main'], exclude: [] } } };
  return {
    repo, applied: false, deploymentAllowed: false,
    ...(singleMaintainer ? { reviewModeVariable:{ name:'PHOENIX_REVIEW_MODE', value:'owner' } } : {}),
    initial: { ...base, name: 'Phoenix main review', rules: [
      { type: 'deletion' }, { type: 'non_fast_forward' },
      { type: 'pull_request', parameters: {
        required_approving_review_count: singleMaintainer ? 0 : 1, dismiss_stale_reviews_on_push: true,
        require_last_push_approval: !singleMaintainer, required_review_thread_resolution: true,
        require_code_owner_review: false,
      } },
    ] },
    afterShadowAndIndependentReview: { ...base, name: 'Phoenix required CI', rules: [
      { type: 'required_status_checks', parameters: { strict_required_status_checks_policy: true,
        do_not_enforce_on_create: false, required_status_checks: [{ context, integration_id: appId }] } },
    ] },
    actions: { default_workflow_permissions: 'read', can_approve_pull_request_reviews: false },
    environmentNames: environments,
  };
}

// A single-maintainer proposal does not count as an independent review or permit deployment.
function reviews(p,ownerMode) {
  if (ownerMode && p?.required_approving_review_count === 0)
    return p.require_last_push_approval === false && p.dismiss_stale_reviews_on_push === true &&
      p.required_review_thread_resolution === true;
  return positive(p?.required_approving_review_count) && p.dismiss_stale_reviews_on_push === true &&
    p.require_last_push_approval === true && p.required_review_thread_resolution === true;
}
function source(c) {
  return c?.context === context && (c.integration_id ?? c.app_id) === appId;
}
function protectsEnvironment(item) {
  const policy = item?.deployment_branch_policy;
  const protectedOnly = policy?.protected_branches === true && policy.custom_branch_policies === false;
  const explicitMain = policy?.protected_branches === false && policy.custom_branch_policies === true &&
    item.targets?.total_count === 1 && item.targets.branch_policies?.length === 1 &&
    item.targets.branch_policies[0]?.name === 'main' && item.targets.branch_policies[0].type === 'branch';
  return (protectedOnly || explicitMain) && item.can_admins_bypass === false &&
    list(item.protection_rules).some(rule => rule?.type === 'required_reviewers' &&
      rule.prevent_self_review === true && list(rule.reviewers).length > 0 &&
      rule.reviewers.every(r => ['User', 'Team'].includes(r?.type) && positive(r.reviewer?.id)));
}
export function assessSettings({ branch, rules, details = [], classic = {}, settings, policy, repoInfo, runs, registry, mode }) {
  const holds = [];
  const head = branch.commit?.sha;
  const ownerMode = repoInfo.full_name === repo && mode?.name === 'PHOENIX_REVIEW_MODE' && mode.value === 'owner' &&
    repoInfo.owner?.type === 'User' && positive(repoInfo.owner.id);
  if (branch.protected !== true || !hash(head) || branch.name !== 'main') holds.push('MAIN_PROTECTION');
  if (!Array.isArray(rules) || rules.length >= 100) holds.push('RULES_UNKNOWN');
  // Only count active rules which the effective branch endpoint actually returned.
  // A missing bypass list may mean the reader cannot see it.
  const effective = list(rules).filter(r => positive(r?.ruleset_id) && details.some(d =>
    d?.id === r.ruleset_id && d.source === repo && d.target === 'branch' && d.enforcement === 'active' &&
    Array.isArray(d.bypass_actors) && d.bypass_actors.length === 0 &&
    list(d.rules).some(actual => actual?.type === r.type &&
      isDeepStrictEqual(actual.parameters ?? {}, r.parameters ?? {}))));
  const admins = classic.enforce_admins?.enabled === true;
  const pr = classic.required_pull_request_reviews;
  const exceptions = pr?.bypass_pull_request_allowances;
  const noExceptions = exceptions && ['apps','teams','users'].every(k =>
    Array.isArray(exceptions[k]) && exceptions[k].length === 0);
  const classicReview = admins && noExceptions && reviews({ ...pr,
    required_review_thread_resolution: classic.required_conversation_resolution?.enabled }, ownerMode);
  if (!classicReview && !effective.some(r => r.type === 'pull_request' && reviews(r.parameters,ownerMode)))
    holds.push('PR_REVIEW');
  for (const [name, key] of [['deletion','allow_deletions'], ['non_fast_forward','allow_force_pushes']]) {
    if (!effective.some(r => r.type === name) && !(admins && classic[key]?.enabled === false))
      holds.push('BLOCK_' + name.toUpperCase());
  }
  const classicChecks = classic.required_status_checks;
  const strict = effective.filter(r => r.type === 'required_status_checks' &&
    r.parameters?.strict_required_status_checks_policy === true && r.parameters?.do_not_enforce_on_create !== true);
  const checks = [...(admins && classicChecks?.strict === true ? list(classicChecks.checks) : []),
    ...strict.flatMap(r => list(r.parameters.required_status_checks))];
  if (!checks.some(source)) holds.push('CHECK_SOURCE');
  if (policy.default_workflow_permissions !== 'read' || policy.can_approve_pull_request_reviews !== false)
    holds.push('TOKEN_POLICY');
  if (repoInfo.full_name !== repo || repoInfo.private !== true) holds.push('PRIVATE_ARTIFACT_STORE');
  if (registry?.visibility !== 'private' || registry?.package_type !== 'container' ||
      registry?.name !== 'phoenix-erp-v3/pilot' || registry?.repository?.full_name !== repo)
    holds.push('PACKAGE_SCOPE');
  for (const key of environments) {
    if (!protectsEnvironment(settings[key])) holds.push('ENVIRONMENT:' + key);
  }
  const recent = runs.slice(0, 2);
  if (new Set(recent.map(r => r.id)).size !== 2 || new Set(recent.map(r => r.sha)).size !== 2 ||
      recent[0]?.sha !== head || !recent.every(r => positive(r.id) && hash(r.sha) &&
        r.event === 'push' && r.branch === 'main' && r.repository === repo && r.conclusion === 'success' &&
        r.attempt === 1 && r.workflow === workflow && r.verdicts?.length === 1 && r.verdicts[0] === 'success' &&
        r.uniqueCheck === true))
    holds.push('SHADOW_RUNS');
  // A sole maintainer may accept a PR. Only the protected production environment
  // can obtain that owner's separate approval of a manually requested deployment.
  if (ownerMode) {
    const allowed = list(settings.production?.protection_rules).filter(r => r?.type === 'required_reviewers');
    if (allowed.length !== 1 || allowed[0].prevent_self_review !== true ||
        list(allowed[0].reviewers).length !== 1 || allowed[0].reviewers[0]?.type !== 'User' ||
        allowed[0].reviewers[0]?.reviewer?.id !== repoInfo.owner.id) holds.push('PRODUCTION_OWNER');
  }
  return { repo, reviewMode:ownerMode ? "owner" : "independent", head: head ?? null, protected: branch.protected ?? null,
    modeRead: mode?.unavailable ?? (mode?.name === 'PHOENIX_REVIEW_MODE' ? 'ok' : 'unknown'),
    admin: repoInfo.permissions?.admin ?? null, checks: checks.map(c => c.context), holds,
    effectiveRules: effective.map(r => r.type), classicRead: classic.unavailable ?? 'ok',
    registryRead: registry?.unavailable ?? (registry?.visibility || 'unknown'),
    policyRead: policy.unavailable ?? 'ok', environments: Object.fromEntries(environments.map(key =>
      [key, settings[key]?.unavailable ?? settings[key]?.protection_rules?.length ?? 'unknown'])),
    recent, status: holds.length ? 'HOLD' : ownerMode ? 'OWNER_REVIEW' : 'INDEPENDENT_REVIEW', deploymentAllowed: false };
}

// An Actions application ID alone cannot distinguish two workflows in the same repository.
export function bindsCheck(run, jobs, checks) {
  if (!positive(run?.id) || !hash(run.head_sha) || !positive(run.check_suite_id) ||
      checks?.total_count !== 1 || !Array.isArray(checks.check_runs) || checks.check_runs.length !== 1) return false;
  const matched = list(jobs).filter(j => j.name === context);
  if (matched.length !== 1) return false;
  const [job] = matched;
  const [check] = checks.check_runs;
  return positive(job.id) && job.run_id === run.id && job.run_attempt === run.run_attempt &&
    job.head_sha === run.head_sha && job.conclusion === 'success' && positive(check?.id) &&
    job.check_run_url === 'https://api.github.com/repos/' + repo + '/check-runs/' + check.id &&
    job.html_url === 'https://github.com/' + repo + '/actions/runs/' + run.id + '/job/' + job.id &&
    check.details_url === job.html_url && check.name === context && check.head_sha === run.head_sha &&
    check.app?.id === appId && check.check_suite?.id === run.check_suite_id &&
    check.status === 'completed' && check.conclusion === 'success';
}

// Phase B only. Later CI, registry and environment checks remain mandatory at release.
export function initialCheck(result) {
  const holds = result.holds.filter(h => ['MAIN_PROTECTION','RULES_UNKNOWN','PR_REVIEW',
    'BLOCK_DELETION','BLOCK_NON_FAST_FORWARD','TOKEN_POLICY'].includes(h));
  if (result.reviewMode !== 'owner') holds.push('OWNER_MODE');
  return { repo, head:result.head, protected:result.protected, admin:result.admin, reviewMode:result.reviewMode,
    modeRead:result.modeRead, policyRead:result.policyRead, effectiveRules:result.effectiveRules,
    holds, status:holds.length ? 'HOLD' : 'INITIAL_PROTECTED', deploymentAllowed:false };
}

export function inspect(get = read, initial = false) {
  const api = (path = '') => get('repos/' + repo + (path ? '/' + path : ''));
  const repoInfo = api();
  const runs = initial ? {} : api('actions/workflows/deploy.yml/runs?branch=main&event=push&per_page=2');
  const recent = list(runs.workflow_runs).map(run => {
    const result = positive(run.id) && positive(run.run_attempt) ?
      api('actions/runs/' + run.id + '/attempts/' + run.run_attempt + '/jobs?per_page=100') : {};
    const jobs = list(result.jobs);
    const checks = hash(run.head_sha) ?
      api('commits/' + run.head_sha + '/check-runs?check_name=' + context + '&filter=all&per_page=100') : {};
    return { uniqueCheck:bindsCheck(run,jobs,checks), id: run.id, attempt: run.run_attempt, workflow: run.path, sha: run.head_sha,
      event: run.event, branch: run.head_branch, repository: run.head_repository?.full_name,
      conclusion: run.conclusion, verdicts: result.total_count === jobs.length ?
        jobs.filter(job => job.name === context).map(job => job.head_sha === run.head_sha &&
          job.run_id === run.id && job.run_attempt === run.run_attempt ? job.conclusion : 'mismatch') : [] };
  });
  const rules = api('rules/branches/main?per_page=100');
  const details = [...new Set(list(rules).map(r => r.ruleset_id).filter(positive))].map(id => api('rulesets/' + id));
  const settings = initial ? {} : Object.fromEntries(environments.map(key => {
    const env = api('environments/' + key);
    if (env.deployment_branch_policy?.custom_branch_policies)
      env.targets = api('environments/' + key + '/deployment-branch-policies?per_page=100');
    return [key, env];
  }));
  const result = assessSettings({ branch: api('branches/main'), rules, details, settings,
    mode: api('actions/variables/PHOENIX_REVIEW_MODE'),
    classic: api('branches/main/protection'), policy: api('actions/permissions/workflow'), repoInfo, runs: recent,
    registry: initial ? {} : get('users/ivanzhao299/packages/container/phoenix-erp-v3%2Fpilot') });
  return initial ? initialCheck(result) : result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length > 2 && (process.argv.length !== 3 || !['--plan','--plan-single','--initial-check','--release-check'].includes(process.argv[2])))
    throw Error('Expected no argument for read-only inspection or --plan / --plan-single for offline JSON, --initial-check for sole-maintainer protection, or --release-check for the main SHA');
  const result = ['--plan','--plan-single'].includes(process.argv[2]) ? plan(process.argv[2] === '--plan-single') : inspect(read, process.argv[2] === '--initial-check');
  if (process.argv[2] === '--release-check') {
    if (process.env.GITHUB_REF !== 'refs/heads/main' || process.env.GITHUB_REPOSITORY !== repo ||
        !hash(process.env.GITHUB_SHA) || process.env.GITHUB_SHA !== result.head) {
      result.holds.push('STALE_RELEASE');
      result.status='HOLD';
    }
  }
  console.log(JSON.stringify(result, null, 2));
  if (result.holds?.length) process.exitCode = 3;
}
