import assert from 'node:assert/strict';
import { enrollmentCode } from './test-clock.mjs';
import { once } from 'node:events';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { createRequire } from 'node:module';

const { TOTP } = createRequire(new URL('../../apps/api/package.json', import.meta.url))('otpauth');
const e = process.env;
assert.equal(e.R0_HOST, '127.0.0.1');
assert.ok(e.instance && e.R0_PORT === e.PGPORT && e.R0_DATABASE.startsWith('phoenix_r0_'));
const servers = [];
function fixture(statement) {
  assert.equal(e.R0_DATABASE, 'phoenix_r0_first');
  return fixtureSql(statement);
}
// Keep the general SQL helper unavailable to the restored application.
function changeEdition(damaged) {
  assert.equal(e.R0_DATABASE, 'phoenix_r0_restore');
  assert.equal(e.R0_ISSUE_DRILL, '1');
  assert.equal(e.R0_PACKAGE, '37');
  assert.match(e.R0_EDITION_ID, /^[0-9a-f-]{36}$/);
  const value = damaged ? '24001' : '24000';
  assert.equal(fixtureSql(`UPDATE r37_editions SET payload=jsonb_set(payload,'{closing,CASH}',to_jsonb('${value}'::text))
    WHERE issue='${e.R0_EDITION_ID}' AND topic='37' RETURNING payload->'closing'->>'CASH'`), value);
}
function fixtureSql(statement) {
  assert.equal(e.R0_HOST, '127.0.0.1');
  assert.equal(
    execFileSync(
      'docker',
      ['inspect', '--format', '{{index .Config.Labels "phoenix.rollout.fixture"}}', e.instance],
      { encoding: 'utf8' },
    ).trim(),
    e.R0_FIXTURE_OWNER,
  );
  return execFileSync(
    'docker',
    [
      'exec',
      '-i',
      e.instance,
      'psql',
      '-XAtq',
      '-v',
      'ON_ERROR_STOP=1',
      '-U',
      'phoenix_v3',
      '-d',
      e.R0_DATABASE,
    ],
    { input: statement, encoding: 'utf8' },
  ).trim();
}
// Read-only assertion for the disposable recovery database. No SQL supplied by the caller.
function stockSnapshot(lot, location) {
  assert.equal(e.R0_DATABASE, 'phoenix_r0_restore');
  assert.equal(e.R0_PACKAGE, 'core');
  for (const id of [lot, location]) assert.match(id, /^[a-f0-9-]{36}$/);
  const where = `WHERE lot='${lot}' AND location='${location}'`;
  const balances = table => fixtureSql(`SELECT status,sum(qty) FROM ${table} ${where}
    GROUP BY status HAVING sum(qty)<>0 ORDER BY status`);
  const rows = balances('inv_batches');
  assert.equal(rows, balances('inv_ledger'));
  const [legs, journal, pieces] = fixtureSql(`SELECT (SELECT count(*) FROM inv_ledger),
    (SELECT count(*) FROM r2_journal), (SELECT sum(qty) FROM inv_batches ${where})`).split('|').map(Number);
  return { legs, journal, pieces, rows };
}
async function checkRetired(phase, active, obsolete) {
  assert.equal(e.R0_DATABASE, phase === 'before' ? 'phoenix_r0_first' : 'phoenix_r0_restore');
  assert.notEqual(primary, secondary);
  const { rejectRetired } = await import('./legacy-writes.mjs');
  const tables = ['r0_records','r0_files','r0_receipts','r1_documents','r1_lots','r1_steps','inv_batches',
    'inv_ledger','r2_values','r2_journal','r3_trial','r34_snapshot','r37_editions'];
  const snapshot = () => fixtureSql(tables.map(table =>
    "SELECT count(*),encode(sha256(convert_to(coalesce(string_agg(h,'' ORDER BY h),''),'UTF8')),'hex') " +
    "FROM (SELECT encode(sha256(convert_to(to_jsonb(r)::text,'UTF8')),'hex') h FROM public." + table + ' r) t'
  ).join(';'));
  const prior = snapshot();
  assert.equal(prior.split('\n').length, tables.length);
  assert.ok(prior.split('\n').every(line => /^\d+\|[0-9a-f]{64}$/.test(line)));
  for (const origin of [primary, secondary]) {
    assert.equal((await call(active, 'view', {}, 200, origin)).me.sid, active.sid);
    for (const actor of [active, obsolete]) {
      assert.equal(await rejectRetired(origin, actor), 54);
      assert.equal(snapshot(), prior);
    }
  }
  console.log('T38_OBJECTS_' + phase.toUpperCase() + '=PASS objects=9 nodes=2 identities=2 denials=216 unchanged=13');
}
async function start(node) {
  const origin = 'http://127.0.0.1:0';
  const env = { PATH: e.PATH, NODE_ENV: 'test', R0_NODE: node, R0_ORIGIN: origin };
  for (const name of ['KEY', 'HOST', 'PORT', 'DATABASE', 'USER', 'PASSWORD', 'RUNTIME_ROLE', 'INSTANCE'])
    env['R0_' + name] = e['R0_' + name];
  const proc = spawn(process.execPath, ['apps/api/dist/r0/main.js'], {
    env,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  servers.push(proc);
  const lines = createInterface({ input: proc.stdout });
  const timer = setTimeout(() => proc.kill('SIGTERM'), 15000);
  try {
    for await (const line of lines) {
      const match = /^R0_BOUND=(http:\/\/127\.0\.0\.1:\d+)$/.exec(line);
      if (match) {
        const response = await fetch(match[1] + '/api/r0/ready');
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { ready: true });
        assert.equal(response.headers.get('set-cookie'), null);
        console.log('SITE_MINIMAL_PROBE=PASS fields=ready cookies=0');
        return match[1];
      }
    }
  } finally {
    clearTimeout(timer);
    lines.close();
  }
  throw Error('isolated server not ready');
}
let primary, secondary;
let requests = 0;
async function call(actor, action, body = {}, status = 200, origin = primary) {
  const res = await fetch(origin + '/api/r0/command', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin, 'x-r0-client': '1', cookie: actor?.cookie || '', ...(actor?.sid ? { 'x-r0-session': actor.sid } : {}) },
    body: JSON.stringify({ action, key: randomUUID(), ...body }),
  });
  const data = await res.json();
  assert.ok(
    Array.isArray(status) ? status.includes(res.status) : res.status === status,
    action +
      ' ' +
      (body.task || body.op || body.entries?.[0]?.kind || '') +
      ' ' +
      res.status +
      ' ' +
      (data.error || ''),
  );
  requests++;
  if (action === 'login' && res.ok) {
    actor.cookie = res.headers.get('set-cookie').split(';')[0];
    actor.sid = data.sid;
  }
  return data;
}
const account = (login, ticket) => ({ login, ticket, password: randomBytes(20).toString('hex') });
async function enroll(a) {
  const creds = { login: a.login, ticket: a.ticket };
  const { secret } = await call(a, 'begin', creds);
  const totp = new TOTP({ secret });
  // Previous code for enrollment and current code for sign-in, both inside the allowed clock window.
  const otp = await enrollmentCode(totp);
  a.recovery = (await call(a, 'enroll', { ...creds, password: a.password, otp })).recovery;
  await call(a, 'begin', creds, 403);
  const auth = { login: a.login, password: a.password, otp: totp.generate() };
  await call(a, 'login', auth);
  await call(a, 'login', auth, 401);
  a.secret = secret;
}
try {
  primary = await start('one');
  if (process.argv.includes('--restore')) {
    await call(null, 'view', {}, 401);
    assert.ok(e.R0_PROBE);
    await call({ cookie: 'r0=' + e.R0_PROBE }, 'view', {}, 401);
    console.log('R0_STALE_SESSION=DENIED');
    const offices = {};
    for (const office of ['CONFIG', 'CONTROL']) {
      const u = account(e['R0_NEW_' + office + '_LOGIN'], e['R0_NEW_' + office + '_INVITE']);
      await enroll(u);
      const v = await call(u, 'view');
      offices[office] = u;
      assert.equal(v.me.office, office);
      assert.deepEqual(v.modules, []);
      assert.ok(!v.items.some((r) => r.kind === 'grant' && r.state === 'ACTIVE' && r.data.effect === '允许'));
    }
    console.log('R0_RECOVERED_ACCESS=PASS offices=2 grants=0');
    {
      secondary = await start('two');
      const stale = { cookie: 'r0=' + e.R0_MEMBER_PROBE, sid: e.R0_MEMBER_SID };
      assert.ok(e.R0_MEMBER_PROBE && e.R0_MEMBER_SID);
      for (const origin of [primary, secondary]) {
        await call(stale, 'view', {}, 401, origin);
        await call(stale, 'opsBoard', {}, 401, origin);
        for (const module of ['31', '32', '33', '34', '35', '36', '37']) {
          await call(stale, 'extensionBoard', { module }, 401, origin);
          await call(stale, 'ops', { op: 'extension', module, task: 'wire' }, 401, origin);
        }
      }
      if (e.R0_PACKAGE === 'core') await checkRetired('restored', offices.CONTROL, stale);
      console.log('T38_STALE_MEMBER=PASS nodes=2 modules=7 denials=32');
      await call({ cookie: 'r0=' + e.R0_PROBE }, 'view', {}, 401, secondary);
      const { resumeSuite } = await import('./resume-suite.mjs');
      await resumeSuite({
        changeEdition, stockSnapshot, primary, stale,
        config: offices.CONFIG,
        control: offices.CONTROL,
        call,
        account,
        enroll,
        secondary,
      });
    }
    console.log('R0_RESTORED_READINESS=PASS');
  } else {
    secondary = await start('two');
    for (const path of [
      '/api/auth/login',
      '/api/crud/sys_user',
      '/api/wms',
      '/api/production',
      '/uploads/',
      '/settings/users',
      '/api/r0/unknown',
    ]) {
      assert.equal((await fetch(primary + path, { method: 'POST' })).status, 404);
    }
    const config = account(e.R0_CONFIG_LOGIN, e.R0_CONFIG_INVITE);
    const control = account(e.R0_CONTROL_LOGIN, e.R0_CONTROL_INVITE);
    await enroll(config);
    await enroll(control);
    console.log('R0_ENROLL=PASS');
    if (e.R0_PACKAGE === 'core') {
      const legacy = [
        '/api/auth/login',
        '/api/crud/sys_user',
        '/api/crud/inv_batches',
        '/api/wms',
        '/api/v2/finance',
        '/api/chanjet/sync-ar',
        '/api/production',
        '/api/shareholders',
        '/uploads/',
      ];
      for (const origin of [primary, secondary])
        for (const method of ['GET', 'POST'])
          for (const path of legacy) {
            const reply = await fetch(origin + path, {
              method,
              redirect: 'manual',
              headers: { origin, cookie: config.cookie, 'x-r0-client': '1' },
            });
            assert.equal(reply.status, 404);
            await reply.arrayBuffer();
          }
      assert.equal(
        fixture(
          'SELECT (SELECT count(*) FROM inv_ledger)+(SELECT count(*) FROM r2_journal)+(SELECT count(*) FROM r1_documents)',
        ),
        '0',
      );
      console.log('R1_LEGACY_AUTH=PASS pilot_admin=live nodes=2 legacy_paths=9 denials=36 business=0');
    }
    if (/^3[1-7]$/.test(e.R0_PACKAGE)) {
      for (const node of [primary, secondary])
        assert.deepEqual((await call(config, 'view', {}, 200, node)).modules, [e.R0_PACKAGE]);
    } else if (e.R0_PACKAGE !== 'core') {
      const modules = ['31', '32', '33', '34', '35', '36', '37'];
      const check = async (expected) => {
        for (const origin of [primary, secondary])
          assert.deepEqual((await call(config, 'view', {}, 200, origin)).modules, expected);
      };
      await check(modules);
      fixture('UPDATE r3_trial SET enabled=false');
      await check([]);
      for (const module of modules) {
        fixture("UPDATE r3_trial SET enabled=true WHERE module='" + module + "'");
        await check([module]);
        fixture("UPDATE r3_trial SET enabled=false WHERE module='" + module + "'");
        await check([]);
      }
      fixture('UPDATE r3_trial SET enabled=true, instance=gen_random_uuid()');
      await check([]);
      fixture(
        "UPDATE r3_trial SET instance=(SELECT instance FROM r0_installation),candidate='wrong-'||candidate",
      );
      await check([]);
      fixture('UPDATE r3_trial SET candidate=substring(candidate from 7)');
      await check(modules);
      console.log('R3_MATRIX=PASS isolated=7 nodes=2 wrong-instance=0 wrong-version=0');
    }
    const { suite } = await import('./governance-suite.mjs');
    if (e.R0_CAPACITY === '1') e.R0_LOCAL_PIDS = servers.map((server) => server.pid).join(',');
    const observer = await suite({
      firstSite: process.argv.includes('--first-site'),
      fixture,
      config,
      control,
      call,
      primary,
      secondary,
      account,
      enroll,
      coldNode: () => start('cold'),
    });
    if (e.R0_PACKAGE === 'core' && e.R0_CAPACITY !== '1' && !process.argv.includes('--first-site')) {
      assert.equal((await call(observer, 'view', {}, 200, secondary)).me.sid, observer.sid);
      await checkRetired('before', observer, undefined);
      const { rejectLegacy, rejectTerminals } = await import('./legacy-writes.mjs');
      const footprint = () => fixture(['inv_ledger', 'inv_batches', 'r1_documents', 'r1_lots', 'r1_steps', 'r2_journal', 'r0_receipts']
        .map((table) => `SELECT count(*),md5(string_agg(to_jsonb(t)::text,',' ORDER BY to_jsonb(t)::text)) FROM ${table} t`).join(';'));
      const prior = footprint();
      assert.ok(prior.split('\n').every((line) => /^[1-9]\d*\|[0-9a-f]{32}$/.test(line)));
      for (const origin of [primary, secondary]) {
        assert.equal(await rejectLegacy(origin, observer), 50);
        for (const client of [observer, undefined]) assert.equal(await rejectTerminals(origin, client), 27);
        assert.equal(footprint(), prior);
      }
      console.log('T38_TERMINALS=PASS nodes=2 identities=2 writes=15 reads=12 denials=108 unchanged=7');
      console.log('T38_WRITES=PASS routes=50 nodes=2 denials=100 unchanged=7');
    }
    if (e.R0_MEMBER_PROBE && !process.argv.includes('--first-site')) {
      const hash = createHash('sha256').update(e.R0_MEMBER_PROBE).digest('hex');
      fixture(`INSERT INTO r0_sessions(id,uid,token_hash,device,instance)
        SELECT '${e.R0_MEMBER_SID}',id,'${hash}','recovery member fixture','one'
        FROM r0_users WHERE login='buyer02' AND status='ACTIVE'`);
      const member = { cookie: 'r0=' + e.R0_MEMBER_PROBE, sid: e.R0_MEMBER_SID };
      for (const origin of [primary, secondary]) {
        const active = await call(member, 'view', {}, 200, origin);
        assert.equal(active.me.sid, member.sid);
        assert.equal(active.me.office, 'MEMBER');
      }
    }
    const fingerprint = createHash('sha256').update(e.R0_PROBE).digest('hex');
    fixture(`INSERT INTO r0_sessions(id,uid,token_hash,device,instance)
      SELECT gen_random_uuid(),id,'${fingerprint}','restore probe','one' FROM r0_users WHERE office='CONTROL'`);
    await call({ cookie: 'r0=' + e.R0_PROBE }, 'view');
    console.log('R0_HTTP=PASS requests=' + requests);
  }
} finally {
  if (e.R0_DATABASE === 'phoenix_r0_first' && e.R0_PACKAGE === 'core' && e.R0_PROOF_DIR) {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(e.R0_PROOF_DIR + '/shutdown.time', String(Date.now()), { flag: 'wx', mode: 0o600 });
  }
  await Promise.all(
    servers.map(async (proc) => {
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      const exited = once(proc, 'exit', { signal: AbortSignal.timeout(20000) });
      proc.kill('SIGTERM');
      await exited;
    }),
  );
}
