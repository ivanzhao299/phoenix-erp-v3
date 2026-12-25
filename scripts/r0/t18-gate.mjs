// Assemble evidence for independent review. There is deliberately no approval or deploy operation.
import { evaluateCases } from './case-evaluation.mjs';
import { readFileSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const read = (name) => readFileSync(new URL('../../docs/closure/' + name, import.meta.url));
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
// The operational gate accepts only the approved local catalogue. No fixture fallback.
export const { required, matchFinalRun, review } = evaluateCases(read,
  'ce1b4d2971cf13290ce34b4cda0115d49960b1f106bdab158114057befb2d211');
const builtIn = fileURLToPath(new URL('../../docs/closure/t18.json', import.meta.url));
export function inspectFile(file = builtIn) {
  const root = realpathSync(dirname(file));
  const manifest = JSON.parse(readFileSync(file));
  // Only the controlled local rehearsal records live in a subdirectory.
  // External review bundles keep all files together, including private count originals.
  const fixtures = new Set(resolve(file) === builtIn ? Object.values(manifest.cases || {}) : []);
  const extracts = new Map();
  for (const name of ['round3-evidence.json', 'round4-evidence.json', 'round5-evidence.json', 'round6-evidence.json']) {
    const path = resolve(root, name);
    try {
      if (realpathSync(path) !== path) continue;
      const bytes = readFileSync(path);
      extracts.set(sha(bytes), bytes);
    } catch {
      // A missing rehearsal must only invalidate references to that file.
    }
  }
  return review(manifest, (ref, suffix = 'json') => {
    if (!/^[a-f0-9]{64}$/.test(ref)) throw Error('invalid digest');
    const dir = suffix === 'json' && fixtures.has(ref) ? 'site-proof' : '.';
    if (suffix === 'extract') return extracts.get(ref);
    const path = resolve(root, dir, ref + '.' + suffix);
    if (realpathSync(path) !== path) throw Error('unexpected path');
    return readFileSync(path);
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = inspectFile(process.argv[2]);
  console.log(JSON.stringify(result));
  if (result.status === 'HOLD') process.exitCode = 3;
}
