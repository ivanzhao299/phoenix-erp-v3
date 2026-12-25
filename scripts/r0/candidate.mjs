// Bind the actual image archive and scan to one checkout. No registry access or deployment.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReadStream, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { identity } from './required.mjs';

const root = 'tmp/r0/candidate';
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
export async function hashFile(file) {
  const stat = lstatSync(file);
  assert.ok(stat.isFile() && stat.size > 0);
  const h = createHash('sha256');
  for await (const chunk of createReadStream(file)) h.update(chunk);
  return h.digest('hex');
}

// With a containerd image store .Id can be the index, distinct from the platform config.
export function platformConfig(archive) {
  const member = name => execFileSync('tar', ['-xOf', archive, '--', name], { maxBuffer: 4 * 1024 * 1024 });
  const entries = JSON.parse(member('manifest.json'));
  assert.ok(Array.isArray(entries) && entries.length === 1);
  const { Config: path, Layers: layers } = entries[0];
  assert.match(path, /^(?:blobs\/sha256\/[0-9a-f]{64}|[0-9a-f]{64}\.json)$/);
  const bytes = member(path);
  const hash = createHash('sha256').update(bytes).digest('hex');
  assert.ok(path === 'blobs/sha256/' + hash || path === hash + '.json');
  const config = JSON.parse(bytes);
  assert.equal(config.os + '/' + config.architecture, 'linux/amd64');
  assert.ok(Array.isArray(layers) && layers.length > 0 && layers.length === config.rootfs.diff_ids.length);
  assert.equal(config.config.User, '65532:65532');
  return 'sha256:' + hash;
}

export async function describe(dir, env, imageId) {
  const id = identity(env);
  assert.match(imageId, /^sha256:[a-f0-9]{64}$/);
  assert.equal(git('rev-parse', 'HEAD'), id.sha);
  assert.equal(git('status', '--porcelain', '--untracked-files=all', '--', 'apps/api', 'apps/web/r0',
    'deploy', 'scripts/r0', 'scripts/ci', '.github/workflows', '.github/action-lock.json', 'pnpm-lock.yaml', 'package.json', 'pnpm-workspace.yaml'), '');
  const report = JSON.parse(readFileSync(join(dir, 'pilot.cdx.json'), 'utf8'));
  assert.ok(report.bomFormat === 'CycloneDX' && Array.isArray(report.components) && report.components.length);
  return {
    format: 'phoenix-pilot/2', ...id, profile: 'R2', platform: 'linux/amd64', imageId,
    config: platformConfig(join(dir, 'pilot.tar')),
    lock: await hashFile('pnpm-lock.yaml'), dockerfile: await hashFile('deploy/Dockerfile.pilot'),
    schema: git('rev-parse', 'HEAD:apps/api/src/database/migrations/r0'),
    workflow: await hashFile('.github/workflows/deploy.yml'),
    actions: await hashFile('.github/action-lock.json'),
    workflowTree: git('rev-parse', 'HEAD:.github/workflows'),
    ciTree: git('rev-parse', 'HEAD:scripts/ci'),
    archive: await hashFile(join(dir, 'pilot.tar')), sbom: await hashFile(join(dir, 'pilot.cdx.json')),
    deploymentAllowed: false,
  };
}

export function verifyBinding(saved, expected) {
  assert.deepEqual(saved, expected);
  return saved.imageId;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = join(root, 'candidate.json');
  const [mode, param] = process.argv.slice(2);
  if (mode === 'seal') {
    const evidence = await describe(root, process.env, param);
    writeFileSync(file, JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx' });
    console.log('PILOT_BOUND=' + await hashFile(file));
  } else {
    assert.ok(['verify', 'readback'].includes(mode));
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    const id = verifyBinding(saved, await describe(root, process.env, saved.imageId));
    if (mode === 'readback') assert.equal(platformConfig(param), saved.config);
    console.log(id);
  }
}
