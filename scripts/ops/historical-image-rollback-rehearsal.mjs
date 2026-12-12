import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { captureRuntime, IMAGE_ID, REVISION } from './capture-production-runtime.mjs';
import { assertFloor, CONTRACT, migrationScope, rollbackEligibility } from './production-config-guard.mjs';
import { beginState, inspectCandidate, rollbackPlan } from './production-deployment-state.mjs';
import { composeArguments } from './phoenix-production-compose.mjs';

const referencePattern = /^ghcr\.io\/ivanzhao299\/phoenix-erp-v3\/(api|web)@(sha256:[a-f0-9]{64})$/;
const databaseImage = 'postgres:18-alpine';
const repository = fs.realpathSync(process.cwd());
const fixtureProject = 'phoenix-historical-rollback';
const socket = 'unix:///var/run/docker.sock';
const fixtureUser = 'phoenix_v3';
const fixtureDatabase = 'phoenix_erp';
const fixturePassword = 'phoenix-isolated-test-only';
const LAB_MARKER = 'phoenix-historical-rollback-fixture';

export function validateEvidence(value) {
  assert.ok(REVISION.test(value?.floorSha || ''));
  const current = {};
  const digestSet = new Set();
  const bind = (entry, expectedService) => {
    const ref = typeof entry?.reference === 'string' && entry.reference.match(referencePattern);
    assert.ok(ref && REVISION.test(entry.revision || '') && !digestSet.has(ref[2]));
    if (expectedService) assert.equal(ref[1], expectedService);
    digestSet.add(ref[2]);
    return { reference: ref[0], service: ref[1], imageId: ref[2], revision: entry.revision };
  };
  for (const service of ['api', 'web']) current[service] = bind(value.current?.[service], service);
  assert.equal(current.api.revision, current.web.revision);
  assert.equal(value.candidates?.length, 14);
  const candidates = value.candidates.map(entry => bind(entry));
  for (const service of ['api', 'web']) assert.equal(candidates.filter(entry => entry.service === service).length, 7);
  return { floorSha: value.floorSha, current, candidates };
}

const pin = entry => ({ imageId: entry.imageId, revision: entry.revision });
const pins = current => ({ api: pin(current.api), web: pin(current.web) });

function labPath() {
  assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  assert.equal(process.env.GITHUB_REPOSITORY, 'ivanzhao299/phoenix-erp-v3');
  assert.equal(process.env.GITHUB_REF, 'refs/heads/main');
  assert.match(process.env.GITHUB_RUN_ID || '', /^\d+$/);
  const temp = fs.realpathSync(process.env.RUNNER_TEMP);
  assert.ok(path.isAbsolute(temp) && temp !== '/');
  return path.join(temp, 'phoenix-historical-rollback');
}

function writeJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
}
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));

function command(binary, args, options = {}) {
  const { dockerConfig, ...rest } = options;
  return execFileSync(binary, args, {
    cwd: repository, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, DOCKER_HOST: socket, DOCKER_CONFIG: dockerConfig || '/nonexistent/phoenix-fixture-config' },
    timeout: 150_000, maxBuffer: 8 * 1024 * 1024, ...rest,
  }).trim();
}

const docker = (args, options) => command('docker', args, options);
const verifyLocalPin = (ref, entry) => assert.deepEqual(inspectCandidate(ref, entry.revision, docker), pin(entry));

