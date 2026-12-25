// Local, isolated inventory observation only. All documents use the regular HTTP commands.
// A planned restart occurs during day 2. No clock injection, SQL changes or automatic H2.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync, renameSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID, randomBytes } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { TOTP } = require('otpauth'),
  { seal, open } = require('./dist/r0/core');
const env = process.env,
  origin = 'http://127.0.0.1:3100',
  vault = '/evidence/state';
assert.equal(env.R0_DATABASE, 'phoenix_r0_window');
assert.equal(env.R0_HOST, 'r0-db');
assert.equal(env.R0_USER, 'r0_runtime');
assert.equal(env.R0_ORIGIN, origin);
assert.equal(process.getuid(), 65532);
const reason = '隔离观察 · 合成凭据',
  proof = reason;
const content =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const day = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Vientiane' }).format(new Date());
const minutes = () => ((new Date().getUTCHours() + 7) % 24) * 60 + new Date().getUTCMinutes();
const ago = (n) => new Date(Date.now() - n * 60000).toISOString();
const ref = (d) => ({ id: d.id, version: d.version });
let api,
  stage = 'startup';
const state = existsSync(vault)
  ? JSON.parse(open(readFileSync(vault, 'utf8')))
  : { start: day(), done: [], events: [] };
function flush() {
  writeFileSync(vault + '.new', seal(JSON.stringify(state)), { mode: 0o600 });
  renameSync(vault + '.new', vault);
}
function record(event, data = {}) {
  const entry = { at: new Date().toISOString(), event, ...data };
  console.log(JSON.stringify(entry));
  state.events.push(entry);
  flush();
}
async function stop() {
  if (!api || api.exitCode !== null || api.signalCode) return;
  const exit = once(api, 'exit');
  api.kill('SIGTERM');
  await exit;
}
process.once('SIGTERM', () => void stop().finally(() => process.exit(0)));
async function ready() {
  const res = await fetch(origin + '/api/r0/ready', { signal: AbortSignal.timeout(3000) });
  assert.ok(res.ok);
}
async function start() {
  const serviceEnv = Object.fromEntries(Object.entries(env).filter(([k]) => !k.includes('INVITE')));
  api = spawn(process.execPath, ['dist/r0/main.js'], {
    env: serviceEnv,
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  for (let i = 0; i < 60; i++) {
    try {
      await ready();
      record('READY', { pid: api.pid });
      return;
    } catch {
      await wait(500);
    }
  }
  throw Error('readiness');
}
async function call(u, action, values = {}) {
  stage = action + '/' + (values.op || values.entries?.[0].kind || '');
  const res = await fetch(origin + '/api/r0/command', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json', 'x-r0-client': '1', cookie: u?.cookie || '', ...(u?.sid ? { 'x-r0-session': u.sid } : {}) },
    body: JSON.stringify({ key: randomUUID(), action, ...values }),
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) {
    stage += ' HTTP ' + res.status + ' trace ' + res.headers.get('x-request-id');
    throw Error('denied');
  }
  const result = await res.json();
  if (action === 'login') {
    u.cookie = res.headers.get('set-cookie').split(';')[0];
    u.sid = result.sid;
  }
  return result;
}
async function login(u) {
  await call(u, 'login', {
    login: u.login,
    password: u.password,
    otp: new TOTP({ secret: u.secret }).generate(),
  });
}
async function enroll(loginName, ticket) {
  const args = { login: loginName, ticket };
  const { secret } = await call(null, 'begin', args);
  const u = { login: loginName, secret, password: randomBytes(24).toString('hex') };
  const remaining = 30000 - (Date.now() % 30000);
  if (remaining <= 3000) await wait(remaining + 10);
  await call(null, 'enroll', {
    ...args,
    password: u.password,
    otp: new TOTP({ secret }).generate({ timestamp: Date.now() - 30000 }),
  });
  await login(u);
  return u;
}
const op = (u, op, values) => call(u, 'ops', { op, ...values });
async function prepare() {
  assert.ok(minutes() >= 180 && minutes() < 1190);
  const config = await enroll('setup01', env.R0_CONFIG_INVITE),
    control = await enroll('check02', env.R0_CONTROL_INVITE);
  const view = (u) => call(u, 'view');
  async function create(u, v, kind, name, data, company) {
    const q = await call(u, 'submit', { entries: [{ kind, company, data: { name, ...data } }], reason });
    const dest = (await view(v)).requests.find((r) => r.id === q.id).entries[0];
    assert.equal((await call(v, 'approve', { id: q.id, reason })).stage, 'APPROVED');
    return dest.id;
  }
  const admin = (...args) => create(config, control, ...args);
  const timezone = 'Asia/Vientiane';
  const company = await admin('company', '日切观察场', {
    timezone,
    registration: 'T14',
    currency: 'LAK',
    cutoff: '21:00',
    digits: '0',
    language: '中文',
    region: 'LA',
  });
  async function member(login, actions) {
    await admin('account', login, { login, roster: 'job-' + login });
    const row = (await view(config)).accounts.find((r) => r.login === login);
    const { credential } = await call(config, 'reinvite', { ...ref(row), reason });
    const u = await enroll(login, credential);
    const set = await admin('set', '动作 ' + login, { actions });
    const role = await admin('role', '岗位 ' + login, { set });
    await admin(
      'grant',
      '授权',
      { member: row.id, role, target: '*', effect: '允许', scope: '*', reason },
      company,
    );
    return u;
  }
  const layer = await member('layer01', 'read,create,submit,breed,record,dispatch,attachment');
  const store = await member('store01', 'read,receive,post,stock,close,reverse,attachment');
  const checker = await member('checker01', 'read,review,confirm,release,reverse,close,attachment,sign');
  assert.deepEqual((await view(layer)).modules, []);
  const add = (k, n, d) => create(layer, checker, k, n, d, company);
  const station = await add('station', '观察场站', { timezone });
  const farm = await add('farm', '首场', { station, purpose: '养殖' });
  const warehouse = await add('warehouse', '蛋品仓', {
    station,
    purpose: '原料',
    owner: '仓管',
    category: '鸡蛋',
  });
  const zone = await add('zone', '待检区', { warehouse, purpose: '待检', local: 'Q1' });
  const location = await add('location', '一号位', { zone, local: '01' });
  const house = await add('house', '一号舍', { farm, type: 'LAYER', local: 'H01', capacity: '1500' });
  const product = await add('product', '原料蛋', { unit: '枚', purpose: '原料', quality: '需检验' });
  const grade = await add('grade', 'A级', { product, scheme: '标准', min: '50', max: '60' });
  const source = await add('source', '自产规则', { farm, house, type: 'LAYER', grades: grade });
  const sku = await add('sku', '原料蛋 A', { product, grade, source, barcode: 'R001', use: '原料蛋' });
  await add('standard', '合成标准', {
    sku,
    indicator: '合成指标',
    unit: '点',
    minimum: '1',
    maximum: '3',
    samples: '5',
    life: '10',
  });
  const upload = async (u) => (await call(u, 'upload', { company, content })).id;
  const f = await op(layer, 'openFlock', {
    house,
    at: ago(120),
    age: 154,
    qty: 1000,
    safe: ago(130),
    origin: '合成期初',
    reason,
    file: await upload(layer),
  });
  const flock = await op(checker, 'approveFlock', ref(f));
  const opening = await op(store, 'opening', { location, qty: 0, proof, file: await upload(store) });
  await op(checker, 'approveOpening', ref(opening));
  Object.assign(state, { layer, store, checker, warehouse, location, flock: flock.id, sku });
  record('OPEN', { warehouse, opening: opening.id, day: state.start, quantity: 0, modules: [] });
}
async function report(qty) {
  const draft = await op(state.layer, 'report', {
    flock: state.flock,
    sku: state.sku,
    qty,
    total: qty,
    broken: 0,
    abnormal: 0,
    shift: '观察班',
    start: ago(3),
    end: ago(2),
    reason,
  });
  return op(state.checker, 'confirmReport', ref(draft));
}
async function post(r, qty, actual = qty) {
  const { layer, store, checker, location } = state;
  const sent = await op(layer, 'dispatch', {
    location,
    proof,
    lines: [{ report: r.id, version: r.version, qty }],
  });
  const received = await op(store, 'receive', { ...ref(sent), actual: [actual], proof });
  const locked = await op(store, 'lock', ref(received));
  const signed = await op(checker, 'sign', { ...ref(locked), reason });
  const key = randomUUID(),
    body = { ...ref(signed), key };
  await op(store, 'post', body);
  const doc = await call(store, 'opsReceipt', { intent: key });
  assert.equal(doc.id, signed.id);
  assert.equal((await op(store, 'post', body)).id, doc.id);
  record('RECEIPT', { doc: doc.id, qty, actual, original: r.id, day: day() });
  return doc;
}
async function quantity(expected) {
  const { batches } = await call(state.store, 'opsBoard');
  assert.ok(
    batches.every((r) => r.status === 'QUARANTINE' && r.location === state.location && r.sku === state.sku),
  );
  assert.equal(
    batches.reduce((n, r) => n + Number(r.qty), 0),
    expected,
  );
  record('SYNTHETIC_CHECK', { day: day(), expected, batches: batches.length });
}
async function split() {
  const source = await report(1000);
  await post(source, 100);
  const withExtra = await post(source, 900, 950);
  await quantity(1000);
  const request = await op(state.store, 'returnExtra', { ...ref(withExtra), actual: [50], reason });
  await op(state.layer, 'confirmExtra', { ...ref(request), reason });
  record('CUSTODY_SETTLED', { returned: 50, stockEffect: 0 });
}
async function closeDay(offset) {
  const { store, checker, warehouse } = state;
  const prior = new Date(Date.parse(state.start) + offset * 86400000).toISOString().slice(0, 10);
  const runs = (await call(store, 'opsBoard')).runs.filter(
    (r) => r.day === prior && r.warehouse === warehouse,
  );
  assert.equal(runs.length, 1);
  assert.equal(runs[0].mode, 'TIMER');
  const preview = await op(store, 'preview', { warehouse, day: prior });
  const summary = (await call(checker, 'opsBoard')).docs.find((d) => d.id === preview.id).data;
  assert.equal(summary.digest, runs[0].digest);
  assert.equal(summary.summary.closing, [1000, 1100, 1400, 1450][offset]);
  assert.equal(Number(summary.summary.other_day), offset === 3 ? 50 : 0);
  await op(checker, 'seal', { ...ref(preview), reason: '合成对照，不代替现场实盘' });
  record('SEALED', {
    day: prior,
    complete: offset > 0,
    quantity: summary.summary.closing,
    bridge: summary.summary.other_day,
    digest: summary.digest,
  });
}
async function step(key, fn) {
  if (state.done.includes(key)) return;
  if (state.pending) throw Error('incomplete command');
  state.pending = key;
  flush();
  if (key !== 'init') for (const u of [state.layer, state.store, state.checker]) await login(u);
  await fn();
  state.done.push(key);
  delete state.pending;
  flush();
}
async function cycle() {
  stage = 'check';
  await ready();
  const delta = (Date.parse(day()) - Date.parse(state.start)) / 86400000;
  const min = minutes();
  assert.ok(delta >= 0 && delta <= 4);
  if (delta === 0)
    await step('init', async () => {
      await prepare();
      await split();
    });
  if (delta > 0 && min >= 3) {
    assert.ok(state.done.includes(['init', 'first', 'late', 'third'][delta - 1]));
    await step('seal' + (delta - 1), () => closeDay(delta - 1));
  }
  if (min >= 540 && min < 1100) {
    if (delta === 1)
      await step('first', async () => {
        await post(await report(100), 100);
        await quantity(1100);
      });
    if (delta === 2)
      await step('second', async () => {
        record('RESTART_BEGIN');
        await stop();
        await start();
        record('RESTART_END');
        const r = await report(300);
        const short = await post(r, 300, 280);
        const reverse = await op(state.store, 'reverse', { ...ref(short), reason });
        await op(state.checker, 'approveReverse', ref(reverse));
        await post(r, 300);
        await quantity(1400);
      });
    if (delta === 3)
      await step('third', async () => {
        await post(state.late, 50);
        await quantity(1450);
      });
  }
  if (delta === 2 && min >= 1150 && min < 1250)
    await step('late', async () => {
      assert.ok(state.done.includes('second'));
      state.late = await report(50);
      record('PREVIOUS_DAY_SOURCE', { doc: state.late.id });
    });
  if (state.done.includes('seal3')) {
    state.finished = true;
    record('OBSERVATION_FINISHED', { physical: 'UNVERIFIED', H2: false });
  }
}
try {
  if (!state.finished && !state.failed) {
    await start();
    while (!state.finished) {
      await cycle();
      if (!state.finished) await wait(30000);
    }
  }
} catch (e) {
  state.failed = true;
  record('HOLD', { stage, failure: e.name, line: e.stack?.match(/window[.]mjs:(\d+)/)?.[1] });
  process.exitCode = 1;
} finally {
  await stop();
}
