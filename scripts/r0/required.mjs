import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const restore = ['T17_RESTORED_STATE=PASS ', 'T38_TEMP_GRANT=PASS ', 'T17_PROMOTED_ROWS=PASS ',
  'R0_WAL_PROMOTE=PASS ', 'R0_CLEAN_INSTALL=PASS R0_RESTORE=PASS'];
const markers = {
  'first-site': ['T16_UPLOAD_SCOPE=PASS frozen-parent=1 nodes=2 replay=403 new=403 files=unchanged', 'T16_UPLOAD_RECOVERY=PASS dropped=1 browser-crash=1 files=1 changed=409 foreign=403 openings=1 nodes=2', 'SITE_SHIFT_LEDGER=PASS '],
  'r2-browser': ['R2_RESTORED_STOCK=PASS nodes=2 approvals=1 replay=once legs=2 journal=0 balanced=1', 'SITE_PO_HISTORY=PASS exact-project=1 draft=preserved', 'W06_BROWSER=PASS five-labels=5 quantities=5 selectable=20', 'T38_OBJECTS_BEFORE=PASS ', 'T38_OBJECTS_RESTORED=PASS ', 'T16_RECONNECT=PASS ', 'N06_EXPORT=PASS ', 'T16_LOOKUP_RETRY=PASS ', 'R2_BROWSER=PASS ', 'R2_ONLY_BROWSER=PASS', 'R2_RECOVERED_JOURNAL=PASS', 'T17_REJECTED_ROWS=PASS ', ...restore],
  'r3-combined': ['W06_R31_HOLD=PASS frozen=10 quarantine=10 nodes=2 denied=4 effects=0 released=100 sent=100', 'R2_R31_R32_CLOSE=PASS ', 'R3_BROWSER=PASS ', 'R36_DENIED_REVISION=PASS ', 'R3_MATRIX=PASS ', ...restore],
  capacity: ['R2_VOLUME_INTEGRITY=PASS ', 'R2_BENCHMARK_ONLY=PASS'],
  'issued-37': ['R3_RECOVERED_OFF=PASS persisted-editions=1', 'R37_CORRUPTION=PASS ',
    'R37_RESTORED_EDITION=PASS ', 'R3_SINGLE_RESTORED=37/28000/0/6000/9853/11853', ...restore],
};
for (let i = 31; i <= 37; i++) {
  markers['single-' + i] = ['R3_RESUMED=PASS module=' + i + ' ', 'R3_SINGLE_GATE=PASS module=' + i + ' ',
    'R3_SINGLE_RESTORED=' + i + '/', (i === 37 ? 'R3_POST_RESTORE=NO_EDITION' : 'R3_POST_RESTORE=PASS') +
    ' module=' + i + ' ', ...(i <= 35 ? ['R3_HISTORY_REVOKED=PASS module=' + i + ' '] : []), ...restore];
}
export const expectedProofs = Object.freeze(Object.keys(markers));
export const proofMarkers = name => [...markers[name]];
export const jobs = ['detect-changes', 'engineering', 'validation', 'test', 'r3-trials', 'security'];
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

export function identity(env) {
  const { GITHUB_SHA: sha, GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt, GITHUB_REPOSITORY: repo } = env;
  assert.match(sha, /^[0-9a-f]{40}$/);
  for (const n of [run, attempt]) assert.match(n, /^[1-9]\d*$/);
  assert.match(repo, /^[a-z\d_.-]+\/[a-z\d_.-]+$/i);
  return { sha, run, attempt, repo };
}

export function receipt(name, log, env) {
  assert.ok(expectedProofs.includes(name));
  const lines = log.split(/\r?\n/);
  const selected = markers[name].map(mark => {
    const hits = lines.filter(line => mark.endsWith(' ') || mark.endsWith('/') ? line.startsWith(mark) : line === mark);
    assert.equal(hits.length, 1, name + ' missing or duplicate ' + mark);
    assert.match(hits[0], /^[a-zA-Z0-9=+_.% /-]{1,250}$/);
    return hits[0];
  });
  assert.ok(!lines.some(line => /^(R[0-3]_HOLD=|not ok |AssertionError|[A-Z0-9_]+=FAIL\b)/.test(line)));
  return { ...identity(env), name, status: 'success', count: selected.length, selected,
    observed: selected.map(hash), log: hash(log) };
}

// Job results come from needs in this run. Never take a success verdict from an uploaded matrix output.
export function verify(needs, records, env) {
  const same = identity(env);
  assert.deepEqual(Object.keys(needs).sort(), [...jobs].sort());
  for (const job of jobs) assert.equal(needs[job].result, 'success', job);
  assert.deepEqual(records.map(item => item.name).sort(), [...expectedProofs].sort());
  const logs = new Set();
  for (const item of records) {
    const { name, log, observed, selected } = item;
    assert.ok(Array.isArray(selected));
    const checked = receipt(name, selected.join('\n'), env);
    assert.deepEqual(item, { ...checked, log });
    assert.equal(observed.length, markers[name].length);
    assert.equal(new Set(observed).size, observed.length);
    for (const value of [log, ...observed]) assert.match(value, /^[a-f0-9]{64}$/);
    assert.ok(!logs.has(log));
    logs.add(log);
  }
  return { ...same, evidence: records.length, jobs: jobs.length, deploymentAllowed: false };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , mode, path, file] = process.argv;
  if (mode === 'collect') {
    const proof = receipt(path, readFileSync(file, 'utf8'), process.env);
    writeFileSync(join(process.env.RUNNER_TEMP, path + '.json'), JSON.stringify(proof), { flag: 'wx' });
  } else {
    assert.equal(mode, 'verify');
    const { run, attempt } = identity(process.env);
    const records = readdirSync(path).flatMap(dir => {
      const folder = join(path, dir);
      return readdirSync(folder).map(file => {
        const record = JSON.parse(readFileSync(join(folder, file), 'utf8'));
        assert.equal(file, record.name + '.json');
        const source = /^(issued|single)-/.test(record.name) ? record.name : 'validation';
        assert.equal(dir, 'phoenix-proof-' + run + '-' + attempt + '-' + source);
        return record;
      });
    });
    console.log(verify(JSON.parse(process.env.PHOENIX_NEEDS), records, process.env));
  }
}