function restore(evidence, directory, result) {
  assert.equal(docker(['ps', '-aq']), '');
  assert.match(docker(['info', '--format', '{{json .DriverStatus}}']), /io\.containerd\.snapshotter\.v1/);
  const auth = fs.mkdtempSync(path.join(directory, 'registry-'));
  fs.chmodSync(auth, 0o700);
  assert.ok(process.env.GHCR_READ_TOKEN);
  const options = { dockerConfig: auth };
  try {
    docker(['login', 'ghcr.io', '--username', process.env.GITHUB_ACTOR, '--password-stdin'],
      { ...options, input: process.env.GHCR_READ_TOKEN + '\n' });
    for (const entry of [...Object.values(evidence.current), ...evidence.candidates]) {
      const item = { ...entry, restore: 'HOLD', rehearsal: 'NOT_RUN' };
      result.images.push(item);
      let stage = 'PULL_BY_DIGEST';
      try {
        docker(['pull', '--platform', 'linux/amd64', entry.reference], options);
        stage = 'EXACT_LOCAL_ID_AND_REVISION';
        verifyLocalPin(entry.reference, entry);
        verifyLocalPin(entry.imageId, entry);
        const [platform, digests] = docker(['image', 'inspect', '--format',
          '{{.Os}}/{{.Architecture}}\t{{json .RepoDigests}}', entry.imageId]).split('\t');
        assert.equal(platform, 'linux/amd64');
        assert.ok(JSON.parse(digests).includes(entry.reference));
        item.restore = 'EXACT_ID_RESTORED';
      } catch {
        item.restoreReason = stage;
      }
      console.log(entry.reference, item.restore, item.restoreReason || '');
    }
  } finally {
    docker(['logout', 'ghcr.io'], options);
  }
  docker(['pull', databaseImage]);
}

export function composeFixture() {
  const service = (name, image, environment, test) => ({
    image, container_name: 'phoenix-v3-' + name, restart: 'no', environment,
    healthcheck: { test, interval: '2s', timeout: '4s', retries: 40, start_period: '5s' },
  });
  const db = service('db', databaseImage, {
    POSTGRES_USER: fixtureUser, POSTGRES_DB: fixtureDatabase, POSTGRES_PASSWORD: fixturePassword,
  }, ['CMD', 'pg_isready', '-U', fixtureUser, '-d', fixtureDatabase]);
  db.volumes = ['fixture-db:/var/lib/postgresql'];
  const api = service('api', '${API_IMAGE:?required}', {
    DB_HOST: 'db', DB_PORT: '5432', DB_USER: fixtureUser, DB_NAME: fixtureDatabase, DB_PASSWORD: fixturePassword,
    NODE_ENV: 'production', PORT: '3100', LOG_LEVEL: 'warn', CORS_ORIGINS: 'http://localhost',
    JWT_SECRET: 'phoenix-historical-rollback-fixture-not-production',
    CHANJET_READONLY_SYNC_ENABLED: 'false', CHANJET_ERP_INBOUND_SYNC_ENABLED: 'false',
    CHANJET_SYNC_POLICY: 'HOLD', CHANJET_READONLY_APPROVAL: '',
  }, ['CMD', 'curl', '-fsS', 'http://127.0.0.1:3100/api/readiness']);
  const web = service('web', '${WEB_IMAGE:?required}', {
    NODE_ENV: 'production', PORT: '3000', HOSTNAME: '0.0.0.0', API_TARGET: 'http://api:3100',
  }, ['CMD', 'curl', '-fsS', 'http://127.0.0.1:3000/login']);
  return { services: { db, api, web }, networks: { default: { internal: true } }, volumes: { 'fixture-db': {} } };
}

function fixtureEnv(current, directory, extra = {}) {
  return {
    PATH: process.env.PATH, DOCKER_HOST: socket, DOCKER_CONFIG: '/nonexistent/phoenix-fixture-config',
    COMPOSE_FILE: path.join(directory, 'docker-compose.yml'), COMPOSE_PROJECT_NAME: fixtureProject,
    API_IMAGE: current.api.imageId, WEB_IMAGE: current.web.imageId, ...extra,
  };
}

function fixtureUp(service, images, directory) {
  const args = composeArguments(directory, ['up', '-d', '--no-deps', '--wait', service], fixtureProject);
  docker(args, { cwd: directory, env: fixtureEnv(images, directory) });
}

function sql(args, input) {
  return docker(['exec', '-i', 'phoenix-v3-db', 'psql', '-X', '-v', 'ON_ERROR_STOP=1',
    '-U', fixtureUser, '-d', fixtureDatabase, ...args], { input });
}

