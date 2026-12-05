import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { assertDisconnectedOpenParticipant, assertFullStrandedRuntimeBinding, assertStrandedFenceBinding } from './reconcile-background-control.mjs';

const script = fs.readFileSync(path.join(import.meta.dirname, 'reconcile-background-control.mjs'), 'utf8');
const workflow = fs.readFileSync(path.join(import.meta.dirname, '..', '..', '.github', 'workflows', 'production-background-reconciliation.yml'), 'utf8');

test('background control reconcile reports a bounded stage for every hold', () => {
  assert.match(script, /BACKGROUND_RECONCILIATION_STAGE=/);
  assert.match(script, /_AT_\$\{stage\}/);
  for (const stage of ['VERIFY_CONTEXT', 'CHECKOUT', 'REMOTE_MAIN', 'STATE_BINDING', 'DEPLOYMENT_STATE', 'HOLD_SHAPE', 'RUNTIME_BINDING', 'CLEAR_HOLD', 'COMPLETE']) {
    assert.match(script, new RegExp(`mark\\('${stage}'\\)`));
  }
});

test('background control reconcile only ever clears an inspected, stranded hold', () => {
  // Deletion is restricted to the two stranded phases; an OPEN record is never touched.
  assert.match(script, /\['FENCED', 'CODE_HOLD'\]\.includes\(record\.phase\)/);
  // A crash before the public deny published is provable only when no manifest exists.
  assert.match(script, /record\.phase === 'PUBLISHING_FENCE' && !manifest/);
  // A live floor equal to the held target must go through deployment recovery, not deletion.
  assert.match(script, /TARGET_ACTIVE_USE_DEPLOYMENT_RECOVERY/);
  // In-flight deployment state is a hard hold.
  assert.match(script, /transaction\.json/);
  // Runtime must still match the pinned floor before any deletion.
  assert.match(script, /expectedApi = fullRecord \|\| descendantReanchor \? active\.active\.api\.revision : floor\.floorSha/);
  // Inspect never reaches mutation: it exits before the phase checks.
  assert.match(script, /if \(mode === 'inspect'\) \{[\s\S]*?process\.exit\(0\);/);
});

test('background control reconciliation workflow is dispatch-gated and stages reviewed helpers', () => {
  assert.match(workflow, /RECONCILE_PRODUCTION_BACKGROUND_CONTROL/);
  assert.match(workflow, /expected_main_sha/);
  assert.match(workflow, /cd \/data\/phoenix-erp/);
  assert.match(workflow, /PRODUCTION_CONTROL_BOOTSTRAP_B64/);
  assert.match(workflow, /git_safe show "\$TARGET_SHA:scripts\/ops\/\$helper"/);
  // The protected helper owns the checkout change for reconcile.
  assert.match(workflow, /case "\$PHASE" in inspect\|revive-participant\|revive-disconnected-open\)/);
  assert.match(workflow, /;; reconcile\)\n\s*#[^\n]*\n\s*;; \*\)/);
  assert.match(workflow, /git_safe merge --ff-only "\$TARGET_SHA"/);
  assert.match(workflow, /SESSION_OWNER,EXPECTED_FENCE_TARGET_SHA,DEAD_RUN_ID/);
  assert.match(workflow, /if \[ "\$PHASE" = "reconcile" \]; then\n\s*\[\[ "\$SESSION_OWNER" =~ [^\n]+\n\s*\[\[ "\$EXPECTED_FENCE_TARGET_SHA" =~ /);
});

test('stranded fence cleanup requires both approved values under the production lock', () => {
  const owner = '123-1';
  const target = 'a'.repeat(40);
  const record = { owner, targetSha: target };
  assert.doesNotThrow(() => assertStrandedFenceBinding(record, owner, target));

  for (const [requestedOwner, requestedTarget] of [
    ['123-2', target],
    [owner, 'b'.repeat(40)],
    ['', target],
    [owner, ''],
    [owner, target.slice(0, 8)],
  ]) {
    assert.throws(() => assertStrandedFenceBinding(record, requestedOwner, requestedTarget), /HOLD_STRANDED_FENCE_BINDING/);
  }
  assert.match(script, /if \(mode === 'reconcile'\) hold\('STRANDED_FENCE_NOT_FOUND'\)/);
  const lock = script.indexOf('verifyContext(root, stateDirectory);');
  const binding = script.indexOf('assertStrandedFenceBinding(record, process.env.SESSION_OWNER, process.env.EXPECTED_FENCE_TARGET_SHA);');
  const checkout = script.indexOf("git(['merge', '--ff-only', targetSha]);");
  const clearHold = script.indexOf("mark('CLEAR_HOLD');", binding);
  assert.ok(lock !== -1 && lock < binding && binding < checkout && checkout < clearHold);
});

test('stranded full release retains separate prior API and Web runtime pins', () => {
  const floor = 'a'.repeat(40), api = 'b'.repeat(40), web = 'c'.repeat(40), target = 'd'.repeat(40);
  const record = { owner: '123-1', previousFloorSha: api, previousWebRevision: web, targetSha: target,
    deployMode: 'full', configFloorSha: floor };
  const active = { floorSha: floor, active: { api: { revision: api, imageId: 'sha256:' + '1'.repeat(64) },
    web: { revision: web, imageId: 'sha256:' + '2'.repeat(64) } } };
  const floorRecord = { floorSha: floor };
  assert.equal(assertFullStrandedRuntimeBinding(record, floorRecord, active, structuredClone(active.active)), true);
  assert.throws(() => assertFullStrandedRuntimeBinding({ ...record, previousWebRevision: api }, floorRecord, active, active.active), /FULL_SPLIT_WEB_BINDING/);
  assert.throws(() => assertFullStrandedRuntimeBinding(record, floorRecord, active, { ...active.active,
    web: { ...active.active.web, imageId: 'sha256:' + '3'.repeat(64) } }), /FULL_RUNTIME_BINDING/);
  assert.throws(() => assertFullStrandedRuntimeBinding(record, { floorSha: 'e'.repeat(40) }, active, active.active), /FULL_RUNTIME_BINDING/);
  const apiRecord = { owner: record.owner, previousFloorSha: api, targetSha: target, deployMode: 'api' };
  assert.equal(assertFullStrandedRuntimeBinding(apiRecord, floorRecord, active, active.active), false);
  assert.match(script, /if \(fullRecord\) assertFullStrandedRuntimeBinding\(record, floor, active, actual\)/);
});

test('participant revival is the only reset for an invisible generation watermark', () => {
  // The stranded session leaves an in-memory manifest watermark that no file
  // can express; only a stateless API restart accepts a fresh generation.
  assert.match(script, /revive-participant/);
  assert.match(script, /docker', \['restart', 'phoenix-v3-api'\]/);
  assert.match(script, /REVIVE_WITH_RECORD_CLEAR_FIRST/);
  assert.match(script, /REVIVE_UNHEALTHY/);
  // Standard revival still refuses an existing control record.
  assert.match(script, /!openRecovery && fs\.existsSync\(recordPath\)/);
  // Revival never touches the production checkout.
  assert.match(script, /BACKGROUND_RECONCILIATION=REVIVED[^\n]+\n\s*process\.exit\(0\);/);
});

test('clearing a hold persists the generation high-water mark', () => {
  // The next fence must continue above every generation a live participant
  // may still watermark, otherwise it is rejected as MANIFEST_GENERATION_REPLAY.
  assert.match(script, /background-generation\.json/);
  assert.match(script, /phoenix\.background-generation\/1/);
  assert.match(script, /Math\.max\(record\.generation, manifest\?\.generation \?\? 0\)/);
  assert.match(script, /atomicState\(generationFile/);
});


test('disconnected OPEN recovery accepts only the bound, idle and poisoned API', () => {
  const targetSha = 'a'.repeat(40), containerId = 'b'.repeat(64);
  const bootId = '11111111-1111-4111-8111-111111111111';
  const manifest = { phase: 'OPEN', targetSha, owner: '123-1', generation: 9,
    participants: [{ containerId, bootId, revision: targetSha }] };
  const record = { ...manifest, manifestDigest: createHash('sha256').update(JSON.stringify(manifest)).digest('hex') };
  const active = { active: { api: { revision: targetSha }, web: { revision: targetSha } } };
  const before = { bootId, owner: manifest.owner, generation: manifest.generation, protocolVersion: 1,
    phase: 'HOLD', poisoned: true, stopping: false, inFlight: 0, pendingChildren: 0, taskGraphs: 0,
    controlSession: { connected: false, broken: true } };
  const input = { record, manifest, active, before, containerId };
  assert.doesNotThrow(() => assertDisconnectedOpenParticipant(input));
  for (const changed of [{ manifest: { ...manifest, generation: 10 } }, { record: { ...record, phase: 'FENCED' } },
    { containerId: 'c'.repeat(64) }, { before: { ...before, poisoned: false } },
    { before: { ...before, controlSession: { connected: true, broken: false } } },
    { before: { ...before, taskGraphs: 1 } }]) {
    assert.throws(() => assertDisconnectedOpenParticipant({ ...input, ...changed }), /BACKGROUND_RECONCILIATION=HOLD/);
  }
});
