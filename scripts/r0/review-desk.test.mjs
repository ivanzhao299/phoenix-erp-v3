import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { history, reviewDesk } from './review-desk.mjs';


const sha = value => createHash('sha256').update(value).digest('hex');
test('local desk rejects nonlocal identity providers, missing events and damaged evidence', t => {
  assert.throws(() => reviewDesk({ origin: 'https://example.invalid' }), { status: 400 });
  const dir = mkdtempSync(join(tmpdir(), 'r0-review-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const evidence = sha('archived');
  const write = event => {
    const digest = sha(JSON.stringify(event));
    writeFileSync(join(dir, event.seq + '.json'), JSON.stringify({ event, digest }));
    return digest;
  };
  const one = write({ seq: 1, previous: '', evidence });
  assert.throws(() => history(dir), { status: 503 });
  const proof = join(dir, evidence + '.proof');
  writeFileSync(proof, 'archived');
  assert.equal(history(dir).previous, one);
  const two = { seq: 2, previous: one };
  write({ seq: 3, previous: sha(JSON.stringify(two)) });
  assert.throws(() => history(dir), { status: 503 });
  write(two);
  assert.equal(history(dir).rows.length, 3);
  writeFileSync(proof, 'altered');
  assert.throws(() => history(dir), { status: 503 });
});

test('probe outage raises an audited alarm, unavailable authentication closes access', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'r0-probe-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const desk = reviewDesk({ dir, origin: 'http://127.0.0.1:1', candidate: 'sha256:' + 'a'.repeat(64), media: {} });
  let online = true;
  t.mock.method(globalThis, 'fetch', async url => {
    if (!online || url.endsWith('/ready')) throw Error('offline');
    return Response.json({ me: { id: 'reviewer', person: 'natural-person', office: 'CONTROL' } });
  });
  assert.deepEqual(await desk({}, 'diagnostics'), { ready: false, backup: 'UNVERIFIED', alarm: true });
  online = false;
  await assert.rejects(desk({}, 'diagnostics'), { status: 503 });
  assert.deepEqual(history(dir).rows.map(row => [row.status, row.alarm]), [[200,true],[503,undefined]]);
});
