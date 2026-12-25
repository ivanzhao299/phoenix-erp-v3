import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assessSettings, bindsCheck, initialCheck, inspect, plan } from './github-readiness.mjs';

function fixture() {
  const { repo, initial, afterShadowAndIndependentReview: checks, environmentNames, actions } = plan();
  const details = [initial, checks].map((d, i) => ({ ...d, id: i + 1, source: repo }));
  const runs = [7, 6].map(id => ({ id, sha: String(id).repeat(40), event: 'push', branch: 'main',
    repository: repo, conclusion: 'success', workflow: '.github/workflows/deploy.yml',
    attempt: 1, uniqueCheck:true, verdicts: ['success'] }));
  return {
    branch: { name: 'main', commit: { sha: runs[0].sha }, protected: true },
    repoInfo: { full_name: repo, private: true },
    registry: { visibility: 'private', package_type: 'container', name: 'phoenix-erp-v3/pilot',
      repository: { full_name: repo } },
    rules: details.flatMap(d => d.rules.map(r => ({ ...structuredClone(r), ruleset_id: d.id }))), details,
    settings: Object.fromEntries(environmentNames.map(key => [key, {
      can_admins_bypass: false, deployment_branch_policy: { protected_branches: true, custom_branch_policies: false },
      protection_rules: [{ type: 'required_reviewers', prevent_self_review: true,
        reviewers: [{ type: 'User', reviewer: { id: 90 } }] }],
    }])), policy: actions, runs,
  };
}
test('the review-only plan separates initial protection from a future CI cutover', () => {
  const proposal = plan();
  assert.equal(proposal.applied, false);
  assert.equal(proposal.deploymentAllowed, false);
  assert.ok(!JSON.stringify(proposal.initial).includes('phoenix-required'));
  for (const set of [proposal.initial, proposal.afterShadowAndIndependentReview]) {
    assert.deepEqual(set.conditions.ref_name, { include: ['refs/heads/main'], exclude: [] });
    assert.deepEqual(set.bypass_actors, []);
    assert.equal(set.enforcement, 'active');
  }
  const result = assessSettings(fixture());
  assert.equal(result.status, 'INDEPENDENT_REVIEW');
  assert.equal(result.deploymentAllowed, false);
});
test('reject bypass, stale review, spoofed source, weak environment, different artifact scope and stale runs', () => {
  for (const mutate of [
    o => { o.branch.protected = false; }, o => { o.rules = {}; }, o => { o.details = []; },
    o => { o.rules.splice(0, 1); }, o => { o.rules.splice(1, 1); },
    o => { o.rules[2].parameters.require_last_push_approval = false; },
    o => { o.rules[2].parameters.dismiss_stale_reviews_on_push = false; },
    o => { o.rules[2].parameters.required_approving_review_count = 0; },
    o => { o.details[0].bypass_actors.push({actor_type:'RepositoryRole'}); },
    o => { delete o.details[1].bypass_actors; }, o => { o.details[1].enforcement = 'evaluate'; },
    o => { o.rules[3].parameters.strict_required_status_checks_policy = false; },
    o => { o.details[1].rules[0].parameters.required_status_checks[0].integration_id = 8; },
    o => { o.details[0].rules[2].parameters.dismiss_stale_reviews_on_push = false; },
    o => { o.rules[3].parameters.required_status_checks[0].integration_id = 99; },
    o => { o.settings.production.can_admins_bypass = true; },
    o => { o.settings.production.protection_rules[0].reviewers = [{}]; },
    o => { o.settings.production.protection_rules[0].prevent_self_review = false; },
    o => { delete o.settings['phoenix-candidate']; }, o => { o.registry = {unavailable:'403'}; },
    o => { o.registry.repository.full_name = 'other/source'; }, o => { o.repoInfo.private = false; },
    o => { o.policy = {unavailable:'403'}; }, o => { o.runs.reverse(); }, o => { o.runs.pop(); },
    o => { o.runs[1].sha = o.runs[0].sha; }, o => { o.runs[0].id = o.runs[1].id; },
    o => { o.runs[0].uniqueCheck = false; }, o => { o.runs[0].attempt = 2; }, o => { o.runs[1].event = 'pull_request'; },
    o => { o.runs[0].verdicts.push('success'); }, o => { o.runs[1].conclusion = 'cancelled'; },
  ]) {
    const input = fixture();
    mutate(input);
    assert.equal(assessSettings(input).status, 'HOLD', mutate.toString());
  }
});
test('classic protection must enforce reviews even for admins, without exceptions', () => {
  const o = fixture();
  o.classic = {
    enforce_admins: {enabled:true}, allow_force_pushes:{enabled:false}, allow_deletions:{enabled:false},
    required_conversation_resolution:{enabled:true}, required_pull_request_reviews: {
      ...o.rules[2].parameters, bypass_pull_request_allowances:{users:[],teams:[],apps:[]},
    }, required_status_checks: {strict:true,checks:[{context:'phoenix-required',app_id:15368}]},
  };
  o.rules = [];
  assert.equal(assessSettings(o).status,'INDEPENDENT_REVIEW');
  o.classic.required_pull_request_reviews.bypass_pull_request_allowances.users.push({id:3});
  assert.ok(assessSettings(o).holds.includes('PR_REVIEW'));
  o.classic.enforce_admins.enabled = false;
  assert.ok(assessSettings(o).holds.includes('CHECK_SOURCE'));
});
test('unreadable remote configuration returns hold without mutation or an inferred reviewer', () => {
  const result = inspect(path => {
    assert.match(path, /^(repos\/ivanzhao299\/phoenix-erp-v3|users\/ivanzhao299\/packages\/container\/)/);
    return {unavailable:'403'};
  });
  assert.equal(result.status, 'HOLD');
  assert.ok(result.holds.includes('RULES_UNKNOWN'));
  assert.equal(result.deploymentAllowed,false);
});

