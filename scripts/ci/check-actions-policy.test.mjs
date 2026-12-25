import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { load } from 'js-yaml';
import { compare } from './sdlc-drift.mjs';
import { check, audit } from './check-actions-policy.mjs';
const read = file => readFileSync(new URL('../../.github/workflows/' + file,import.meta.url),'utf8');

test('every workflow and job is covered, including historical workflows', () => {
  const result=audit();
  assert.ok(result.files>=109 && result.jobs>=result.files && result.refs>=result.files && result.locked>=1);
});
test('reject mutable or unfamiliar references, escalated scopes, secret inheritance, missing timeouts', () => {
  const name='ci-smoke.yml';
  const src=read(name);
  const ref=/actions\/checkout@[0-9a-f]{40}/;
  for(const s of [
    src.replace(ref,'actions/checkout@v5'),src.replace(ref,'actions/checkout@'+'a'.repeat(40)),
    src.replace(ref,'./unreviewed-action'),src.replace(ref,'another/action@'+'a'.repeat(40)),
    src.replace('contents: read','contents: write'),src.replace('permissions:', 'unrelated:'),
    src.replace('timeout-minutes: 5','timeout-minutes: 0'),src.replace('timeout-minutes: 5',''),
    src.replace('runs-on:', 'secrets: inherit\n    runs-on:'),
    src.replace('runs-on:', 'env: { KEY: "${{ secrets.PROBE }}" }\n    runs-on:'),
    src.replace('runs-on:', 'env: { KEY: "${{ secrets[inputs.name] }}" }\n    runs-on:'),
  ]) { assert.notEqual(s,src); assert.throws(()=>check(name,s)); }
});
test('retired remote jobs fail without retrieving credentials or calling a repository script', () => {
  for(const name of ['dump-prod-schema','probe-office-runner-host','chanjet-product-name-preflight-failure-diagnostic']) {
    const text=read(name+'.yml'), w=load(text);
    assert.deepEqual(w.permissions,{});
    assert.deepEqual(Object.keys(w.jobs),['retired']);
    assert.equal(w.jobs.retired.steps.length,1);
    assert.match(w.jobs.retired.steps[0].run,/^echo '::error::RETIRED_ENTRY_HOLD[^\n]*'\nexit 1\n$/);
    assert.doesNotMatch(text,/secrets|base64|pg_dump|ssh-action|checkout|continue-on-error/i);
  }
});
test('approval job reads the baseline, and no label or push grants a direct override', () => {
  const w=load(read('ci-security.yml'));
  const auth=w.jobs.authorization;
  assert.deepEqual(auth.permissions,{contents:'read','pull-requests':'read'});
  assert.equal(auth.steps.length,2);
  assert.equal(auth.steps[0].with['persist-credentials'],false);
  assert.match(auth.steps[0].with.ref,/pull_request\.base\.sha/);
  assert.doesNotMatch(JSON.stringify(auth),/head\.sha|pull_request_target|secrets\./);
  assert.equal(auth.steps[1].run,'node scripts/ci/review-authorization.mjs');
  assert.equal(w.jobs.security.needs,'authorization');
  for(const key of ['freeze','security']) {
    const values=w.jobs.security.steps.map(s=>s.env?.['ALLOW_'+key.toUpperCase()+'_TOUCH']).filter(Boolean);
    assert.deepEqual(values,Array(2).fill("${{ needs.authorization.outputs."+key+" == 'true' }}"));
  }
  assert.deepEqual(w.on.pull_request.types,load(read('deploy.yml')).on.pull_request.types);
  assert.deepEqual(w.on.pull_request_review,load(read('deploy.yml')).on.pull_request_review);
  assert.match(auth.steps[0].if,/pull_request_review/);
  assert.match(auth.steps[0].with.ref,/pull_request_review/);
});
test('private maintenance guard rejects pilot writes and cannot be bypassed by an unguarded job', () => {
  const name='chanjet-house-alignment.yml', s=read(name);
  assert.doesNotMatch(s,/CREATE_HOUSE_PROJECT_CANARY|approve_pilot|project-pilot/);
  assert.throws(()=>check(name,s.replace('needs: authorize','')));
  assert.throws(()=>check(name,s.replace('!github.ref_protected','false')));
  assert.throws(()=>check(name,s.replace('production-readonly','untrusted')));
});

test('registry drift rejects disabled controls, revived operations, reused IDs and unknown entries', () => {
  const files=['ci-security.yml','production-retired-image-cleanup-20261212.yml'];
  const local=files.map(file=>({file,jobs:1}));
  const tsv=['1\t.github/workflows/'+files[0]+'\tactive','2\t.github/workflows/'+files[1]+'\tdisabled_manually'].join('\n');
  const pins={[files[0]]:{id:'1',state:'active'},[files[1]]:{id:'2',state:'disabled_manually'}};
  assert.deepEqual(compare(local,tsv,pins).holds,[]);
  assert.ok(compare(local,tsv.replace('1\t','44\t'),pins).holds.includes('REGISTRY_BINDING'));
  assert.ok(compare(local,tsv,{...pins,'phoenix-oidc-runner-probe.yml':{id:'4',state:'active'}})
    .holds.includes('REGISTRY_BINDING'));
  for(const bad of [tsv.replace('active','disabled_manually'), tsv.replace('disabled_manually','active'),
    tsv.replace('2\t','1\t'),tsv.split('\n')[0],tsv+'\n3\t.github/workflows/new.yml\tactive'])
    assert.ok(compare(local,bad,pins).holds.length);
});
