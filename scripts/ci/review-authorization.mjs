// Read-only. A label requests an exception. It never authenticates an approval.
import { appendFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const repository = 'ivanzhao299/phoenix-erp-v3';
const sha = v => typeof v === 'string' && /^[0-9a-f]{40}$/.test(v) && !/^0+$/.test(v);
const id = v => Number.isSafeInteger(v) && v > 0;
const labels = { freeze: 'reviewed-frozen-boundary', security: 'reviewed-security-touch' };
const deny = reason => ({ freeze: false, security: false, status: 'HOLD', reason });
function roster(text) {
  if (typeof text !== 'string' || !/^[1-9]\d*(,[1-9]\d*)*$/.test(text)) return [];
  const values = text.split(',').map(Number);
  return values.every(id) && new Set(values).size === values.length ? values : [];
}

export function authorize({ pr, reviews, branch, expected, owners }) {
  if (!id(expected?.number) || expected.number !== pr?.number || !id(pr.user?.id) ||
      pr.base?.ref !== 'main' || pr.base.repo?.full_name !== repository ||
      pr.head?.repo?.full_name !== repository || !sha(pr.head?.sha) || !sha(pr.base?.sha) ||
      !Array.isArray(pr.labels) || !Array.isArray(reviews) || reviews.length >= 100)
    return deny('INCOMPLETE_OR_FOREIGN');
  if (branch?.name !== 'main' || branch.protected !== true || !sha(branch.commit?.sha))
    return deny('MAIN_UNPROTECTED');
  if (expected.mode === 'open') {
    if (pr.state !== 'open' || pr.draft !== false || pr.head.sha !== expected.head ||
        pr.base.sha !== expected.base || branch.commit.sha !== expected.base) return deny('STALE_PR');
  } else if (expected.mode === 'merged') {
    if (pr.state !== 'closed' || pr.merged !== true || !sha(expected.merge) ||
        pr.merge_commit_sha !== expected.merge || branch.commit.sha !== expected.merge)
      return deny('STALE_MERGE');
  } else return deny('EVENT');
  const latest = new Map();
  // Opt-in single-maintainer mode: only the personal repository owner can sign for this SHA.
  // A scoped COMMENTED review is recorded separately from a GitHub APPROVED review.
  const owner = pr.base.repo.owner;
  const solo = owners?.mode === 'owner' && owner?.type === 'User' && id(owner?.id);
  let signed;
  const scope = (r,key) => typeof r?.body === 'string' &&
    new RegExp('^phoenix-review ' + pr.head.sha + ' (freeze|security|freeze security)$').test(r.body.trim()) &&
    r.body.trim().split(' ').slice(2).includes(key);
  const seen = new Set();
  // The reviews endpoint is chronological. A later dismissal must not revive an old approval.
  for (const r of reviews) {
    if (!id(r?.id) || seen.has(r.id) || !id(r.user?.id) ||
        !['APPROVED','DISMISSED','CHANGES_REQUESTED','COMMENTED','PENDING'].includes(r.state))
      return deny('REVIEW_SHAPE');
    seen.add(r.id);
    if (solo && r.user.id === owner.id && r.user.type === 'User' &&
        (r.state === 'DISMISSED' || /^phoenix-review\b/.test(r.body?.trim?.() ?? ''))) {
      signed = r.state === 'COMMENTED' && r.commit_id === pr.head.sha &&
        Number.isFinite(Date.parse(r.submitted_at)) ? r : undefined;
    }
    if (!['COMMENTED','PENDING'].includes(r.state)) latest.set(r.user.id, r);
  }
  if ([...latest.values()].some(r => r.state === 'CHANGES_REQUESTED')) return deny('CHANGES_REQUESTED');
  const approved = [...latest.values()].filter(r => r.state === 'APPROVED' &&
    r.user.type === 'User' && r.user.id !== pr.user.id && r.commit_id === pr.head.sha &&
    Number.isFinite(Date.parse(r.submitted_at)));
  const verdict = {};
  for (const [key, label] of Object.entries(labels)) {
    const actors = roster(owners?.[key]);
    verdict[key] = pr.labels.some(l => l?.name === label) &&
      (solo ? scope(signed,key) : approved.some(r => actors.includes(r.user.id) && scope(r,key)));
  }
  return { ...verdict, status: verdict.freeze && verdict.security ? 'REVIEWED' : 'HOLD',
    reason: solo ? (signed ? 'OWNER_SIGNOFF' : 'NO_OWNER_SIGNOFF') :
      approved.length ? 'SCOPED_REVIEW' : 'NO_INDEPENDENT_APPROVAL' };
}

function read(path) {
  return JSON.parse(execFileSync('gh', ['api', '--hostname', 'github.com', '--method', 'GET',
    'repos/' + repository + '/' + path], { timeout: 15000, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }));
}

export function inspect(event, owners, get = read) {
  try {
    if (event.repository !== repository) return deny('REPOSITORY');
    let expected;
    if (['pull_request', 'pull_request_review'].includes(event.name) && id(event.number) && sha(event.head) && sha(event.base)) {
      expected = { mode:'open', number:event.number, head:event.head, base:event.base };
    } else if (['push', 'workflow_dispatch'].includes(event.name) &&
        event.ref === 'refs/heads/main' && sha(event.sha)) {
      const list = get('commits/' + event.sha + '/pulls?per_page=100');
      if (!Array.isArray(list) || list.length !== 1 || !id(list[0]?.number)) return deny('MERGE_LINK');
      expected = { mode:'merged', number:list[0].number, merge:event.sha };
    } else return deny('EVENT');
    const path = 'pulls/' + expected.number;
    const reviews = get(path + '/reviews?per_page=100');
    const pr = get(path);
    const branch = get('branches/main');
    return authorize({ pr, reviews, branch, expected, owners });
  } catch { return deny('READ_ERROR'); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const ci = env.GITHUB_ACTIONS === 'true';
  const p = ci ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')).pull_request : null;
  const event = ci ? { name: env.GITHUB_EVENT_NAME, repository: env.GITHUB_REPOSITORY,
    ref: env.GITHUB_REF, sha: env.GITHUB_SHA, number: p?.number, head: p?.head?.sha, base:p?.base?.sha } :
    { name:'pull_request', repository, number:Number(process.argv[2]), head:process.argv[3], base:process.argv[4] };
  const result = inspect(event, { mode:env.PHOENIX_REVIEW_MODE, freeze:env.FREEZE_REVIEWER_IDS, security:env.SECURITY_REVIEWER_IDS });
  console.log(JSON.stringify(result));
  // No approval is the normal case for ordinary changes. The two separate scanners still decide applicability.
  if (ci) appendFileSync(env.GITHUB_OUTPUT, 'freeze=' + result.freeze + '\nsecurity=' + result.security + '\n');
  else if (result.status === 'HOLD') process.exitCode = 3;
}