test('single-maintainer preview preserves a PR and no bypass, never claims a second reviewer', () => {
  const p=plan(true);
  assert.equal(p.applied,false);
  assert.equal(p.deploymentAllowed,false);
  assert.deepEqual(p.initial.bypass_actors,[]);
  assert.deepEqual(p.initial.rules.map(r=>r.type),['deletion','non_fast_forward','pull_request']);
  const pr=p.initial.rules[2].parameters;
  assert.equal(pr.required_approving_review_count,0);
  assert.equal(pr.require_last_push_approval,false);
  assert.equal(pr.required_review_thread_resolution,true);
  assert.deepEqual(p.afterShadowAndIndependentReview,plan().afterShadowAndIndependentReview);
});

test('a namesake check, even from the same application, cannot substitute the actual workflow job', () => {
  const {repo} = plan();
  const run={id:123,head_sha:'b'.repeat(40),run_attempt:1,check_suite_id:11};
  const job={name:'phoenix-required',id:456,run_id:123,run_attempt:1,head_sha:run.head_sha,
    check_run_url:'https://api.github.com/repos/'+repo+'/check-runs/22',
    html_url:'https://github.com/'+repo+'/actions/runs/123/job/456',conclusion:'success'};
  const check={id:22, name:job.name, details_url:job.html_url,head_sha:job.head_sha,app:{id:15368},
    check_suite:{id:11},status:'completed',conclusion:'success'};
  const assess = (checks,jobs=[job]) => bindsCheck(run,jobs,{total_count:checks.length,check_runs:checks});
  assert.equal(assess([check]),true);
  for (const defect of [{id:33},{app:{id:1}},{check_suite:{id:10}},{status:'queued'},{name:'other'},
    {head_sha:'a'.repeat(40)},{details_url:job.html_url+'0'},{conclusion:'skipped'}])
    assert.equal(assess([{...check,...defect}]),false);
  assert.equal(assess([check,check]),false);
  assert.equal(assess([check],[job,job]),false);
  assert.equal(assess([check],[{...job,run_attempt:2}]),false);
  assert.equal(bindsCheck(run,[job],{total_count:2,check_runs:[check]}),false);
});

test('a zero-review PR policy only matches an explicitly selected owner profile on a personal repository', () => {
  const a=fixture();
  Object.assign(a.rules[2].parameters,plan(true).initial.rules[2].parameters);
  Object.assign(a.details[0].rules[2].parameters,plan(true).initial.rules[2].parameters);
  assert.ok(assessSettings(a).holds.includes('PR_REVIEW'));
  a.mode=plan(true).reviewModeVariable;
  a.repoInfo.owner={id:9,type:'User'};
  const production=a.settings.production.protection_rules[0];
  production.reviewers=[{type:'User',reviewer:{id:8}}];
  assert.ok(assessSettings(a).holds.includes('PRODUCTION_OWNER'));
  production.reviewers[0].reviewer.id=9;
  assert.equal(assessSettings(a).status,'OWNER_REVIEW');
  assert.equal(assessSettings(a).deploymentAllowed,false);
  production.reviewers.push({type:'User',reviewer:{id:8}});
  assert.ok(assessSettings(a).holds.includes('PRODUCTION_OWNER'));
  a.repoInfo.owner.type='Organization';
  assert.ok(assessSettings(a).holds.includes('PR_REVIEW'));
});

test('initial owner protection has its own read-only profile and cannot substitute a release', () => {
  const a=fixture();
  const proposal=plan(true);
  a.details=[{...proposal.initial,id:1,source:proposal.repo}];
  a.rules=structuredClone(a.details[0].rules).map(r=>({...r,ruleset_id:1}));
  a.repoInfo.owner={id:9,type:'User'};
  a.repoInfo.private=false;
  a.mode=proposal.reviewModeVariable;
  a.runs=[];
  a.settings={};
  const full=assessSettings(a);
  assert.equal(full.status,'HOLD');
  assert.ok(full.holds.includes('CHECK_SOURCE') && full.holds.includes('SHADOW_RUNS'));
  assert.equal(initialCheck(full).status,'INITIAL_PROTECTED');
  assert.equal(initialCheck(full).deploymentAllowed,false);
  for (const change of [o=>o.rules.pop(), o=>o.rules.shift(), o=>o.rules.splice(1,1),
    o=>o.details[0].bypass_actors.push({actor_id:1}), o=>o.policy={unavailable:'403'},
    o=>o.mode={}, o=>o.repoInfo.full_name='wrong/repo', o=>o.branch.protected=false,
    o=>o.rules[2].parameters.required_review_thread_resolution=false]) {
    const b=structuredClone(a); change(b);
    assert.equal(initialCheck(assessSettings(b)).status,'HOLD');
  }
  const paths=[];
  assert.equal(inspect(path=>{paths.push(path);return {unavailable:'403'};},true).status,'HOLD');
  assert.ok(!paths.some(s=>/workflows|environments|packages/.test(s)));
});
