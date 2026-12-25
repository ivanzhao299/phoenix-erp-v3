import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { partitionRehearsalInventory, admissionMigration, featureMigrations } from './typeorm-ledger-rehearsal-inventory.mjs';

test('runtime rehearsal is disposable and uses the real TypeORM CLI', () => {
  const source = fs.readFileSync('scripts/ci/run-typeorm-ledger-runtime-compatibility-fixture.mjs', 'utf8');
  assert.match(source, /migration:show/);
  assert.match(source, /migration:run/);
  assert.match(source, /DropHouseOwnershipRedundantColumns1787647200000/);
  assert.match(source, /LEGACY_BRIDGE_REMAINS_ABSENT=PASS/);
  assert.match(source, /ledger-preflight\.mjs/);
  assert.doesNotMatch(source, /bridge-schema-migrations-to-typeorm\.sh\s+--apply/);
});

test('the rehearsal invokes the preflight with the candidate ledger inventory and classifies its output', () => {
  // the historical UNPARSEABLE_PREFLIGHT_OUTPUT was a deterministic
  // invocation crash: the preflight requires --inventory and the rehearsal
  // did not pass one, so it crashed before evaluating and its human crash
  // line failed the old JSON-parse fallback
  const source = fs.readFileSync('scripts/ci/run-typeorm-ledger-runtime-compatibility-fixture.mjs', 'utf8');
  assert.match(source, /'--db-mode',\s*'ci'/);
  assert.match(source, /'--inventory',\s*inventoryFile/);
  assert.match(source, /candidate-ledger-inventory\.json/);
  // the inventory payload carries the production-identical shape
  assert.match(source, /canonicalTypeorm:\s*entries\.map/);
  assert.match(source, /canonicalLegacy:\s*legacyFiles/);
  assert.match(source, /retiredTypeorm:\s*retiredRegistry/);
  // stdout/stderr are captured separately and classified by the shared,
  // tested classifier — never concatenated before a JSON.parse
  assert.match(source, /classifyPreflightOutput\(preflight\)/);
  assert.match(source, /stdout:\s*error\.stdout \?\? ''/);
  const classifier = fs.readFileSync('scripts/ci/ledger-preflight-output-classify.mjs', 'utf8');
  assert.match(classifier, /JSON\.parse\(stdoutText\)/); // stdout alone — stderr never mixed into the parse
  assert.match(classifier, /evaluation\.pass === true/);
  // a PASS needs BOTH the JSON verdict AND exit status 0 — a null status can
  // never be coerced into a PASS
  assert.match(classifier, /typeof status !== 'number' \|\| !Number\.isFinite\(status\)/);
  assert.match(classifier, /status !== 0/);
  assert.match(classifier, /STATUS_MISMATCH/);
  // a stdout JSON that violates the evaluation contract (pass not boolean,
  // failures not a string array, pass contradicting failures) is never an
  // evaluation conclusion — INVALID_CONTRACT rides the non-EVALUATION branch
  assert.match(classifier, /evaluationContractViolation/);
  assert.match(classifier, /INVALID_CONTRACT/);
  // the divergence claim requires a REAL evaluation verdict: a crash, empty
  // output, unparseable noise, an invalid contract or a status mismatch
  // never formed an evaluation conclusion
  const runnerSource = source;
  assert.match(runnerSource, /verdict\.kind === 'EVALUATION'\s*\n\s*\? 'LEDGER_PREFLIGHT_RUNTIME_SEMANTICS_DIVERGENCE=CONFIRMED'/s);
  assert.match(runnerSource, /LEDGER_PREFLIGHT_NO_EVALUATION_CONCLUSION/);
  assert.doesNotMatch(runnerSource, /console\.log\('LEDGER_PREFLIGHT_RUNTIME_SEMANTICS_DIVERGENCE=CONFIRMED'\)/);
});

test('historical rehearsal accepts only its pinned 96 classes and the exact separate admission migration', () => {
  const historical = JSON.parse(fs.readFileSync('scripts/ci/typeorm-ledger-rehearsal-historical-inventory.json','utf8')).entries;
  const current = [...historical, admissionMigration, ...featureMigrations];
  assert.equal(partitionRehearsalInventory(current).history.length,96);
  assert.throws(() => partitionRehearsalInventory(historical));
  assert.throws(() => partitionRehearsalInventory([...current, {...admissionMigration,timestamp:1791878400001}]));
  assert.throws(() => partitionRehearsalInventory([...historical,{...admissionMigration,class_name:'UnreviewedMigration1791878400000'}]));
  assert.throws(() => partitionRehearsalInventory([...historical.slice(1),{...historical[0],effective_name:'UnknownHistoricalName'},admissionMigration]));
  assert.throws(() => partitionRehearsalInventory([...historical.slice(1),historical[1],admissionMigration]));
});

test('scope, custody and valuation have separate reviewed feature migrations', () => {
  const history = JSON.parse(fs.readFileSync('scripts/ci/typeorm-ledger-rehearsal-historical-inventory.json','utf8')).entries;
  const current = [...history, admissionMigration, ...featureMigrations];
  for (const [timestamp, name] of [
    [1797390000000, 'F05ScopeResolver'],
    [1797989403782, 'ProductionHandoverCustody'],
    [1797991676658, 'ProductionCustodySplit'],
    [1798078208917, 'StockCostOwnership'],
  ]) {
    const entry = featureMigrations.find(m => m.timestamp === timestamp);
    assert.deepEqual(entry, {
      source_file: `apps/api/dist/database/migrations/${timestamp}-${name}.js`,
      class_name: `${name}${timestamp}`,
      effective_name: `${name}${timestamp}`,
      timestamp,
    });
    assert.throws(() => partitionRehearsalInventory(current.filter(m => m !== entry)));
    assert.throws(() => partitionRehearsalInventory([...current, entry]));
  }
});

test('the reviewed reversal seed has an exact tuple and cannot hide unknown or changed inventory members', () => {
  const historical = JSON.parse(fs.readFileSync('scripts/ci/typeorm-ledger-rehearsal-historical-inventory.json','utf8')).entries;
  const seed = featureMigrations.find(entry => entry.timestamp === 1794904000000);
  assert.deepEqual(seed, {
    source_file: 'apps/api/dist/database/migrations/1794904000000-TempProductionReversalDictSeed.js',
    class_name: 'TempProductionReversalDictSeed1794904000000',
    effective_name: 'TempProductionReversalDictSeed1794904000000',
    timestamp: 1794904000000,
  });
  const current = [...historical, admissionMigration, ...featureMigrations];
  assert.equal(partitionRehearsalInventory(current).history.length, 96);
  for (const change of [
    { source_file: 'apps/api/dist/database/migrations/unreviewed.js' },
    { class_name: 'Unreviewed1794904000000' },
    { effective_name: 'Unreviewed1794904000000' },
    { timestamp: 1794904000001 },
  ]) {
    const substituted = current.map(entry => entry === seed ? { ...entry, ...change } : entry);
    assert.throws(() => partitionRehearsalInventory(substituted));
  }
  assert.throws(() => partitionRehearsalInventory(current.filter(entry => entry !== seed)));
  assert.throws(() => partitionRehearsalInventory([...current, seed]));
  assert.throws(() => partitionRehearsalInventory(current.map(entry => entry === historical[0] ? historical[1] : entry)));
  assert.throws(() => partitionRehearsalInventory(current.map(entry => entry === historical[0] ? { ...entry, effective_name: 'UnknownHistoricalName' } : entry)));
});