function bootDatabase(evidence, directory) {
  const releasedSource = path.join(directory, 'released-source');
  fs.mkdirSync(releasedSource);
  const archive = execFileSync('git', ['archive', '--format=tar.gz', evidence.current.api.revision,
    'apps/api/ddl', 'apps/api/migrations', 'scripts/db-migrate.sh', 'scripts/bridge-schema-migrations-to-typeorm.sh',
    'scripts/ci/api-bootstrap-schema-fixture.sql'], { cwd: repository, maxBuffer: 16 * 1024 * 1024 });
  command('tar', ['-xzf', '-', '-C', releasedSource], { input: archive });
  const env = fixtureEnv(evidence.current, directory, { MIG_MODE: 'prod', MIG_DIR: path.join(releasedSource, 'apps/api') });
  fixtureUp('db', evidence.current, directory);
  assert.equal(docker(['network', 'inspect', fixtureProject + '_default', '--format', '{{.Internal}}']), 'true');
  for (const args of [['scripts/db-migrate.sh'], ['scripts/bridge-schema-migrations-to-typeorm.sh', '--apply']]) {
    command('bash', [path.join(releasedSource, args[0]), ...args.slice(1)],
      { cwd: directory, timeout: 600_000, env });
  }
  docker(['compose', 'run', '--rm', '--no-deps', '--pull', 'never', '-T', 'api',
    'node', 'node_modules/typeorm/cli.js', '-d', 'dist/database/data-source.js', 'migration:run', '--transaction', 'all'],
  { cwd: directory, timeout: 300_000, env });
  sql([], fs.readFileSync(path.join(releasedSource, 'scripts/ci/api-bootstrap-schema-fixture.sql')));
}

function containerObservation(service) {
  const [id, imageId, health, project, ports] = JSON.parse(docker(['inspect', '--format',
    '[{{json .Id}},{{json .Image}},{{json .State.Health.Status}},{{json (index .Config.Labels "com.docker.compose.project")}},{{json .NetworkSettings.Ports}}]',
    'phoenix-v3-' + service]));
  assert.equal(health, 'healthy');
  assert.equal(project, fixtureProject);
  assert.ok(ports == null || Object.values(ports).every(binding => binding == null));
  const networks = JSON.parse(docker(['inspect', '--format', '{{json .NetworkSettings.Networks}}', 'phoenix-v3-' + service]));
  assert.deepEqual(Object.keys(networks), [fixtureProject + '_default']);
  return { id, imageId };
}

function health() {
  const report = {};
  for (const service of ['api', 'web', 'db']) report[service] = containerObservation(service);
  const readiness = JSON.parse(docker(['exec', 'phoenix-v3-api', 'curl', '-fsS', 'http://127.0.0.1:3100/api/readiness']));
  assert.equal(readiness.status, 'READY');
  assert.equal(readiness.db, 'connected');
  assert.equal(docker(['exec', 'phoenix-v3-web', 'curl', '-fsS', '-o', '/dev/null', '-w', '%{http_code}',
    'http://127.0.0.1:3000/login']), '200');
  return report;
}

