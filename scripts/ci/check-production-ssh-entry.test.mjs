import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';
import {validateProductionSshEntries,validateRestorationSshEntry,APPROVED_PRODUCTION_SSH} from './check-production-ssh-entry.mjs';
const workflow=fs.readFileSync(new URL('../../.github/workflows/deploy.yml',import.meta.url),'utf8');
test('the sole production SSH entry binds approved direct address, port and public key fingerprint',()=>{assert.equal(validateProductionSshEntries(workflow).length,1);});
for(const [kind,mutate] of [
 ['different host',s=>s.replace("host: '47.236.122.224'","host: '192.0.2.1'")],
 ['unresolved host secret',s=>s.replace("host: '47.236.122.224'",'host: ${{ secrets.DEPLOY_HOST }}')],
 ['different port',s=>s.replace('port: 22','port: 2222')],
 ['missing fingerprint',s=>s.replace("          fingerprint: '"+APPROVED_PRODUCTION_SSH.fingerprint+"'\n",'')],
 ['wrong fingerprint',s=>s.replace(APPROVED_PRODUCTION_SSH.fingerprint,'SHA256:UNAPPROVED')],
 ['proxy',s=>s.replace('          port: 22','          proxy_host: ${{ secrets.DEPLOY_PROXY_HOST }}\n          port: 22')],
 ['duplicate host',s=>s.replace("          host: '47.236.122.224'","          host: '47.236.122.224'\n          host: '192.0.2.1'")],
 ['extra entry',s=>s+"\n      - uses: appleboy/ssh-action@v1\n        with:\n          host: '47.236.122.224'\n          port: 22\n          fingerprint: '"+APPROVED_PRODUCTION_SSH.fingerprint+"'\n"]
])test('rejects '+kind,()=>assert.throws(()=>validateProductionSshEntries(mutate(workflow)),/PRODUCTION_SSH_ENTRY_HOLD=/));
test('approval metadata is fixed public material and is not loaded from runtime credentials',()=>{assert.deepEqual(Object.keys(APPROVED_PRODUCTION_SSH),['host','port','fingerprint']);assert.ok(Object.isFrozen(APPROVED_PRODUCTION_SSH));});

test('accepts a dash uses step with equivalently aligned with keys',()=>{
  const changed=workflow.replace(/      - name: Deploy via SSH\n        if: (.+)\n        uses: appleboy\/ssh-action@0ff4204d59e8e51228ff73bce53f80d53301dee2/,
    '      - uses: appleboy/ssh-action@0ff4204d59e8e51228ff73bce53f80d53301dee2\n        if: $1');
  assert.notEqual(changed,workflow);
  assert.equal(validateProductionSshEntries(changed).length,1);
});
test('rejects changing an action ref independently of transport fields',()=>{assert.throws(()=>validateProductionSshEntries(workflow.replace('appleboy/ssh-action@0ff4204d59e8e51228ff73bce53f80d53301dee2','appleboy/ssh-action@unreviewed')),/ACTION_REF_NOT_APPROVED/);});
test('unrecognized quoted extra action cannot escape the inventory through a parsing mismatch',()=>{assert.throws(()=>validateProductionSshEntries(workflow+"\n      - uses: 'appleboy/ssh-action@v1'\n"),/PRODUCTION_SSH_ENTRY_HOLD=/);});
test('rejects undefined aliases and incomplete anchor nodes',()=>{assert.throws(()=>validateProductionSshEntries(workflow+"\n      - *ssh_step\n"),/PRODUCTION_SSH_ENTRY_HOLD=/);assert.throws(()=>validateProductionSshEntries(workflow+"\n      - &ssh_step\n"),/PRODUCTION_SSH_ENTRY_HOLD=/);});

test('actual YAML job alias with dotted name cannot hide another SSH connection',()=>{const changed=workflow.replace('  deploy:\n','  deploy: &release.job\n')+'\n  deploy-copy: *release.job\n';assert.notEqual(changed,workflow);assert.throws(()=>validateProductionSshEntries(changed),/ENTRY_INVENTORY_CHANGED/);});
test('valid shared fingerprint scalar is checked after YAML alias resolution',()=>{
  const line="fingerprint: '"+APPROVED_PRODUCTION_SSH.fingerprint+"'";
  const changed=workflow.replace('env:\n',"env:\n  KNOWN_KEY: &approved_key '"+APPROVED_PRODUCTION_SSH.fingerprint+"'\n")
    .replace(line,'fingerprint: *approved_key');
  assert.equal(validateProductionSshEntries(changed).length,1);
});
test('YAML merge keys, cycles, multiple documents and custom tags fail closed without exposing parser values',()=>{for(const changed of [workflow.replace("          host: '47.236.122.224'","          <<: { host: evil }\n          host: '47.236.122.224'"),workflow+'\n---\nsecret: SENTINEL\n',workflow+'\nunsafe: !!js/function SENTINEL\n','jobs: &root { cyclic: { steps: [*root] } }'])assert.throws(()=>validateProductionSshEntries(changed),error=>/^PRODUCTION_SSH_ENTRY_HOLD=[A-Z_]+$/.test(error.message)&&!error.message.includes('SENTINEL'));});

const restoration=fs.readFileSync(new URL('../../.github/workflows/chanjet-readonly-restoration.yml',import.meta.url),'utf8');
test('restoration has one approved SSH entry in its protected restore job',()=>{
  const [entry]=validateRestorationSshEntry(restoration);
  assert.equal(entry.job,'restore');assert.equal(entry.action,'appleboy/ssh-action@0ff4204d59e8e51228ff73bce53f80d53301dee2');
});
for(const [kind,mutate] of [
  ['host secret regression',s=>s.replace("host: '47.236.122.224'",'host: ${{ secrets.DEPLOY_HOST }}')],
  ['port secret regression',s=>s.replace('port: 22','port: ${{ secrets.DEPLOY_PORT || 22 }}')],
  ['missing fingerprint',s=>s.replace("          fingerprint: '"+APPROVED_PRODUCTION_SSH.fingerprint+"'\n",'')],
  ['wrong fingerprint',s=>s.replace(APPROVED_PRODUCTION_SSH.fingerprint,'SHA256:UNAPPROVED')],
  ['proxy key alone',s=>s.replace('          port: 22','          port: 22\n          proxy_key: ${{ secrets.DEPLOY_PROXY_SSH_KEY }}')],
  ['different action',s=>s.replace('appleboy/ssh-action@0ff4204d59e8e51228ff73bce53f80d53301dee2','appleboy/scp-action@v1')],
  ['different job',s=>s.replace('  restore:\n','  unprotected:\n')],
  ['aliased second job',s=>s.replace('  restore:\n','  restore: &copy\n')+'\n  duplicate: *copy\n'],
  ['duplicate host',s=>s.replace("          host: '47.236.122.224'","          host: '47.236.122.224'\n          host: '192.0.2.1'")],
  ['merge key',s=>s.replace("          host: '47.236.122.224'","          <<: {host: evil}\n          host: '47.236.122.224'")]
])test('restoration rejects '+kind,()=>{
  const changed=mutate(restoration);assert.notEqual(changed,restoration);
  assert.throws(()=>validateRestorationSshEntry(changed),/^Error: PRODUCTION_SSH_ENTRY_HOLD=[A-Z_]+$/);
});
test('deploy and restoration inventories cannot substitute for one another',()=>{
  assert.throws(()=>validateRestorationSshEntry(workflow),/RESTORATION_ENTRY_INVENTORY_CHANGED/);
  assert.throws(()=>validateProductionSshEntries(restoration),/ENTRY_INVENTORY_CHANGED/);
});
