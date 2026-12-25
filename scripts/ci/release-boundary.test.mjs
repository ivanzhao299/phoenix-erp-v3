import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { load } from 'js-yaml';

const read = file => readFileSync(new URL('../../' + file, import.meta.url), 'utf8');
const source = read('.github/workflows/deploy.yml');
const workflow = name => load(read('.github/workflows/' + name + '.yml'));
const { jobs } = load(source);

test('CSS uses the verified Web route, with no independent deployment or host override', () => {
  assert.doesNotMatch(source, /fast-css|static-overrides|appleboy\/scp-action/);
  const filters = load(jobs['detect-changes'].steps.find(s => s.id === 'changes').with.filters);
  assert.ok(filters.web_only.includes('apps/web/**'));
  assert.doesNotMatch(JSON.stringify(filters.web_only), /!.*runtime-design-system/);
  const nginx = read('nginx/erp.eggslao.com.conf');
  assert.doesNotMatch(nginx, /static-overrides/);
  assert.match(nginx, /X-RDS-Source\s+"web-image"/);
  for (const fragment of ['X-RDS-Source:', 'web-image', 'sha256sum "apps/web/public/$css"',
    '127.0.0.1:3000/$css', 'https://erp.eggslao.com/$css', 'HOLD_NGINX_RECOVERY_REQUIRED'])
    assert.ok(source.includes(fragment), fragment);
});

test('legacy release requires protected main, approved revision and successful build, never a skipped resume', () => {
  const deploy = jobs.deploy;
  for (const clause of ["github.event_name == 'workflow_dispatch'", "github.ref == 'refs/heads/main'",
    'github.ref_protected == true', 'vars.PHOENIX_LEGACY_RELEASE_SHA == github.sha',
    'inputs.approve_production == true', '!inputs.modern_schema_resume_owner',
    'inputs.modern_schema_release != true', "needs.detect-changes.outputs.held_receipt_only != 'true'",
    "needs.build-push.result == 'success'", 'inputs.skip_deploy != true'])
    assert.ok(deploy.if.includes(clause), clause);
  assert.doesNotMatch(deploy.if, /skipped/);
  assert.match(jobs['build-push'].if, /needs\.test\.result == 'success'/);
  assert.doesNotMatch(jobs['build-push'].if, /skipped/);
});

test('archived store and office runner are separate, protected manual targets', () => {
  const store = workflow('store-v1-3-production-rollout');
  const office = workflow('deploy-smart-park-runner-204');
  for (const item of [store, office]) {
    assert.deepEqual(Object.keys(item.on), ['workflow_dispatch']);
    const [job] = Object.values(item.jobs);
    assert.match(job.if, /github\.ref == 'refs\/heads\/main' && github\.ref_protected == true/);
    assert.match(job.if, /_SHA == github\.sha/);
    assert.doesNotMatch(JSON.stringify(job), /secrets\.DEPLOY_(?:PROXY_)?SSH_KEY/);
  }
  assert.deepEqual(store.on.workflow_dispatch.inputs.phase.options, ['preflight']);
  assert.equal(store.jobs.execute.environment, 'production-readonly');
  const command = store.jobs.execute.steps.find(s => s.with?.script).with.script;
  assert.equal(command.match(/docker compose exec/g)?.length, 1);
  assert.match(command, /default_transaction_read_only=on/);
  assert.equal(office.jobs.deploy.environment, 'smart-park-204');
  assert.match(office.jobs.deploy.if, /inputs\.enable_auto_release != true/);
  for (const doc of [store, office, { jobs }])
    for (const job of Object.values(doc.jobs))
      for (const step of job.steps || [])
        if (step.uses && !step.uses.startsWith('./')) assert.match(step.uses, /@[a-f0-9]{40}$/);
});