// Redirect only the production host admission boundary inside this disposable
// fixture. The shipped deployment CLI, transaction mutations, receipt writes,
// image pinning and container-health primitives run unchanged.
function stageCli(directory) {
  const fixtureOps = path.join(directory, 'ops');
  fs.mkdirSync(fixtureOps);
  const sourceOps = path.join(repository, 'scripts/ops');
  for (const file of fs.readdirSync(sourceOps, { withFileTypes: true })) {
    if (file.isFile() && /\.(mjs|json)$/.test(file.name) && !file.name.endsWith('.test.mjs')) {
      fs.copyFileSync(path.join(sourceOps, file.name), path.join(fixtureOps, file.name));
    }
  }
  const source = name => JSON.stringify(pathToFileURL(path.join(sourceOps, name)).href);
  fs.writeFileSync(path.join(fixtureOps, 'production-config-guard.mjs'), `
import fs from 'node:fs';
import path from 'node:path';
import { CONTRACT as base, assertRuntimePins, assertTransactionOwnership as owned, rollbackEligibility as eligible } from ${source('production-config-guard.mjs')};
import { captureRuntime } from './capture-production-runtime.mjs';
import { assertContained, readPinnedFile } from './production-trusted-paths.mjs';
export * from ${source('production-config-guard.mjs')};
export const CONTRACT = { ...base, stateDirectory: process.env.PHOENIX_REHEARSAL_STATE };
export const rollbackEligibility = (_root, floor, image) => eligible(${JSON.stringify(repository)}, floor, image);
export function verifyContext(root, directory) {
  if (root !== ${JSON.stringify(directory)} || !directory || path.dirname(directory) !== root ||
      !/^case-\\d+$/.test(path.basename(directory)) || directory !== CONTRACT.stateDirectory ||
      fs.realpathSync(directory) !== directory || fs.readFileSync(path.join(root, 'fixture'), 'utf8') !== ${JSON.stringify(LAB_MARKER)})
    throw Error('CONFIG_HOLD=FIXTURE_CONTEXT');
}
export function secureJson(file) {
  verifyContext(fs.realpathSync(process.cwd()), CONTRACT.stateDirectory);
  assertContained(file, CONTRACT.stateDirectory);
  return JSON.parse(readPinnedFile(file, { contract: CONTRACT }));
}
export function assertTransactionOwnership(directory, run) { return owned(directory, run, { readState: secureJson }); }
export function guardProduction(root, directory) {
  verifyContext(root, directory);
  const run = process.env.DEPLOY_RUN_ID;
  if (!assertTransactionOwnership(directory, run)) throw Error('CONFIG_HOLD=FIXTURE_TRANSACTION');
  const tx = secureJson(path.join(directory, 'deploy-' + run + '.json'));
  if (!(Date.parse(tx.expiresAt) > Date.now())) throw Error('CONFIG_HOLD=DEPLOY_TRANSACTION_EXPIRED');
  const actual = captureRuntime();
  for (const service of ['api', 'web']) {
    const allowed = [tx.previous[service], ...(tx.switched[service] ? [tx.candidates[service]] : [])];
    if (!allowed.some(pin => pin?.imageId === actual[service].imageId && pin?.revision === actual[service].revision))
      throw Error('CONFIG_HOLD=TRANSACTION_RUNTIME_DRIFT');
  }
  if (!tx.switched.api && !tx.switched.web) assertRuntimePins(actual, tx.active);
  return secureJson(path.join(directory, 'floor.json'));
}
`);
  fs.writeFileSync(path.join(fixtureOps, 'production-trusted-paths.mjs'), `
import fs from 'node:fs';
import { assertRegularFile as regular, readPinnedFile as pinned } from ${source('production-trusted-paths.mjs')};
export * from ${source('production-trusted-paths.mjs')};
export const inspectTrustedDirectory = (dir, contract) => {
  if (dir !== process.env.PHOENIX_REHEARSAL_STATE || fs.realpathSync(dir)!==dir) throw Error('CONFIG_HOLD=FIXTURE_STATE_DIRECTORY');
  const s=fs.lstatSync(dir);
  if (s.uid!==process.getuid() || (s.mode&0o777)!==0o700) throw Error('CONFIG_HOLD=FIXTURE_STATE_MODE');
  return {dev:s.dev,ino:s.ino,mode:s.mode};
};
export const assertRegularFile = s => regular(s,{uid:process.getuid()});
export const readPinnedFile = (f,o) => pinned(f,{...o,uid:process.getuid()},{inspectDirectory:inspectTrustedDirectory});
`);
  return fixtureOps;
}

