// Build in the workspace's standard output directory. The original app stays under
// r0/app so web lint, source reviews and the existing typecheck see every source file.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const web = fileURLToPath(new URL('../../apps/web/', import.meta.url));
const build = resolve(web, 'build/r0');
mkdirSync(build, { recursive: true });
for (const name of ['app', 'next.config.mjs']) {
  const source = resolve(web, 'r0', name);
  const target = resolve(build, name);
  try {
    symlinkSync(source, target, name === 'app' ? 'dir' : 'file');
  } catch (error) {
    if (error.code !== 'EEXIST' || realpathSync(target) !== source) throw error;
  }
}
const config = JSON.parse(readFileSync(resolve(web, 'r0/tsconfig.json'), 'utf8'));
writeFileSync(resolve(build, 'tsconfig.json'), JSON.stringify({ ...config, extends: '../../tsconfig.json' }));
execFileSync(process.execPath, [resolve(web, 'node_modules/next/dist/bin/next'), 'build', build, '--webpack'], {
  cwd: web,
  stdio: 'inherit',
});
