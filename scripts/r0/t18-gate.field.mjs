import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { inspectFile, required, review } from './t18-gate.mjs';
const read = (name) => readFileSync(new URL('../../' + name, import.meta.url), 'utf8');
test('R0 confirmation is scope-limited and does not sign T18', () => {
  const prior = JSON.parse(read('docs/closure/r0-confirmed.json'));
  assert.equal(prior.revision, '45c81479f60d780e46ab6300e7c50e8e8ee3ccc4');
  assert.deepEqual([prior.H2, prior.H3], [[], []]);
  assert.equal(new Set(required).size, 50);
  assert.deepEqual(
    required.filter((c) => /^P/.test(c)),
    Array.from({ length: 13 }, (_, i) => 'P' + String(i + 1).padStart(2, '0')),
  );
  const empty = review({}, () => {
    throw Error();
  });
  assert.equal(empty.status, 'HOLD');
  assert.equal(empty.verified, 0);
  assert.ok(empty.blocks.includes('T14_PHYSICAL') && empty.blocks.includes('T38'));
});
test('each indexed local case has matching records, without physical or release approval', () => {
  const current = JSON.parse(read('docs/closure/t18.json'));
  const proof = (ref) => read('docs/closure/site-proof/' + ref + '.json');
  const log = read('docs/closure/round3-evidence.json');
  const result = inspectFile();
  const ids = Object.keys(current.cases);
  assert.ok(ids.length > 0);
  assert.equal(result.verified, ids.length);
  assert.equal(result.originalsAuthenticated, false);
  assert.deepEqual([result.H2, result.H3], [false, false]);
  assert.deepEqual(result.missing, required.filter((code) => !ids.includes(code)));
  const rows = read('docs/closure/site-progress.csv').trim().split(/\r?\n/).slice(1);
  assert.deepEqual(rows.map((row) => row.split(',')[0]), required);
  for (const row of rows) {
    const [code,,,,status, summary,, approval] = row.split(',');
    assert.equal(approval, '未签收');
    assert.equal(status, current.cases[code] ? '专项实测已归档' : code === 'N10' ? '观察中' : '待补证');
    if (current.cases[code]) {
      const record = JSON.parse(proof(current.cases[code]));
      assert.equal(summary, record.actual + record.counterexample);
    }
    assert.equal(row.split(',').at(-2), current.cases[code] ? 'site-proof/' + current.cases[code] + '.json' : '');
  }
  const check = (cases, excerpt = log) => review({ ...current, cases },
    (ref, suffix) => suffix === 'extract' ? excerpt : proof(ref));
  assert.equal(check(current.cases, log + ' ').verified, 0);
  assert.ok(check({ ...current.cases, P02: current.cases.P01 }).missing.includes('P02'));
  const sample = JSON.parse(proof(current.cases.P01));
  const sampleBytes = JSON.stringify({ ...sample, records: { site: { SITE_SHIFT: [99999] } } });
  const digest = createHash('sha256').update(sampleBytes).digest('hex');
  const changed = review({ ...current, cases: { P01: digest } },
    (ref) => ref === digest ? sampleBytes : log);
  assert.equal(changed.verified, 0);
  assert.equal(changed.status, 'HOLD');
  for (const failure of ['FAIL', 'SKIP', 'PASSED']) {
    const invalid = log.replace('SITE_SHIFT=PASS ', 'SITE_SHIFT=' + failure + ' ');
    assert.notEqual(invalid, log);
    const hit = createHash('sha256').update(invalid).digest('hex');
    const altered = JSON.stringify({ ...sample, evidenceSha256: hit });
    const key = createHash('sha256').update(altered).digest('hex');
    const outcome = review({ ...current, cases: { P01: key } }, (ref) => ref === key ? altered : invalid);
    assert.equal(outcome.verified, 0);
  }
});
test('damaged, incomplete or contradictory evidence is isolated by run and case', () => {
  const current = JSON.parse(read('docs/closure/t18.json'));
  const hash = (text) => createHash('sha256').update(text).digest('hex');
  const prior = read('docs/closure/round3-evidence.json');
  const fresh = read('docs/closure/round4-evidence.json');
  const proof = (ref) => read('docs/closure/site-proof/' + ref + '.json');
  const latest = read('docs/closure/round5-evidence.json');
  const sixth = read('docs/closure/round6-evidence.json');
  for (const log of [prior, fresh, latest, sixth]) {
    const only = review(current, (ref, suffix) => suffix === 'extract' ? log : proof(ref));
    assert.ok(only.verified > 0 && only.verified < Object.keys(current.cases).length);
    assert.equal(only.verified, Object.values(current.cases).filter(ref =>
      JSON.parse(proof(ref)).evidenceSha256 === hash(log)).length);
    assert.equal(only.status, 'HOLD');
  }
  for (const alter of [
    (log) => { log.runs.core.exit = 1; },
    (log) => { log.runs.core.extract = log.runs.core.extract.map(v => v.replace('receipts=1 released=38', 'receipts=2 released=38')); },
    (log) => { log.runs.core.extract = log.runs.core.extract.filter(v => !v.startsWith('R0_CLEAN_INSTALL=')); },
    (log) => { log.harness = '0'.repeat(40); },
  ]) {
    const data = JSON.parse(fresh);
    alter(data);
    const text = JSON.stringify(data);
    const row = JSON.stringify({ ...JSON.parse(proof(current.cases.N07)), suite: data.harness, evidenceSha256: hash(text) });
    const result = review({ ...current, cases: { N07: hash(row) } }, ref => ref === hash(row) ? row : text);
    assert.equal(result.verified, 0);
  }
});
test('rewriting an actor or outcome and updating the local proof hash cannot substitute reviewed evidence', () => {
  const manifest = JSON.parse(read('docs/closure/t18.json'));
  const evidence = read('docs/closure/round5-evidence.json');
  const original = JSON.parse(read('docs/closure/site-proof/' + manifest.cases.M01 + '.json'));
  for (const update of [{ actor: 'other' }, { actual: 'different' }, { counterexample: 'none' }]) {
    const copy = JSON.stringify({ ...original, ...update });
    const ref = createHash('sha256').update(copy).digest('hex');
    const result = review({ ...manifest, cases: { M01: ref } }, (_, suffix) => suffix === 'extract' ? evidence : copy);
    assert.equal(result.verified, 0);
    assert.ok(result.missing.includes('M01'));
  }
});
