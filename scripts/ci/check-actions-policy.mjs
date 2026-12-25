// Static admission for tracked Actions workflows. Never print step bodies or secret values.
import { readdirSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { load, JSON_SCHEMA } from 'js-yaml';

const root = new URL('../../.github/', import.meta.url);
const lock = JSON.parse(readFileSync(new URL('action-lock.json',root)));
const allowed = new Set(Object.entries(lock).map(([key, value]) => {
  if (!/^[\w.-]+\/[\w.-]+@v\d+(\.\d+)*$/.test(key) || !/^[0-9a-f]{40}$/.test(value))
    throw Error('Invalid Actions lock');
  return key.split('@')[0] + '@' + value;
}));
const writeScopes = {
  'deploy.yml/candidate': ['packages','id-token','attestations'],
  'deploy.yml/build-push': ['packages'],
  'deploy.yml/deploy': ['id-token'],
};
const mapping = v => !!v && typeof v === 'object' && !Array.isArray(v);
const secret = text => /\bsecrets\b\s*(?:[.[]|}})|"secrets":"inherit"/i.test(
  text.replace(/\bsecrets\.GITHUB_TOKEN\b/g, ''));
const privateJobs = ['chanjet-bidirectional-boundary-audit.yml','chanjet-hold-batch-plan.yml',
  'chanjet-house-alignment.yml','chanjet-product-name-failure-diagnostic.yml','chanjet-product-name-preflight.yml'];

export function check(file, source) {
  const fail = reason => { throw Error(file + ': ' + reason); };
  let wf;
  try { wf = load(source, { schema:JSON_SCHEMA, maxAliasCount:50 }); }
  catch { fail('YAML_PARSE'); }
  if (!mapping(wf?.jobs) || !Object.keys(wf.jobs).length || !wf.on) fail('SHAPE');
  if (secret(JSON.stringify(wf.env ?? {}))) fail('GLOBAL_SECRET');
  let refs = 0;
  for (const [key, job] of Object.entries(wf.jobs)) {
    if (!mapping(job)) fail('JOB');
    const permissions = job.permissions ?? wf.permissions;
    if (!mapping(permissions)) fail('PERMISSIONS');
    for (const [scope, mode] of Object.entries(permissions)) {
      if (mode === 'none' || mode === 'read') continue;
      if (mode !== 'write' || !writeScopes[file + '/' + key]?.includes(scope)) fail('WRITE_SCOPE');
    }
    const env = job.environment?.name ?? job.environment;
    const preload = file === 'production-historical-image-preload.yml' && key === 'production_origin' &&
      env === "${{ inputs.operation == 'preload' && 'production' || 'production-readonly' }}";
    const protectedEnvironment = preload || ['production','production-readonly','production-business-write',
      'phoenix-candidate','ci-notifications'].includes(env);
    if (secret(JSON.stringify(job)) && !protectedEnvironment) fail('SECRET_ENVIRONMENT');
    if (job.uses !== undefined) {
      if (file !== 'deploy.yml' || !['security','r3-trials'].includes(key) ||
        job.uses !== './.github/workflows/' + (key === 'security' ? 'ci-security' : 'r3-single-trials') + '.yml' ||
        job.secrets != null || job.steps != null) fail('REUSABLE_WORKFLOW');
      continue;
    }
    const timeout = job['timeout-minutes'];
    const boundedDeploy = file === 'deploy.yml' && key === 'deploy' &&
      timeout === "${{ startsWith(inputs.modern_schema_resume_owner, 'approve1123-') && 360 || inputs.modern_schema_resume_owner == 'inspect1123' && 275 || inputs.modern_schema_release && 230 || 40 }}";
    if (!boundedDeploy && (!Number.isInteger(timeout) || timeout <= 0 || timeout > 360)) fail('TIMEOUT');
    if (!Array.isArray(job.steps) || !job.steps.length) fail('STEPS');
    for (const step of job.steps) {
      if (!mapping(step)) fail('STEP');
      if (step.uses === undefined) continue;
      if (!allowed.has(step.uses)) fail('ACTION_NOT_LOCKED');
      if (/^appleboy\/(ssh|scp)-action@/.test(step.uses) && !protectedEnvironment) fail('TRANSPORT_ENVIRONMENT');
      refs++;
    }
  }
  if (privateJobs.includes(file)) {
    const guard = wf.jobs.authorize?.steps?.[0];
    if (guard?.run !== 'exit 1' || !guard.if?.includes('!github.ref_protected') ||
        !guard.if.includes('!github.event.repository.private') ||
        !guard.if.includes('vars.PHOENIX_READONLY_SHA != github.sha') ||
        !guard.if.includes("github.ref != 'refs/heads/main'") ||
        Object.entries(wf.jobs).some(([key,j]) => key !== 'authorize' &&
          (j.needs !== 'authorize' || j.environment !== 'production-readonly'))) fail('READONLY_GUARD');
  }
  return { jobs:Object.keys(wf.jobs).length, refs };
}

export function audit() {
  const dir = new URL('workflows/',root);
  let jobs=0, refs=0;
  const files = readdirSync(dir).filter(f => /\.ya?ml$/i.test(f));
  if (!files.length) throw Error('No workflow files');
  for (const f of files) {
    const r = check(f, readFileSync(new URL(f,dir),'utf8'));
    jobs+=r.jobs;
    refs+=r.refs;
  }
  return { files:files.length, jobs, refs, locked:allowed.size };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log('ACTIONS_POLICY=PASS', JSON.stringify(audit()));
