// The two boundary checks must inspect the same diff. Missing Git data is never an empty diff.
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

function git(args) {
  return execFileSync('git', args, { encoding:'utf8', maxBuffer:16 * 1024 * 1024, stdio:['ignore','pipe','pipe'] });
}
const sha = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value) && !/^0+$/.test(value);
export function eventRange(name, event, checkout) {
  const base = ['pull_request','pull_request_review'].includes(name) ? event.pull_request?.base?.sha :
    name === 'merge_group' ? event.merge_group?.base_sha : event.before;
  const head = name === 'push' ? event.after : name === 'merge_group' ? event.merge_group?.head_sha : checkout;
  if (!['push','pull_request','pull_request_review','merge_group'].includes(name) || !sha(base) || !sha(head) ||
      checkout !== head || base === head) throw Error('Missing or inconsistent review range');
  return [base, head];
}

export function changedFiles(base, head, env = process.env, run = git) {
  const rev = ref => {
    const id = run(['rev-parse','--verify','--end-of-options',ref + '^{commit}']).trim();
    if (!sha(id)) throw Error('Unresolved review revision');
    return id;
  };
  const checkout = rev('HEAD');
  let from, to;
  if (env.GITHUB_ACTIONS === 'true') {
    if (env.GITHUB_SHA !== checkout) throw Error('Review checkout does not match the GitHub event');
    if (env.GITHUB_EVENT_NAME === 'workflow_dispatch') {
      // This is a single-commit diagnostic, never a substitute for PR validation.
      from = rev('HEAD^1');
      to = checkout;
    } else {
      const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
      [from, to] = eventRange(env.GITHUB_EVENT_NAME, event, checkout);
    }
  } else {
    const ref = base || 'main';
    from = rev(sha(ref) || ref.startsWith('refs/') || ref.startsWith('origin/') ? ref : 'refs/remotes/origin/' + ref);
    to = rev(head || 'HEAD');
    if (to !== checkout) throw Error('Check out the requested head before reviewing its contents');
  }
  const files = new Set();
  const diff = ['diff','--name-only','--no-renames','-z'];
  const committed = env.GITHUB_ACTIONS === 'true' ? [from,to] : [from + '...' + to];
  for (const args of [[...diff,...committed,'--'], [...diff,'--cached','--'], [...diff,'--'],
    ['ls-files','--others','--exclude-standard','-z','--']]) {
    const output = run(args);
    if (output && !output.endsWith('\0')) throw Error('Incomplete file inventory');
    for (const file of output.split('\0').filter(Boolean)) {
      if (/[\r\n\uFFFD]/.test(file)) throw Error('Unsupported path in review diff');
      files.add(file);
    }
  }
  return [...files].sort();
}

export function reviewText(file) {
  const parts = file.split('/');
  if (parts.some(p => !p || p === '.' || p === '..' || p === '.git')) throw Error('Invalid review path');
  for (let i = 1; i <= parts.length; i++) {
    const entry = lstatSync(resolve(...parts.slice(0,i)), {throwIfNoEntry:false});
    if (!entry) return null; // Deleted paths are still checked for frozen boundaries.
    if (entry.isSymbolicLink() || (i === parts.length && !entry.isFile()))
      throw Error('Refusing non-regular review input');
  }
  return readFileSync(file,'utf8');
}
