import { test } from 'node:test';
import assert from 'node:assert/strict';
import { preload } from './pull-fixture-image.mjs';
test('an unavailable registry retries the same public fixture only, with a bounded delay',async()=>{
  const delays=[], requested=[];
  const retry=image=>{
    requested.push(image);
    return requested.length<3 ? {status:1,stderr:'unexpected status from GET: 502 Bad Gateway'} : {status:0};
  };
  assert.equal(await preload('postgres:18.6',retry,ms=>delays.push(ms)),3);
  assert.deepEqual(delays,[3000,10000]);
  assert.deepEqual(requested,Array(3).fill('postgres:18.6'));
  let n=0;
  await assert.rejects(preload('nginx:1.28-alpine',()=>{n++;return {status:1,stderr:'503 Service Unavailable'}},()=>{}),/attempt=3/);
  assert.equal(n,3);
});
test('never retry a permanent, ambiguous, permission, certificate or identity error', async()=>{
  for(const message of ['unauthorized','manifest unknown','429 Too Many Requests','x509 502 Bad Gateway','']) {
    await assert.rejects(preload('postgres:16-alpine',()=>({status:1,stderr:message}),()=>assert.fail()),/attempt=1/);
  }
  for(const image of ['node:latest','--all-tags','example.com/pg:18','nginx:1.28-alpine;echo foo'])
    await assert.rejects(preload(image,()=>assert.fail()),/UNREVIEWED/);
});
