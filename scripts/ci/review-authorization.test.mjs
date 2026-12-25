import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspect, authorize } from './review-authorization.mjs';
const repo = { full_name:'ivanzhao299/phoenix-erp-v3' };
const base = 'a'.repeat(40), head = 'b'.repeat(40), merge = 'c'.repeat(40);
function fixture() {
  const approval = id => ({ id, user:{ type:'User', id }, state:'APPROVED',
    body:'phoenix-review '+head+' freeze security',commit_id:head, submitted_at:'2026-12-25T07:00:00Z' });
  return {
    owners:{ freeze:'2', security:'3,4' },
    expected:{ mode:'open', number:709, head, base },
    branch:{ name:'main', protected:true, commit:{sha:base} },
    pr:{ number:709, user:{id:1}, state:'open', draft:false, head:{repo,sha:head},
      base:{repo,ref:'main',sha:base}, labels:[{name:'reviewed-frozen-boundary'}, {name:'reviewed-security-touch'}] },
    reviews:[approval(2), approval(3)],
  };
}
test('scopes are independent and labels alone cannot authorize review', () => {
  const s = fixture();
  assert.equal(authorize(s).status,'REVIEWED');
  s.reviews.pop();
  assert.ok(authorize(s).freeze && !authorize(s).security);
  s.reviews = [];
  assert.ok(!authorize(s).freeze && !authorize(s).security);
});
test('unknown, self, obsolete, dismissed and superseded approvals do not count', () => {
  for (const change of [
    a => a.reviews[1].body='Looks good', a => a.reviews[1].body='phoenix-review '+head+' freeze',
    a => a.pr.user.id=3, a => a.owners.security='4', a => a.owners.security='3,', a => a.owners.security='3,3',
    a => a.pr.draft=true, a => a.pr.labels.pop(), a => a.pr.head.sha=base, a => a.pr.base.sha=merge,
    a => a.branch.protected=false, a => a.branch.commit.sha=merge, a => a.reviews[1].commit_id=base,
    a => a.reviews[1].user.type='Bot', a => a.reviews[1].state='DISMISSED', a => a.reviews[1].submitted_at=null,
    a => a.reviews.push({...a.reviews[1], id:8, state:'DISMISSED'}),
    a => a.reviews.push({...a.reviews[1], id:9, state:'CHANGES_REQUESTED'}),
    a => a.reviews=Array(100).fill(a.reviews[1]), a => a.expected.number=710,
    a => a.pr.head.repo={full_name:'different/repo'}, a => a.pr.base.ref='other',
  ]) {
    const a=fixture(); change(a); assert.equal(authorize(a).security,false,change.toString());
  }
});
test('read-only API errors, merge groups and ambiguous merge links cannot bypass scans', () => {
  const a=fixture();
  const event={repository:repo.full_name,name:'pull_request',number:709,head,base};
  const get = path => ({ 'pulls/709':a.pr,'pulls/709/reviews?per_page=100':a.reviews,'branches/main':a.branch })[path];
  assert.equal(inspect(event,a.owners,get).status,'REVIEWED');
  const reviewEvent={...event,name:'pull_request_review'};
  assert.equal(inspect(reviewEvent,a.owners,get).status,'REVIEWED');
  assert.equal(inspect({...reviewEvent,head:merge},a.owners,get).status,'HOLD');
  assert.equal(inspect(reviewEvent,a.owners,path => path.includes('/reviews?') ? [] : get(path)).status,'HOLD');
  for(const code of [403,404]) assert.equal(inspect(event,a.owners,()=>{throw Error(String(code))}).status,'HOLD');
  assert.equal(inspect({...event,name:'merge_group'},a.owners,get).status,'HOLD');
  const push={repository:repo.full_name,name:'push',ref:'refs/heads/main',sha:merge};
  const linked = list => path => path.startsWith('commits/') ? list : get(path);
  const prs=[{number:709}];
  assert.equal(inspect(push,a.owners,linked(prs)).status,'HOLD');
  Object.assign(a.pr,{state:'closed',merged:true,merge_commit_sha:merge});
  a.branch.commit.sha=merge;
  assert.equal(inspect(push,a.owners,linked(prs)).status,'REVIEWED');
  assert.equal(inspect(push,a.owners,linked([...prs,...prs])).status,'HOLD');
  assert.equal(inspect({...push,sha:base},a.owners,linked(prs)).status,'HOLD');
});

test('single-maintainer mode requires explicit owner scopes on the same SHA and supports revocation', () => {
  const s=fixture();
  s.owners={mode:'owner'};
  s.pr.base.repo={...repo,owner:{id:1,type:'User'}};
  const consent={...s.reviews[0],user:{id:1,type:'User'},state:'COMMENTED'};
  s.reviews=[consent];
  assert.equal(authorize(s).reason,'OWNER_SIGNOFF');
  assert.equal(authorize(s).status,'REVIEWED');
  for(const delta of [{body:'ok'},{body:'phoenix-review '+base+' freeze security'},{commit_id:merge},
    {user:{type:'User',id:2}},{state:'DISMISSED'},{state:'APPROVED'}]) {
    assert.equal(authorize({...s,reviews:[{...consent,...delta}]}).status,'HOLD');
  }
  s.reviews.push({...consent,id:44,body:'phoenix-review '+head+' security'});
  assert.ok(authorize(s).security && !authorize(s).freeze);
  s.reviews.push({...consent,id:45,body:'phoenix-review revoke'});
  assert.ok(!authorize(s).security && !authorize(s).freeze);
  s.owners.mode='independent';
  assert.equal(authorize(s).status,'HOLD');
});
