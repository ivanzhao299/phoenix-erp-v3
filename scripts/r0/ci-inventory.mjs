// Offline, read-only inventory. Never emit workflow bodies or credential names.
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const { load } = createRequire(import.meta.url)('js-yaml');
const dir = '.github/workflows/';
export function inspect(file, source) {
  const workflow = load(source, { maxAliasCount: 50 });
  const trigger = workflow?.on;
  const events = typeof trigger === 'string' ? [trigger] : Array.isArray(trigger) ? trigger : Object.keys(trigger ?? {});
  const jobs = Object.values(workflow?.jobs ?? {});
  if (!events.length || !jobs.length) throw Error('Invalid workflow ' + file);
  const actions = jobs.flatMap(j => [j.uses, ...(j.steps ?? []).map(s => s.uses)])
    .filter(ref => ref && !ref.startsWith('./'));
  const text = JSON.stringify(workflow);
  return {
    file, events: events.sort().join('|'), jobs: jobs.length,
    pathFilter: Number(events.some(e => trigger[e]?.paths || trigger[e]?.['paths-ignore'])),
    secretRef: Number(/\bsecrets(?:\s*\.|\s*\[|\s*}})|"secrets":"inherit"/i.test(text)),
    environmentJobs: jobs.filter(j => j.environment).length,
    explicitToken: Number(workflow.permissions != null || jobs.every(j => j.permissions != null)),
    actionRefs: actions.length,
    unpinnedRefs: actions.filter(ref => !/@(?:sha256:[a-f0-9]{64}|[a-f0-9]{40})$/i.test(ref)).length,
    remoteHint: Number(/\b(?:ssh|scp|rsync|sshpass)\b/i.test(text)),
    dbHint: Number(/\b(?:pg_dump|pg_restore|psql|typeorm|migration|migrate)\b/i.test(text)),
    r0Hint: Number(/scripts\/r0\/|build:r0|Dockerfile\.pilot/.test(text)),
  };
}
export function inventory(ref) {
  if (ref && !/^[0-9a-f]{40}$/.test(ref)) throw Error('Expected a full commit id');
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
  const files = ref ? git('ls-tree', '--name-only', ref + ':' + dir.slice(0, -1)).split('\n') : readdirSync(dir);
  return files.filter(f => /\.ya?ml$/i.test(f)).sort().map(file =>
    inspect(file, ref ? git('show', ref + ':' + dir + file) : readFileSync(dir + file, 'utf8')));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const rows = inventory(process.argv[2]);
  const csv = values => values.map(x => '"' + String(x).replaceAll('"', '""') + '"').join(',');
  console.log(csv(Object.keys(rows[0])));
  for (const row of rows) console.log(csv(Object.values(row)));
}
