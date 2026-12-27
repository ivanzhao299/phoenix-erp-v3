const { connection, verifyGovernance } = require('../../apps/api/dist/r0/storage');
const { install } = require('../../apps/api/dist/r0/install');
const { DataSource } = require('../../apps/api/node_modules/typeorm');
const { randomUUID, randomBytes } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');
const password = () => randomBytes(32).toString('hex');
const admin = password(),
  app = password(),
  owner = password();
const docker = (...a) =>
  execFileSync('docker', a, {
    timeout: 30000,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, POSTGRES_PASSWORD: admin },
  }).trim();
async function withDatabase(run, operations=false,trading=false, expansion=false, preview=false, international=false, books=false) {
  const database = expansion || preview ? 'phoenix_r0_preview' : 'phoenix_r0_business';
  const id = docker(
    'run',
    '--rm',
    '-d',
    '--pull=never',
    '--tmpfs',
    '/var/lib/postgresql',
    '-p',
    '127.0.0.1::5432',
    '-e',
    'POSTGRES_PASSWORD',
    'postgres:18-alpine',
  );
  assert.match(id, /^[a-f0-9]{64}$/);
  try {
    const port = Number(docker('port', id, '5432/tcp').split(':').at(-1));
    for (let i = 0; i < 80; i++) {
      try {
        docker('exec', id, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres');
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    const readers = books ? new Map(['book_one', 'book_two', 'book_three', 'book_member'].map((id) => [id, password()])) : new Map();
    const ds = await new DataSource({
      type: 'postgres',
      host: '127.0.0.1',
      port,
      username: 'postgres',
      password: admin,
      database: 'postgres',
    }).initialize();
    try {
      await ds.query(`CREATE ROLE installer LOGIN PASSWORD '${owner}'`);
      await ds.query(`CREATE ROLE r0_runtime LOGIN PASSWORD '${app}'`);
      for (const [login, key] of readers) {
        await ds.query(`CREATE ROLE ${login} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${key}'`);
      }
      if (books) {
        await ds.query('CREATE ROLE book_group NOLOGIN');
        await ds.query('GRANT book_group TO book_member');
      }
      await ds.query(`CREATE DATABASE ${database} TEMPLATE template0 OWNER installer`);
    } finally {
      await ds.destroy();
    }
    const args = {
      R0_HOST: '127.0.0.1',
      R0_DATABASE: database,
      R0_PORT: String(port),
      R0_USER: 'installer',
      R0_PASSWORD: owner,
      R0_RUNTIME_ROLE: 'r0_runtime',
      R0_KEY: password(),
      R0_INSTANCE: randomUUID(),
      R0_VERIFICATION: 'test',
    };
    for (const office of ['CONFIG', 'CONTROL'])
      for (const k of ['LOGIN', 'ROSTER', 'INVITE', 'LABEL'])
        args['R0_' + office + '_' + k] = k === 'INVITE' ? password() : office.toLowerCase();
    assert.equal(await install(args, operations,trading,expansion,international), 'CREATED');
    assert.equal(await install(args, operations,trading,expansion,international), 'UNCHANGED');
    const runtime = Object.fromEntries(
      Object.entries(args).filter(([k]) => !/^R0_(CONFIG_|CONTROL_|VERIFICATION)/.test(k)),
    );
    Object.assign(runtime, { R0_USER: 'r0_runtime', R0_PASSWORD: app });
    const appDb = await connection(runtime).initialize();
    try {
      await verifyGovernance(appDb.manager, runtime);
      // Logical restore stays inside this disposable, loopback-only container.
      const restoreCopy = () => {
        assert.equal(database, 'phoenix_r0_preview');
        docker('exec', id, 'createdb', '-U', 'postgres', '-O', 'installer', 'phoenix_r0_restore');
        docker('exec', id, 'psql', '-U', 'postgres', '-c',
          'REVOKE CONNECT ON DATABASE phoenix_r0_restore FROM PUBLIC,r0_runtime');
        docker('exec', id, 'sh', '-ec',
          'pg_dump -U postgres -Fc phoenix_r0_preview > /tmp/preview.dump && pg_restore -U postgres -e -d phoenix_r0_restore /tmp/preview.dump');
        return { ...args, R0_DATABASE: 'phoenix_r0_restore' };
      };
      const reader = async (username) => {
        assert(readers.has(username));
        return new DataSource({
          type: 'postgres', host: '127.0.0.1', port, database, username, password: readers.get(username),
        }).initialize();
      };
      await run({ args, runtime, appDb, restoreCopy, ...(books ? { reader } : {}) });
    } finally {
      await appDb.destroy();
    }
  } finally {
    docker('stop', '--time=3', id);
  }
}
module.exports = { withDatabase };
const { locked } = require('../../apps/api/dist/r0/core');
const { renewPending } = require('../../apps/api/dist/r0/renew');
const { authenticate, enroll, login } = require('../../apps/api/dist/r0/identity');
const { load } = require('../../apps/api/dist/r0/workflow');
const { command } = require('../../apps/api/dist/r0/service');
const { TOTP } = require('../../apps/api/node_modules/otpauth');
const { checkedAttachment } = require('../../apps/api/dist/r0/attachments');
const sharp = require('../../apps/api/node_modules/sharp');
async function exercise({ args, runtime, appDb }) {
  process.env.R0_KEY = runtime.R0_KEY;
  const second = await connection(runtime).initialize();
  try {
    const config = { login: 'config', ticket: args.R0_CONFIG_INVITE };
    const control = { login: 'control', ticket: args.R0_CONTROL_INVITE };
    const bind = (user, action = 'begin') =>
      locked(appDb, (db) => enroll(db, { action, ...user }, randomUUID()));
    const sign = (user) => locked(second, (db) => login(db, user, 'fixture', randomUUID()));
    async function activate(user) {
      const { secret } = await bind(user);
      await assert.rejects(bind(user), /首次绑定/);
      const otp = new TOTP({ secret }).generate();
      const credentials = { ...user, password: password(), otp };
      const { recovery } = await bind(credentials, 'enroll');
      assert.equal((await sign(credentials)).denied, true);
      const result = await sign({ ...credentials, recovery });
      assert.ok(result.session);
      assert.equal((await sign({ ...credentials, recovery })).denied, true);
      return { ...result, credentials, secret };
    }
    const typed = (status) => (err) => err.status === status;
    const call = (user, action, data = {}, ds = appDb) =>
      locked(ds, async (db) => {
        const actor = await authenticate(db, user.session);
        return command(db, await load(db), actor, { action, key: randomUUID(), ...data }, randomUUID());
      });
    const reason = '隔离测试';
    const company = {
      kind: 'company',
      data: {
        name: '合成公司',
        region: 'LA',
        registration: 'synthetic',
        timezone: 'Asia/Vientiane',
        cutoff: '21:00',
        digits: '0',
        language: '中文',
        currency: 'LAK',
      },
    };
    const submit = { entries: [company], reason, key: randomUUID() };
    const admin = await activate(config);
    await assert.rejects(call(admin, 'submit', submit), /两名/);
    await bind(control);
    await appDb.query("UPDATE r0_users SET invite_until=now()-interval '1 minute' WHERE office='CONTROL'");
    await assert.rejects(bind(control), typed(403));
    const renew = { ...args, R0_RENEW_OFFICE: 'CONTROL', R0_RENEW_VERSION: '1', R0_RENEW_INVITE: password() };
    await assert.rejects(renewPending({ ...renew, R0_RENEW_INVITE: control.ticket }), /全新/);
    await assert.rejects(renewPending({ ...renew, R0_RENEW_INVITE: config.ticket }), /全新/);
    await assert.rejects(renewPending({ ...renew, R0_INSTANCE: randomUUID() }), /不匹配/);
    await assert.rejects(renewPending({ ...renew, ...runtime }), /隔离/);
    const attempts = await Promise.allSettled([renewPending(renew), renewPending(renew)]);
    assert.equal(attempts.filter((a) => a.value === 'RENEWED').length, 1);
    await assert.rejects(bind(control), typed(403));
    await assert.rejects(
      renewPending({ ...renew, R0_RENEW_VERSION: '2', R0_RENEW_INVITE: control.ticket }),
      /全新/,
    );
    const reviewer = await activate({ ...control, ticket: renew.R0_RENEW_INVITE });
    assert.equal((await call(admin, 'preflight', submit)).reviewers, 1);
    const [first, duplicate] = await Promise.all([
      call(admin, 'submit', submit),
      call(admin, 'submit', submit, second),
    ]);
    assert.equal(first.id, duplicate.id);
    await assert.rejects(call(admin, 'submit', { ...submit, reason: '变更' }), /内容不一致/);
    await assert.rejects(call(admin, 'submit', { ...submit, key: randomUUID() }), typed(409));
    const decision = { id: first.id, reason };
    await assert.rejects(call(admin, 'approve', decision), typed(403));
    const ownerDb = await connection(args, true).initialize();
    try {
      await ownerDb.query('REVOKE INSERT ON r0_events FROM r0_runtime');
      await assert.rejects(call(reviewer, 'approve', decision), (e) => e.code === '42501');
      assert.equal((await appDb.query('SELECT first_company FROM r0_installation'))[0].first_company, null);
      assert.equal((await appDb.query('SELECT id FROM r0_versions')).length, 0);
      await ownerDb.query('GRANT INSERT ON r0_events TO r0_runtime');
    } finally {
      await ownerDb.destroy();
    }
    const approve = { ...decision, key: randomUUID() };
    const approved = await Promise.all([
      call(reviewer, 'approve', approve),
      call(reviewer, 'approve', approve, second),
    ]);
    assert.ok(approved.every((r) => r.stage === 'APPROVED'));
    assert.equal((await call(reviewer, 'approve', decision)).stage, 'APPROVED');
    assert.equal((await appDb.query('SELECT id FROM r0_versions')).length, 1);
    const [{ first_company: id }] = await appDb.query('SELECT first_company FROM r0_installation');
    assert.ok(id);
    await assert.rejects(renewPending({ ...renew, R0_RENEW_VERSION: '3' }), /首装已完成/);
    const snap = await call(admin, 'view');
    assert.equal(snap.inbox.filter((n) => n.event === first.id + ':approved').length, 1);
    assert.ok(snap.items.some((i) => i.id === id && i.version === 1));
    const filters = { kind: 'company', selection: [id], key: randomUUID() };
    const receipt = await call(admin, 'export', filters);
    assert.equal((await call(admin, 'export', filters)).id, receipt.id);
    assert.equal((await call(admin, 'download', receipt)).rows.length, 1);
    await assert.rejects(call(reviewer, 'download', receipt), typed(403));
    async function apply(entry) {
      const q = await call(admin, 'submit', { entries: [entry], reason });
      assert.equal((await call(reviewer, 'approve', { id: q.id, reason })).stage, 'APPROVED');
      const [saved] = await appDb.query('SELECT id FROM r0_versions WHERE request_id=$1', [q.id]);
      return saved.id;
    }
    await apply({ kind: 'account', data: { name: '岗位人员', login: 'member01', roster: 'fixture-member' } });
    const expire = "UPDATE r0_exports SET expires=now()-interval '1 second' WHERE id=$1";
    await assert.rejects(appDb.query(expire, [receipt.id]), (e) => e.code === '42501');
    const fixture = await connection(args, true).initialize();
    try {
      await fixture.query(expire, [receipt.id]);
    } finally {
      await fixture.destroy();
    }
    await assert.rejects(call(admin, 'export', filters), typed(403));
    const member = (await call(admin, 'view')).accounts.find((u) => u.login === 'member01');
    const { credential } = await call(admin, 'reinvite', { id: member.id, version: member.version, reason });
    const worker = await activate({ login: member.login, ticket: credential });
    const image = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'white' } })
      .png()
      .toBuffer();
    assert.equal((await checkedAttachment(image)).mime, 'image/png');
    await assert.rejects(checkedAttachment(Buffer.from('invalid')), typed(400));
    await assert.rejects(
      call(worker, 'upload', { company: id, content: image.toString('base64') }),
      typed(403),
    );
    // Real users get their rights through an approved set, role and scoped grant.
    const other = await apply({ ...company, data: { ...company.data, registration: 'another' } });
    await apply({ kind: 'account', data: { name: '业务复核', login: 'member02', roster: 'fixture-second' } });
    const reader = (await call(admin, 'view')).accounts.find((u) => u.login === 'member02');
    const issued = await call(admin, 'reinvite', { id: reader.id, version: reader.version, reason });
    const checker = await activate({ login: reader.login, ticket: issued.credential });
    async function grant(user, actions) {
      const name = user.login;
      const set = await apply({ kind: 'set', data: { name, actions } });
      const role = await apply({ kind: 'role', data: { name, set } });
      return apply({
        kind: 'grant',
        company: id,
        data: { name, member: user.id, role, target: '*', effect: '允许', reason, scope: '*' },
      });
    }
    const grantId = await grant(member, 'read,create,submit,edit,freeze,export,sensitive,bank,attachment');
    await grant(reader, 'read,review,sensitive,bank,attachment');
    const draft = {
      entries: [{ kind: 'station', company: id, data: { name: '合成场站', timezone: 'Asia/Vientiane' } }],
      reason,
    };
    await assert.rejects(
      call(worker, 'submit', { ...draft, entries: [{ ...draft.entries[0], company: other }] }),
      typed(403),
    );
    const copy = await call(worker, 'draft', draft);
    const pending = await call(worker, 'submit', { ...draft, draftId: copy.id });
    const station = (await call(checker, 'view', {}, second)).requests.find((r) => r.id === pending.id)
      .entries[0].id;
    await call(checker, 'approve', { id: pending.id, reason });
    const boundary = new Date(Date.now() + 2 * 86400000);
    boundary.setUTCHours(14, 0, 0, 0);
    const rule = (start) => ({
      entries: [
        {
          kind: 'policy',
          company: id,
          data: {
            name: '参数版本',
            station,
            timezone: 'Asia/Vientiane',
            currency: 'LAK',
            digits: '0',
            language: '中文',
            cutoff: '22:00',
            start: start.toISOString(),
          },
        },
      ],
      reason,
    });
    await assert.rejects(call(admin, 'submit', rule(new Date(boundary.getTime() + 60000))), typed(409));
    const schedule = await call(admin, 'submit', rule(boundary));
    assert.equal((await call(reviewer, 'approve', { id: schedule.id, reason })).stage, 'SCHEDULED');
    await assert.rejects(call(admin, 'submit', rule(boundary)), typed(409));
    const upload = { key: randomUUID(), company: id, content: image.toString('base64') };
    const file = await call(worker, 'upload', upload);
    await assert.rejects(
      call(worker, 'upload', { ...upload, key: randomUUID(), company: other }),
      typed(403),
    );
    const supplier = {
      kind: 'supplier',
      company: id,
      data: {
        name: '合成供应商',
        type: '饲料',
        settlement: '月结',
        term: '30',
        currency: 'LAK',
        bank: 'TEST-123456789',
        attachment: file.id,
      },
    };
    const request = await call(worker, 'submit', { entries: [supplier], reason });
    const look = { id: file.id, request: request.id };
    assert.equal((await call(checker, 'file', look)).mime, 'image/png');
    await assert.rejects(call(admin, 'file', look), typed(403));
    await call(checker, 'approve', { id: request.id, reason });
    await assert.rejects(call(checker, 'file', look), typed(403));
    assert.equal((await call(checker, 'file', file)).mime, 'image/png');
    const supplierExport = await call(worker, 'export', { kind: 'supplier' });
    const [masked] = (await call(worker, 'download', supplierExport)).rows;
    assert.equal(masked.data.bank, '••••6789');
    await call(worker, 'freeze', { id: masked.id, version: masked.version, reason });
    await assert.rejects(call(checker, 'file', file), typed(403));
    await assert.rejects(call(worker, 'download', supplierExport), typed(403));
    await call(admin, 'freeze', { id: grantId, version: 1, reason });
    await assert.rejects(call(worker, 'upload', upload, second), typed(403));
    assert.ok(!(await call(worker, 'view', {}, second)).items.some((x) => x.id === station));
    console.log(
      'PASS scoped grants, cross-company denial, draft, calendar boundary, supplier file masking, freeze and revocation',
    );
    await apply({
      kind: 'tenure',
      data: {
        name: '任职核验',
        member: member.id,
        until: new Date(Date.now() - 60000).toISOString(),
        proof: reason,
      },
    });
    await assert.rejects(call(worker, 'view', {}, second), typed(401));
    const futureOtp = new TOTP({ secret: worker.secret }).generate({ timestamp: Date.now() + 30000 });
    assert.equal((await sign({ ...worker.credentials, otp: futureOtp })).denied, true);
    await verifyGovernance(second.manager, runtime);
    console.log(
      'PASS PG18 renewal, TOTP, recovery replay, two-node idempotency, separation, audit rollback, first company, inbox, export, attachment, tenure',
    );
  } finally {
    await second.destroy();
  }
}
if (require.main === module)
  withDatabase(exercise).catch((err) => {
    console.error(
      err.name,
      err.code || err.status || '',
      err.name === 'Refusal' ? err.message : '',
      String(err.stack)
        .split('\n')
        .find((l) => l.includes('access-check.cjs')),
    );
    process.exitCode = 1;
  });
