import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { evaluateCases } from './case-evaluation.mjs';
import { syntheticCases, retiredTables } from './engineering-fixture.mjs';
const yaml = createRequire(import.meta.url)('js-yaml');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const source = name => readFileSync(new URL('../../' + name, import.meta.url));
const catalogue = ['code,task,a,b,scenario,expected,c,stage',
  ...syntheticCases.map((code,i) => [code,'T'+i,'','','scenario-'+i,'expected-'+i,'','T18'].join(','))].join('\n');
const isolated = new Map([
  ['cases.csv',catalogue],
  ['t38-objects.csv',['name',...retiredTables].join('\n')],
  ['t18-basis.json',JSON.stringify({ installationSha256:digest('test-installation'),
    runnerSha256:digest(source('scripts/r0/window.mjs')), sqlSha256:digest(source('scripts/r0/inventory-days.sql')),
    witnessSha256:digest(source('scripts/r0/window-check.mjs')) })],
  ['evidence.json','synthetic-r0-test-only'],
  ['r0-confirmed.json',JSON.stringify({scope:'R0_TESTED_ONLY',evidenceSha256:digest('synthetic-r0-test-only')})],
  ['t18.json','{"cases":{}}'],
]);
const fixture = name => {
  if (name.startsWith('../../scripts/r0/')) return source(name.slice(6));
  assert.ok(isolated.has(name),name);
  return isolated.get(name);
};
const read = name => name.startsWith('docs/closure/') ? fixture(name.slice(13)) : source(name).toString();
const { required, review } = evaluateCases(fixture, digest(catalogue));
test('reject a missing or substituted catalogue, even with synthetic observations', () => {
  assert.equal(new Set(required).size,50);
  assert.throws(() => evaluateCases(fixture,digest('another catalogue')), /Reconcile/);
  assert.throws(() => evaluateCases(() => {throw Error('missing originals');},digest(catalogue)),/missing originals/);
});
test('each R3 package uses a separate fixture, verified outcome and recovery, without publishing', () => {
  const workflow = yaml.load(read('.github/workflows/r3-single-trials.yml'));
  assert.deepEqual(Object.keys(workflow.on), ['workflow_call', 'workflow_dispatch']);
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.deepEqual(workflow.jobs.trial.strategy.matrix.package, ['31', '32', '33', '34', '35', '36', '37']);
  const run = workflow.jobs.trial.steps.find(s => s.env?.R0_PACKAGE).run;
  for (const marker of [
    'R3_SINGLE_GATE=PASS',
    'R3_SINGLE_RESTORED=',
    'R3_POST_RESTORE=PASS module=$R0_PACKAGE',
    'R36_RESTORED_SCOPE=PASS revoked=403 collector=403 lease=403 nodes=2',
    'R3_RECOVERED_OFF=PASS persisted-editions=0',
    'R3_POST_RESTORE=NO_EDITION module=37',
    'R0_CLEAN_INSTALL=PASS R0_RESTORE=PASS',
  ])
    assert.ok(run.includes(marker));
});
test('even fully populated synthetic evidence can only request internal review', () => {
  const image = 'sha256:' + 'a'.repeat(64),
    tag = 'b'.repeat(16),
    source = 'f'.repeat(40),
    files = new Map();
  const store = (data) => {
    const bytes = JSON.stringify(data);
    const hash = createHash('sha256').update(bytes).digest('hex');
    files.set(hash, bytes);
    return hash;
  };
  const basis = {
    ...JSON.parse(read('docs/closure/t18-basis.json')),
    image,
    tag,
    source,
    day: '2020-01-01',
    warehouse: 'W',
  };
  const roster = { format: 'phoenix-count-roster/1', installation: basis.installationSha256,
    warehouse: basis.warehouse, image, tag, members: [
      { account: 'A', role: 'counter', person: 'person-a' }, { account: 'B', role: 'reviewer', person: 'person-b' },
    ] };
  basis.countRosterSha256 = store(roster);
  const binding = { runId: '9'.repeat(32), image, tag, revision: source, installation: basis.installationSha256 };
  const retiredIndex = data => store({
    format: 'phoenix-retirement/1', runId: '9'.repeat(32), image, tag, revision: source,
    installation: basis.installationSha256, rawSha256: store({format:'phoenix-retirement-probe/1',...binding,...data}), ...data,
  });
  const retirement = {
    objects: read('docs/closure/t38-objects.csv').trim().split(/\r?\n/).slice(1).map(line => {
      const name = line.split(',')[0];
      return { name, decision: 'retired', evidenceSha256: retiredIndex({stage: 'object', name, decision:'retired'}) };
    }),
    clients: ['application','job','device','database'].map(kind => {
      const id = 'old-' + kind;
      const attempt = stage => {
        const observed = { positiveControl: true, changes: 0, denied: true };
        return { ...observed, logSha256: retiredIndex({ kind, id, stage, ...observed,
          beforeSha256:'7'.repeat(64), afterSha256:'7'.repeat(64) }) };
      };
      return { kind, id, restartSha256: retiredIndex({kind, id, stage:'restart', oldProcess:'one',newProcess:'two'}),
        before: attempt('before'), after: attempt('after') };
    }),
  };
  const matrix = ['BEFORE','RESTORED'].map(stage =>
    'T38_OBJECTS_' + stage + '=PASS objects=9 nodes=2 identities=2 denials=216 unchanged=13').join('\n');
  const matrixLog = createHash('sha256').update(matrix).digest('hex');
  files.set(matrixLog, matrix);
  const expected = new Map(read('docs/closure/cases.csv').trim().split(/\r?\n/).slice(1)
    .map(line => line.split(',')).map(row => [row[0], row[5]]));
  const specs = new Map(read('docs/closure/cases.csv').trim().split(/\r?\n/).slice(1)
    .map(line => line.split(',')).map(row => [row[0], row]));
  const field = {};
  const proof = (code, props = {}, summary = {}) => {
    const record = {
      code,
      image,
      tag,
      revision: source,
      installation: basis.installationSha256,
      result: 'PASS',
      skipped: 0,
      unresolved: 0,
      fixture: 'TEST_RECORD',
      source: 'mock',
      actor: 'A',
      counterexample: 'denied',
      expected: expected.get(code) || 'sample',
      actual: 'sample',
      ...props,
    };
    const observation = { ...binding, ...record, format:'phoenix-case-observation/1', task:specs.get(code)?.[1],
      scenario:specs.get(code)?.[4], positive:true, negative:true, unexpectedEffects:0,
      positiveSha256:store('positive ' + code), negativeSha256:store('negative ' + code) };
    const originalSha256 = store({ ...record, runId: '9'.repeat(32), format: 'phoenix-site-run/1', exit: 0,
      logSha256: code === 'T38' ? matrixLog : store(field[code] ?? observation), ...(code === 'T38' ? retirement : {}), ...summary });
    return store({ originalSha256, ...record });
  };
  const checks = {
    app: { id: image, containerSha256: 'a'.repeat(64), count: '0', started: '2020-01-01T00:00:00Z', state: 'running' },
    db: { id: 'db', containerSha256: 'b'.repeat(64), count: '0', started: '2020-01-01T00:00:00Z', state: 'running' },
  };
  const opening = { tag, day: basis.day, warehouse: basis.warehouse, checks };
  const days = [1000, 1100, 1400, 1450].map((closing, i) => ({
    warehouse: 'W',
    day: '2020-01-0' + (i + 1),
    mode: 'TIMER',
    at_time: '2020-01-0' + (i + 2) + 'T00:00:04+07:00',
    seals: 1,
    agrees: true,
    timely: true,
    balanced: true,
    closing,
    bridge: i === 3 ? 50 : 0,
    timer_window: i === 3,
    digest: String(i).repeat(64),
  }));
  const input = {
    source,
    image,
    tag,
    window: store({
      status: 'SYNTHETIC_COMPLETE',
      physical: 'UNVERIFIED',
      H2: false,
      tag,
      checks,
      lifecycle: [
        { event: 'READY', pid: 7, at: '2020-01-01T00:00:01Z' },
        { event: 'RESTART_BEGIN', at: '2020-01-03T02:00:00Z' },
        { event: 'READY', pid: 9, at: '2020-01-03T02:00:02Z' },
        { event: 'RESTART_END', at: '2020-01-03T02:00:03Z' },
      ],
      complete: 3,
      restarted: true,
      missing: 0,
      stock: 1450,
      ledger: 1450,
      warehouse: 'W',
      day: '2020-01-01',
      days,
    }),
    counts: Object.fromEntries(
      days.slice(1).map((d) => [
        d.day,
        proof('COUNT-' + d.day, {
          quantity: d.closing,
          warehouse: 'W',
          digest: d.digest,
          observed: true,
          reviewer: 'B',
          originalSha256: store({
            format: 'phoenix-physical-count/1', day: d.day, code: 'COUNT-' + d.day,
            observedAt: d.day + 'T23:59:00+07:00', actor: 'A', reviewer: 'B',
            actorPerson: 'person-a', reviewerPerson: 'person-b',
            warehouse: 'W', quantity: d.closing, digest: d.digest, image, tag, revision: source,
            installation: basis.installationSha256, scanSha256: store('mock count ' + d.day),
          }),
        }),
      ]),
    ),
    prerequisites: {},
    cases: Object.fromEntries(required.map((code) => [code, proof(code)])),
  };
  basis.observedWindowSha256 = input.window;
  basis.mobileRoles = ['production','warehouse','commerce'];
  basis.mobileAreas = Object.fromEntries(basis.mobileRoles.map(role => [role,role]));
  basis.recoverySites = { source:{ id:'site-a',hostSha256:'2'.repeat(64) },
    restore:{id:'site-b',hostSha256:'3'.repeat(64)} };
  const record = code => ({format:'phoenix-field-trial/1',...binding,code,rawSha256:store('raw-' + code)});
  field.T14 = { ...record('T14'), window:input.window, warehouse:'W',
    days: days.slice(1).map(({day,digest,at_time}) => ({day,digest,at_time,count:input.counts[day],
      receiptSha256:store('timer-' + day)})) };
  field.T16 = { ...record('T16'), trials:basis.mobileRoles.map(role => ({
    role,device:'phone',physical:true,powerLoss:true,weakNetwork:true,reauthenticated:true,draftPrompt:true,
    oldSessionDenied:true,staleCacheCleared:true,postings:1,intent:role+'-key',recovered:role+'-key',
  })) };
  for (const t of field.T16.trials) {
    const document = 'document-' + t.role;
    const events = ['power-loss','reauthenticated','lookup-confirmed'].map((kind,i) => ({
      kind, atMs:1000+i, intent:t.intent, ...(i === 2 ? {document} : {}),
    }));
    const serverReceiptSha256 = store({format:'phoenix-intent-receipt/1', ...binding, role:t.role,
      intent:t.intent, postings:[document]});
    t.traceSha256 = store({format:'phoenix-mobile-trace/1', ...binding, ...t, area:basis.mobileAreas[t.role],
      events, serverReceiptSha256});
  }
  field.T17 = { ...record('T17'),sourceSite:'site-a',restoreSite:'site-b',stoppedAtMs:1000,verifiedAtMs:32000,
    rtoMs:31000,confirmedGap:0,fenced:true,alertReceived:true,rotationVerified:true,originalVerified:true,
    stockReplayedOnce:true,paymentReplayedOnce:true,tableDifferences:0,sequenceDifferences:0,
    alertReceiptSha256:store({format:'phoenix-recovery-alert/1',...binding,restoreSite:'site-b',receivedAtMs:2000}) };
  const receipts = [{id:'test-1',digest:'8'.repeat(64)}, {id:'test-2',digest:'9'.repeat(64)}];
  basis.confirmedWritesSha256 = store({format:'phoenix-confirmed-writes/1',...binding,confirmedLsn:'0/FA',receipts,
    sourceHostSha256:basis.recoverySites.source.hostSha256});
  field.T17.restoreLogSha256 = store({...field.T17,format:'phoenix-restore-log/1',confirmedLsn:'0/FA',replayedLsn:'0/FA',receipts,
    sourceHostSha256:basis.recoverySites.source.hostSha256,restoreHostSha256:basis.recoverySites.restore.hostSha256});
  input.prerequisites = Object.fromEntries(['T14','T16','T17','T38'].map(code => [code,proof(code)]));
  const final = {
    counts: input.counts, window: input.window,
    prerequisites: input.prerequisites,
    results: required.map(code => ({ code, status: 'PASS', skipped: 0, unresolved: 0,
      ref: code === 'N14' ? null : input.cases[code] })),
  };
  input.cases.N14 = proof('N14', {}, final);
  const logs = Object.fromEntries(required.map(code => {
    const record = JSON.parse(files.get(input.cases[code]));
    return [code, JSON.parse(files.get(record.originalSha256)).logSha256];
  }));
  const collected = {format:'phoenix-execution-index/1',...binding,logs};
  basis.executionIndexSha256 = store(collected);
  const check = (overrides = {}) => review({ ...input, ...overrides }, (k) => files.get(k), basis, opening);
  for (const ref of [store('unrelated'), logs.P02, store({...JSON.parse(files.get(logs.P01)),negative:false}),
      store({...JSON.parse(files.get(logs.P01)),unexpectedEffects:1})]) {
    const cases = {...input.cases,P01:proof('P01',{}, {logSha256:ref})};
    assert.ok(check({cases}).missing.includes('P01'));
    const altered = {...basis, executionIndexSha256:store({...collected,logs:{...logs,P01:ref}})};
    assert.ok(review({...input,cases},k=>files.get(k),altered,opening).missing.includes('P01'));
  }
  assert.ok(review(input,k=>files.get(k),{...basis,executionIndexSha256:undefined},opening).missing.includes('P01'));
  assert.ok(review(input,k=>files.get(k),{...basis,mobileAreas:{production:'production',warehouse:'warehouse'}},opening)
    .blocks.includes('T16'));
  for (const mutate of [
    run => { run.counts[days[1].day] = 'b'.repeat(64); },
    run => run.results.pop(),
    run => { run.runId = '8'.repeat(32); },
    run => { run.runId = null; },
    run => run.results.push(run.results[0]),
    run => { run.results[1] = run.results[0]; },
    run => { run.results[0].status = 'SKIP'; },
    run => { run.results[0].skipped = 1; },
    run => { run.results[0].unresolved = 1; },
    run => { run.exit = 1; },
    run => { run.revision = '0'.repeat(40); },
    run => { run.window = '0'.repeat(64); },
    run => { run.prerequisites.T16 = '0'.repeat(64); },
    run => { run.results[0].ref = '0'.repeat(64); },
    run => { run.logSha256 = 'f'.repeat(64); },
  ]) {
    const broken = structuredClone(final);
    mutate(broken);
    assert.deepEqual(check({ cases: { ...input.cases, N14: proof('N14', {}, broken) } }).missing, ['N14']);
  }
  for (const mutate of [
    w => { w.checks.db.count = '1'; },
    w => { w.checks.app.started = '2020-01-01T00:00:01Z'; },
    w => { w.lifecycle.push(w.lifecycle[2]); },
    w => { w.checks.db.containerSha256 = 'e'.repeat(64); },
    w => { delete w.checks.app.containerSha256; },
    w => { w.lifecycle[2].pid = 7; },
    w => { w.lifecycle[1].at = '2020-01-03T01:59:59Z'; },
  ]) {
    const altered = JSON.parse(files.get(input.window));
    mutate(altered);
    assert.ok(check({ window: store(altered) }).blocks.includes('T14_TIMER'));
  }
  assert.equal(review(input, (k) => files.get(k), undefined, opening).status, 'HOLD');
  assert.equal(check().originalsAuthenticated, false);
  for (const mutate of [
    r => { const ref = r.objects[0].evidenceSha256; const object = JSON.parse(files.get(ref));
      r.objects[0].evidenceSha256 = store({ ...object, rawSha256:store('arbitrary raw bytes') }); },
    r => { const a = r.clients[0].before;
      a.logSha256 = store({ ...JSON.parse(files.get(a.logSha256)), rawSha256:store({format:'phoenix-retirement-probe/1',changes:1}) }); },
    r => { r.logSha256 = store('T38 pass'); }, r => { r.clients[0].before.logSha256 = store('denied'); },
    r => { r.objects[0].evidenceSha256 = store('not an index'); },
    r => { r.objects[0].decision = 'replaced'; },
    r => { const client = r.clients[0]; [client.before, client.after] = [client.after, client.before]; },
    r => { const client = r.clients[0]; client.after.logSha256 = retiredIndex({
      ...JSON.parse(files.get(client.after.logSha256)), afterSha256: '0'.repeat(64) }); },
    r => r.objects.pop(), r => { r.objects[1] = r.objects[0]; }, r => { r.objects[0].decision = 'HOLD'; },
    r => r.clients.pop(), r => { r.clients[1].restartSha256 = r.clients[0].restartSha256; },
    r => { r.clients[0].after.changes = 1; }, r => { r.clients[1].before.positiveControl = false; },
    r => { r.clients[0].after.logSha256 = r.clients[1].before.logSha256; },
  ]) {
    const bad = structuredClone(retirement);
    mutate(bad);
    const prerequisites = { ...input.prerequisites, T38: proof('T38', {}, bad) };
    assert.ok(check({ prerequisites }).blocks.includes('T38'));
  }
  for (const change of [
    { warehouse: 'wrong' }, { installation: '1'.repeat(64) }, { tag: 'c'.repeat(16) },
    { members: [...roster.members, { ...roster.members[0], account:'a' }] },
    { members: [roster.members[0], { ...roster.members[1], person: 'person-a' }] },
    { members: [roster.members[0], { ...roster.members[1], role: 'counter' }] },
  ]) {
    const wrong = { ...basis, countRosterSha256: store({ ...roster, ...change }) };
    assert.ok(review(input, k => files.get(k), wrong, opening).blocks.includes('T14_PHYSICAL'));
  }
  for (const [code, mutate] of [
    ['T14', r => r.window='0'.repeat(64)], ['T14', r => r.days.pop()],
    ['T14', r => r.days[0].count=r.days[1].count], ['T14', r => r.days[1].receiptSha256=r.days[2].receiptSha256],
    ['T16', r => r.trials.pop()], ['T16', r => r.trials[0].physical=false],
    ['T16', r => r.trials[0].postings=2], ['T16', r => r.trials[1].recovered='other'],
    ['T16', r => r.trials[0].weakNetwork=false], ['T16', r => r.runId='2'.repeat(32)],
    ['T16', r => { const trace = JSON.parse(files.get(r.trials[0].traceSha256));
      trace.events.reverse(); r.trials[0].traceSha256=store(trace); }],
    ['T16', r => { const trace = JSON.parse(files.get(r.trials[0].traceSha256));
      const server = JSON.parse(files.get(trace.serverReceiptSha256));
      trace.serverReceiptSha256=store({...server,postings:[...server.postings,'duplicate']});
      r.trials[0].traceSha256=store(trace); }],
    ['T16', r => r.trials[0].traceSha256=store('unrelated')],
    ['T16', r => r.trials[0].traceSha256=r.trials[1].traceSha256],
    ['T17', r => r.restoreLogSha256=store('unrelated')],
    ['T17', r => r.restoreLogSha256=store({...JSON.parse(files.get(r.restoreLogSha256)),receipts:receipts.slice(1)})],
    ['T17', r => r.restoreLogSha256=store({...JSON.parse(files.get(r.restoreLogSha256)),receipts:[receipts[0],receipts[0]]})],
    ['T17', r => r.restoreLogSha256=store({...JSON.parse(files.get(r.restoreLogSha256)),confirmedLsn:'0/FB',replayedLsn:'0/FB'})],
    ['T17', r => r.restoreLogSha256=store({...JSON.parse(files.get(r.restoreLogSha256)),confirmedLsn:'00/00',replayedLsn:'00/00'})],
    ['T17', r => r.restoreLogSha256=store({...JSON.parse(files.get(r.restoreLogSha256)),replayedLsn:'0/FB'})],
    ['T17', r => r.restoreLogSha256=store({...JSON.parse(files.get(r.restoreLogSha256)),restoreHostSha256:'2'.repeat(64)})],
    ['T17', r => r.alertReceiptSha256=store({...JSON.parse(files.get(r.alertReceiptSha256)),receivedAtMs:33000})],
    ['T17', r => r.sourceSite=r.restoreSite], ['T17', r => r.rtoMs=1],
    ['T17', r => { r.rtoMs=3600001; r.verifiedAtMs=r.stoppedAtMs+r.rtoMs; }],
    ['T17', r => r.confirmedGap=1], ['T17', r => r.stockReplayedOnce=false],
    ['T17', r => r.sequenceDifferences=1], ['T17', r => r.alertReceiptSha256=r.restoreLogSha256],
  ]) {
    const bad = structuredClone(field[code]);
    mutate(bad);
    const changed = proof(code,{}, {logSha256:store(bad)});
    assert.ok(check({ prerequisites:{...input.prerequisites,[code]:changed} }).blocks.includes(code),mutate.toString());
  }
  for (const code of ['T14','T16','T17']) {
    const empty = proof(code,{}, {logSha256:store('arbitrary log')});
    assert.ok(check({prerequisites:{...input.prerequisites,[code]:empty}}).blocks.includes(code));
  }
  const other = { ...input.prerequisites, T17: proof('T17', {}, { runId: '8'.repeat(32) }) };
  const mixed = proof('N14', {}, { ...final, prerequisites: other });
  assert.ok(check({ prerequisites: other, cases: { ...input.cases, N14: mixed } }).missing.includes('N14'));
  const date = days[1].day;
  const countRecord = JSON.parse(files.get(input.counts[date]));
  const index = JSON.parse(files.get(countRecord.originalSha256));
  const differentCount = JSON.parse(files.get(input.counts[days[2].day]));
  const reused = JSON.parse(files.get(differentCount.originalSha256)).scanSha256;
  for (const change of [{ reviewerPerson: 'not-in-roster' }, { reviewerPerson: index.actorPerson }, { actorPerson: '  ' }, { quantity: 0 },
    { observedAt: date + 'T23:59:00Z' }, { observedAt: days[2].day + 'T00:00:01+07:00' },
    { scanSha256: reused }, { scanSha256: '1'.repeat(64) }, { revision: 'e'.repeat(40) }, { digest: days[2].digest }]) {
    const indexed = store({ ...index, ...change });
    const counts = { ...input.counts, [date]: store({ ...countRecord, originalSha256: indexed }) };
    assert.ok(check({ counts }).blocks.includes('T14_PHYSICAL'));
  }
  assert.ok(check({ counts: { ...input.counts, extra: input.counts[date] } }).blocks.includes('T14_PHYSICAL'));
  for (const change of [{ originalSha256: store('opaque file') }, { originalSha256: undefined }, { originalSha256: 'c'.repeat(64) }, { reviewer: 'A' }]) {
    const first = days[1].day;
    const count = JSON.parse(files.get(input.counts[first]));
    const counts = { ...input.counts, [first]: store({ ...count, ...change }) };
    assert.ok(check({ counts }).blocks.includes('T14_PHYSICAL'));
  }
  assert.equal(check().status, 'INDEPENDENT_REVIEW');
  assert.equal(check().H2, false);
  assert.equal(check({ counts: {} }).status, 'HOLD');
  assert.equal(check({ prerequisites: {} }).status, 'HOLD');
  assert.equal(check({ image: 'sha256:' + '1'.repeat(64) }).status, 'HOLD');
  assert.equal(check({ source: '3'.repeat(40) }).status, 'HOLD');
  for (const change of [
    { at_time: '2020-01-03T00:02:00+07:00' },
    { at_time: '2020-01-03T00:00:00' },
    { digest: days[0].digest },
    { mode: 'CATCHUP' },
  ]) {
    const witness = JSON.parse(files.get(input.window));
    Object.assign(witness.days[1], change);
    assert.ok(check({ window: store(witness) }).blocks.includes('T14_TIMER'));
  }
  for (const defect of [
    { fixture: undefined, originalSha256: undefined },
    { originalSha256: 'f'.repeat(64) },
    { originalSha256: store('placeholder') },
    { expected: 'not the approved expectation' },
    { skipped: 1 },
    { unresolved: 1 },
    { code: 'P02' },
    { installation: '9'.repeat(64) },
    { result: 'SKIP' },
    { actual: '' },
  ])
    assert.deepEqual(check({ cases: { ...input.cases, P01: proof('P01', defect) } }).missing, ['P01', 'N14']);
  files.set(input.window, '{}');
  assert.ok(check().blocks.includes('T14_TIMER'));
});