function runCase(entry, evidence, directory, fixtureOps, index, floor, result) {
  const previous = { ...pins(evidence.current), [entry.service]: pin(entry) };
  const current = pins(evidence.current);
  const scope = migrationScope(repository, previous.api.revision, current.api.revision);
  const eligibility = rollbackEligibility(repository, floor, previous.api);
  result.migrationPaths = scope.changed;
  result.floorGate = eligibility.reason;
  const stateDir = path.join(directory, 'case-' + index);
  fs.mkdirSync(stateDir, { mode: 0o700 });
  const run = process.env.GITHUB_RUN_ID + '-' + index;
  const env = fixtureEnv(current, directory, {
    DEPLOY_RUN_ID: run, DEPLOY_MODE: entry.service, TARGET_SHA: current.api.revision, PHOENIX_REHEARSAL_STATE: stateDir,
  });
  const invoke = (...args) => command(process.execPath, [path.join(fixtureOps, 'production-deployment-state.mjs'), ...args], { cwd: directory, env });
  const stateFile = path.join(stateDir, 'deploy-' + run + '.json');
  const transaction = path.join(stateDir, 'transaction.json');
  const state = beginState({ previous, configSha: current.api.revision, target: current.api.revision,
    scope, floor, mode: entry.service });
  state.candidates[entry.service] = current[entry.service];
  state.switched[entry.service] = true;
  state.active = current;
  state.outcome = 'SWITCHING';
  state.protectedImages = [...new Set([...state.protectedImages, current[entry.service].imageId])];
  writeJson(stateFile, state);
  writeJson(path.join(stateDir, 'floor.json'), floor);
  writeJson(path.join(stateDir, 'active.json'), { ...state, active: previous });
  writeJson(transaction, { version: CONTRACT.version, phase: 'IN_PROGRESS', runId: run, target: state.target, configSha: state.configSha });

  if (scope.changed.length) {
    let blocked = false;
    try { invoke('rollback-plan'); }
    catch (error) { blocked = String(error.stderr).trim() === 'ROLLBACK_HOLD=SCHEMA_COMPATIBILITY'; }
    assert.ok(blocked);
    assert.equal(readJson(stateFile).outcome, 'SWITCHING');
    result.rehearsal = 'SCHEMA_COMPATIBILITY_HOLD';
    return;
  }
  result.stage = 'historical_initial_health';
  fixtureUp(entry.service, previous, directory);
  const before = health();
  assert.deepEqual(captureRuntime(docker), previous);
  const ledger = () => sql(['-Atc', "SELECT md5(string_agg(name || ':' || timestamp, ',' ORDER BY id)) FROM migrations"]);
  const beforeLedger = ledger();
  assert.match(beforeLedger, /^[a-f0-9]{32}$/);
  result.stage = 'forward_switch';
  fixtureUp(entry.service, current, directory);
  const switched = health();
  assert.deepEqual(captureRuntime(docker), current);
  assert.notEqual(switched[entry.service].id, before[entry.service].id);
  result.stage = 'rollback_plan_and_pin';
  const expected = [{ service: entry.service, ...previous[entry.service] }];
  assert.deepEqual(rollbackPlan(state, eligibility), expected);
  assert.deepEqual(JSON.parse(invoke('rollback-plan')), expected);
  assert.equal(invoke('rollback-pin', entry.service), 'DEPLOYMENT_STATE=ROLLING_BACK');
  result.stage = 'rollback_compose';
  fixtureRollbackCompose(fixtureOps, env, directory, ['up', '-d', '--no-deps', '--wait', entry.service]);
  const after = health();
  assert.notEqual(after[entry.service].id, switched[entry.service].id);
  assert.deepEqual(captureRuntime(docker), previous);
  const other = entry.service === 'api' ? 'web' : 'api';
  for (const service of [other, 'db']) assert.deepEqual(after[service], before[service]);
  assert.equal(ledger(), beforeLedger);
  result.stage = 'rollback_receipt';
  assert.equal(invoke('rolled-back'), 'DEPLOYMENT_STATE=ROLLED_BACK');
  const active = readJson(path.join(stateDir, 'active.json'));
  assert.equal(active.outcome, 'ROLLED_BACK');
  assert.deepEqual(active.active, previous);
  assert.deepEqual(readJson(stateFile).active, previous);
  assert.equal(fs.existsSync(transaction), false);
  result.rehearsal = 'ROLLED_BACK_WITH_HEALTHY_RUNTIME';
  result.databaseContainerUnchanged = true;
  result.migrationLedgerUnchanged = true;
  result.otherServiceUnchanged = true;
  delete result.stage;
}

