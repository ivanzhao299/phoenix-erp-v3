// Only two disposable pg_dump archives in the labelled, stopped-writer fixture.
// Age is a scenario parameter. No observation time or database clock is changed.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstat, realpath, readFile, unlink, writeFile } from 'node:fs/promises';
import { resolve, basename, dirname } from 'node:path';
import { review, verify } from './backup-review.mjs';

const [directory, cluster, prior, current, phase] = process.argv.slice(2);
const { R0_DATABASE, R0_HOST, R0_FIXTURE_OWNER, instance } = process.env;
assert.equal(R0_DATABASE, 'phoenix_r0_first');
assert.equal(R0_HOST, '127.0.0.1');
assert.ok(R0_FIXTURE_OWNER && instance);
assert.equal(execFileSync('docker', ['inspect', '--format',
  '{{index .Config.Labels "phoenix.rollout.fixture"}}', instance], { encoding: 'utf8' }).trim(), R0_FIXTURE_OWNER);
assert.equal(await realpath(directory), resolve(directory));
assert.equal(dirname(resolve(directory)), resolve('tmp/rollout'));
assert.match(basename(directory), /^r0accept\.[a-zA-Z0-9]+$/);
const readMode = () => execFileSync('docker', ['exec', instance, 'psql', '-h', '/var/run/postgresql', '-p', '5544',
  '-U', 'phoenix_v3', '-d', R0_DATABASE, '-XqAt', '-v', 'ON_ERROR_STOP=1', '-c',
  "SELECT data->>'mode' FROM r0_records WHERE state='ACTIVE' AND kind='hold' AND code='RETENTION-FIXTURE'"],
  { encoding: 'utf8' }).trim();
assert.equal(readMode(), phase);
assert.ok(['保全', '解除'].includes(phase));
const path = name => resolve(directory, name);
const earlier = path('earlier.dump');
assert.ok((await lstat(earlier)).isFile());
const a = await verify(earlier, path('earlier.receipt'), prior, cluster);
const latest = () => verify(path('state.dump'), path('backup.receipt'), current, cluster);
const b = await latest();
assert.equal(a.wal, b.wal);
const delta = b.completed - a.completed;
assert.ok(delta > 0);
const evaluate = (mode, lag) => review([
  { id: 'prior', completed: a.completed, verified: true, held: mode === '保全' },
  { id: 'current', completed: b.completed, verified: true, held: false },
], { retain: delta, maxAge: delta, now: b.completed + lag });
const receipt = JSON.stringify({ prior, current, cluster, wal: a.wal });
const once = { flag: 'wx', mode: 0o600 };
assert.deepEqual(evaluate(phase, 0).eligible, []); // boundary
assert.deepEqual(evaluate(phase, delta + 1), { status: 'OVERDUE', eligible: [], failed: [] });
if (phase === '保全') {
  assert.deepEqual(evaluate(readMode(), delta).eligible, []);
  assert.deepEqual(await verify(earlier, path('earlier.receipt'), prior, cluster), a);
  await writeFile(path('rotation.held'), receipt, once);
  console.log('T17_HOLD=PASS live=1 verified=2 removed=0');
} else {
  assert.equal(await readFile(path('rotation.held'), 'utf8'), receipt);
  assert.deepEqual(evaluate(readMode(), delta), { status: 'OK', eligible: ['prior'], failed: [] });
  await unlink(earlier);
  await assert.rejects(lstat(earlier), { code: 'ENOENT' });
  assert.deepEqual(await latest(), b);
  await writeFile(path('earlier.retired'), receipt, once);
  console.log('T17_ROTATION=PASS pg_dump=2 held=0 overdue=0 released=1 current=verified simulated-age=1');
}
