import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { captureRuntime, executionEnv } from './capture-production-runtime.mjs';
import { envRecords } from './update-managed-chanjet-env.mjs';

export const operatorKey = 'FARM_FEED_CUTOVER_OPERATORS';
const root = '/data/phoenix-erp';
const hold = reason => { throw new Error('FEED_OPERATOR_CONFIG_HOLD=' + reason); };

function validUserId(value) {
  return typeof value === 'string' && /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n;
}

export function prepareOperatorConfig(source, current, userId) {
  if (!validUserId(userId)) hold('USER_ID');
  const ids = current ? current.split(',').map(value => value.trim()) : [];
  if (ids.some(value => !validUserId(value))) hold('EXISTING_ROSTER');
  if (ids.includes(userId)) return { source, value: current, changed: false };
  const records = envRecords(source);
  const value = [...ids, userId].join(',');
  const oldEntry = records.find(entry => entry.key === operatorKey);
  const newline = oldEntry?.raw.endsWith('\r\n') ? '\r\n' : '\n';
  const entry = operatorKey + '=' + value + newline;
  const next = oldEntry
    ? records.map(record => record === oldEntry ? entry : record.raw).join('')
    : source + (source && !source.endsWith('\n') ? '\n' : '') + entry;
  return { source: next, value, changed: true };
}

function composedValue(envPath, runtime) {
  const config = JSON.parse(execFileSync('docker', ['compose', '--env-file', envPath, '-f', path.join(root, 'docker-compose.yml'),
    'config', '--format', 'json'], {
    cwd: root,
    env: { ...executionEnv(), API_IMAGE: runtime.api.imageId, WEB_IMAGE: runtime.web.imageId },
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000,
  }));
  const value = config.services.api.environment[operatorKey];
  if (typeof value !== 'string') hold('COMPOSE_KEY');
  return value;
}

function register(userId, revision) {
  if (!/^[a-f0-9]{40}$/.test(revision ?? '')) hold('RUNTIME_REVISION');
  const runtime = captureRuntime();
  if (runtime.api.revision !== revision || runtime.web.revision !== revision) hold('RUNTIME_MOVED');
  const envPath = path.join(root, '.env');
  const currentFd = fs.openSync(envPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let original, bytes;
  try {
    original = fs.fstatSync(currentFd);
    if (!original.isFile() || original.nlink !== 1 || (original.mode & 0o7777) !== 0o600) hold('FILE_METADATA');
    bytes = fs.readFileSync(currentFd);
  } finally { fs.closeSync(currentFd); }
  const source = bytes.toString('utf8');
  if (!Buffer.from(source).equals(bytes)) hold('FILE_ENCODING');
  const next = prepareOperatorConfig(source, composedValue(envPath, runtime), userId);
  if (!next.changed) return 'ALREADY_CONFIGURED';

  const staging = fs.mkdtempSync(path.join(root, '.feed-operator-'));
  const staged = path.join(staging, '.env');
  try {
    const fd = fs.openSync(staged, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, next.source);
      fs.fchownSync(fd, original.uid, original.gid);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    if (composedValue(staged, runtime) !== next.value) hold('COMPOSE_ROUND_TRIP');
    const current = fs.lstatSync(envPath);
    if (current.dev !== original.dev || current.ino !== original.ino || current.nlink !== original.nlink ||
        current.mode !== original.mode || current.uid !== original.uid || current.gid !== original.gid ||
        !fs.readFileSync(envPath).equals(bytes)) hold('FILE_MOVED');
    fs.renameSync(staged, envPath);
    const directory = fs.openSync(root, 'r');
    try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
    return 'CONFIGURED';
  } finally {
    if (fs.existsSync(staged)) fs.unlinkSync(staged);
    fs.rmdirSync(staging);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.getuid() !== 0 || fs.realpathSync(process.cwd()) !== root) hold('CONTEXT');
    const [userId, revision, ...extra] = process.argv.slice(2);
    if (extra.length) hold('ARGUMENTS');
    console.log('FEED_OPERATOR_CONFIG=' + register(userId, revision) + ';userId=' + userId);
  } catch (error) {
    console.error(/^FEED_OPERATOR_CONFIG_HOLD=[A-Z_]+$/.test(error.message) ? error.message : 'FEED_OPERATOR_CONFIG_HOLD=UNVERIFIED');
    process.exitCode = 1;
  }
}