function fixtureRollbackCompose(directory, env, root, args) {
  return command(process.execPath, ['--input-type=module', '-e', `
import { runCompose } from ${JSON.stringify(pathToFileURL(path.join(directory, 'phoenix-production-compose.mjs')).href)};
import { execFileSync } from 'node:child_process';
const assertInternalFixture = () => {
  if (execFileSync('docker', ['network','inspect','phoenix-historical-rollback_default','--format','{{.Internal}}'], {encoding:'utf8'}).trim() !== 'true')
    throw Error('FIXTURE_NETWORK_NOT_INTERNAL');
};
runCompose(process.argv.slice(1), {
  backgroundMount: assertInternalFixture, backgroundFence: assertInternalFixture,
});
`, '--', ...args], { cwd: root, env });
}

function rehearse(evidence, directory, result) {
  const floor = { version: CONTRACT.version, phase: 'READY', floorSha: evidence.floorSha, project: fixtureProject,
    chanjetPolicy: 'HOLD', operationalTuple: { CHANJET_READONLY_SYNC_ENABLED: 'false', CHANJET_ERP_INBOUND_SYNC_ENABLED: 'false' } };
  assertFloor(repository, floor, evidence.current.api.revision, { targetTree: true });
  assert.equal(docker(['ps', '-aq']), '');
  fs.writeFileSync(path.join(directory, 'fixture'), LAB_MARKER);
  writeJson(path.join(directory, 'docker-compose.yml'), composeFixture());
  fs.writeFileSync(path.join(directory, '.env'), '');
  const fixtureOps = stageCli(directory);
  result.stage = 'initialize_disposable_database';
  bootDatabase(evidence, directory);
  result.stage = 'baseline_health';
  for (const service of ['api', 'web']) fixtureUp(service, evidence.current, directory);
  health();
  delete result.stage;
  for (const [index, entry] of evidence.candidates.entries()) {
    const item = result.images.find(row => row.imageId === entry.imageId);
    if (item.restore !== 'EXACT_ID_RESTORED') continue;
    try {
      runCase(entry, evidence, directory, fixtureOps, index + 1, floor, item);
    } catch (error) {
      item.rehearsal = 'HOLD';
      console.log(entry.reference, item.rehearsal, item.stage || 'planner', error.code || 'CHECK_FAILED');
    } finally {
      fixtureUp(entry.service, evidence.current, directory);
      health();
      writeJson(path.join(directory, 'result.json'), result);
    }
  }
}

function main() {
  const directory = labPath();
  const file = path.join(directory, 'evidence.json');
  const resultFile = path.join(directory, 'result.json');
  const operation = process.argv[2];
  if (operation === 'validate') {
    const evidence = validateEvidence(JSON.parse(process.env.PHOENIX_IMAGE_EVIDENCE || 'null'));
    fs.mkdirSync(directory, { mode: 0o700 });
    writeJson(file, { floorSha: evidence.floorSha, current: evidence.current, candidates: evidence.candidates });
    return;
  }
  const evidence = validateEvidence(readJson(file));
  const result = operation === 'restore'
    ? { schema: 'phoenix.historical-image-rollback-rehearsal/v1', workflowSha: process.env.GITHUB_SHA, ...evidence, images: [] }
    : readJson(resultFile);
  try {
    if (operation === 'restore') {
      restore(evidence, directory, result);
      if (Object.values(evidence.current).some(entry => !result.images.some(row => row.imageId === entry.imageId &&
        row.restore === 'EXACT_ID_RESTORED'))) throw Error('BASELINE_IMAGE_RESTORE_FAILED');
    } else if (operation === 'rehearse') {
      rehearse(evidence, directory, result);
      if (evidence.candidates.some(entry => !result.images.some(row => row.imageId === entry.imageId &&
        row.restore === 'EXACT_ID_RESTORED' && ['ROLLED_BACK_WITH_HEALTHY_RUNTIME', 'SCHEMA_COMPATIBILITY_HOLD'].includes(row.rehearsal)))) {
        throw Error('INCOMPLETE_REHEARSAL');
      }
    } else {
      throw Error('INVALID_OPERATION');
    }
  } finally {
    writeJson(resultFile, result);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(); }
  catch (error) {
    // Registry command errors can contain signed redirects; keep details out of logs.
    console.error('HISTORICAL_IMAGE_REHEARSAL=HOLD', error.code || (process.argv[2] === 'restore' ? 'RESTORE_FAILED' : error.message.split('\n')[0]));
    process.exitCode = 1;
  }
}
