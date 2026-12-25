// Read only. Join tracked workflow definitions to an offline GitHub registry snapshot.
// No script bodies, identities, credentials or workflow inputs are emitted.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { load } from 'js-yaml';
import { inventory } from './ci-inventory.mjs';

const prefix = '.github/workflows/';
export function classify(row, yaml) {
  const wf = load(yaml);
  const jobs = Object.values(wf.jobs);
  const data = x => JSON.stringify(x);
  const remote = /\b(?:ssh|sshpass|scp|rsync)\b/i;
  const credential = /\bsecrets(?:\s*[.[]|\s*}})|"secrets":"inherit"/i;
  // Syntax-checking a file whose name ends in "-ssh.mjs" is not an SSH invocation.
  const remoteJobs = jobs.filter(job => remote.test(data(job).replace(/node --check scripts\/ops\/[a-z0-9-]+\.mjs/g, '')));
  const secretJobs = jobs.filter(job => credential.test(data(job)) || credential.test(data(wf.env || {})));
  const permissions = job => job.permissions ?? wf.permissions;
  const explicitWrite = jobs.some(j => permissions(j) === 'write-all' ||
    Object.values(permissions(j) || {}).some(p => p === 'write'));
  const fields = {
    manual: +row.events.split('|').includes('workflow_dispatch'),
    schedule: +row.events.split('|').includes('schedule'),
    writeToken: +explicitWrite,
    selfHosted: +jobs.some(j => /self-hosted/i.test(data(j['runs-on'] ?? ''))),
    remoteNoEnv: remoteJobs.filter(job => !job.environment).length,
    secretNoEnv: secretJobs.filter(job => !job.environment).length,
    noTimeout: jobs.filter(j => !j.uses && !j['timeout-minutes']).length,
    concurrency: +(!!wf.concurrency || jobs.every(j => j.concurrency)),
    upload: +jobs.some(j => (j.steps || []).some(step => /^actions\/upload-artifact@/.test(step.uses || ''))),
  };
  const file = row.file;
  let priority = 'P2', next = 'verify-scope';
  if (file === 'deploy.yml') [priority,next] = ['P0','unify-release'];
  else if (file === 'ci-security.yml') [priority,next] = ['P0','bind-review'];
  else if (file === 'ci-smoke.yml' && (row.secretRef || remoteJobs.length)) [priority,next] = ['P0','split-smoke'];
  else if (['store-v1-3-production-rollout.yml','deploy-smart-park-runner-204.yml'].includes(file))
    [priority,next] = ['P0','isolate-legacy'];
  else if (file === 'dump-prod-schema.yml') [priority,next] = ['P0','stop-log-export'];
  else if (fields.remoteNoEnv || fields.secretNoEnv || fields.selfHosted)
    [priority,next] = ['P0','verify-access'];
  else if (/(cleanup|repair|fix-|correct-|rebuild|apply|approved-execution|controlled-production-execution|production-rollout|maintenance|cutover|restore|recovery|backfill|provision)/.test(file) && !file.includes('fixture'))
    [priority,next] = ['P1','review-write-or-retire'];
  else if (remoteJobs.length || row.secretRef || fields.writeToken) [priority,next] = ['P1','verify-target'];
  else if (row.events.includes('pull_request') || /fixture|regression|^ci-/.test(file))
    [priority,next] = ['P1','reuse-ci'];
  return { ...row, ...fields, priority, next };
}

export function joinRegistry(rows, tsv) {
  const entries = new Map();
  for (const line of tsv.trim().split(/\r?\n/)) {
    const [id, path, state, ...extra] = line.split('\t');
    if (!/^[1-9]\d*$/.test(id) || !path?.startsWith(prefix) ||
        !/^[a-zA-Z0-9._-]+\.ya?ml$/.test(path.slice(prefix.length)) ||
        !/^[a-z_]+$/.test(state) || extra.length || entries.has(path.slice(prefix.length)))
      throw Error('Missing, unsafe or duplicate registry row');
    entries.set(path.slice(prefix.length), { id, state });
  }
  const result = rows.map(row => {
    const info = entries.get(row.file);
    entries.delete(row.file);
    if (!info) return { ...row, id:'', state:'not-registered', priority:'P0', next:'verify-registration' };
    if (info.state !== 'active') return { ...row, ...info, next:'retain-disabled' };
    return { ...row, ...info };
  });
  for (const [file, info] of entries)
    result.push({ file, ...info, priority:'P0', next:'registry-only' });
  return result.sort((a,b) => a.file.localeCompare(b.file,'en'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , ref, registry] = process.argv;
  if (!/^[a-f0-9]{40}$/.test(ref) || !registry) throw Error('Expected full commit SHA and GitHub workflow TSV');
  const rows = inventory(ref).map(r => classify(r, execFileSync('git', ['show',ref+':'+prefix+r.file],{encoding:'utf8'})));
  const result = joinRegistry(rows,readFileSync(registry,'utf8'));
  const keys = [...Object.keys(rows[0]),'id','state'];
  const csv = values => values.map(x => '"' + String(x ?? '').replaceAll('"','""') + '"').join(',');
  console.log(csv(keys));
  for (const row of result) console.log(csv(keys.map(key => row[key])));
}
