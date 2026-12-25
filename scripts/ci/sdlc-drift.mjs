// Inventory check only. Do not emit GitHub response bodies, variables or secrets.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { inventory } from '../r0/ci-inventory.mjs';
import { joinRegistry } from '../r0/ci-sdlc.mjs';
import { audit } from './check-actions-policy.mjs';

const historic = new Set(['phoenix-oidc-runner-probe.yml','production-root-disk-audit.yml',
  'schema-object-manifest-runtime.yml','vet-1124-ci-evidence-diagnostic.yml']);
const disabled = 'production-retired-image-cleanup-20261212.yml';
const pins = JSON.parse(readFileSync(new URL('../../.github/workflow-registry.json',import.meta.url)));
export function compare(rows, tsv, expected=pins) {
  if (!rows.length) throw Error('No tracked workflows');
  const all = joinRegistry(rows,tsv);
  const registered = all.map(row=>row.id).filter(Boolean);
  const holds = [];
  if (registered.length !== new Set(registered).size) holds.push('DUPLICATE_ID');
  const current=new Map(all.map(r=>[r.file,r]));
  for (const [file,row] of Object.entries(expected)) {
    const live=current.get(file);
    if (!live?.id || live.id !== row.id || live.state !== row.state) holds.push('REGISTRY_BINDING');
  }
  let registryOnly = 0;
  for (const r of all) {
    if (r.id && !Object.hasOwn(expected,r.file)) holds.push('REGISTRATION_REVIEW');
    if (!r.jobs) {
      registryOnly++;
      if (!historic.has(r.file)) holds.push('UNREVIEWED_REGISTRATION');
    } else if (historic.has(r.file) || r.state !== (r.file === disabled ? 'disabled_manually' : 'active'))
      holds.push('WORKFLOW_STATE');
  }
  return {tracked:rows.length,registered:registered.length,registryOnly,holds:[...new Set(holds)]};
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const policy=audit();
  const result=compare(inventory(),readFileSync(process.argv[2],'utf8'));
  if (process.env.GITHUB_ACTIONS === 'true' &&
      (process.env.GITHUB_REF !== 'refs/heads/main' || process.env.GITHUB_REPOSITORY !== 'ivanzhao299/phoenix-erp-v3' ||
       process.env.PROTECTED_MAIN !== 'true')) result.holds.push('MAIN_UNPROTECTED');
  console.log(JSON.stringify({policy,...result,deploymentAllowed:false}));
  if(result.holds.length) process.exitCode=3;
}
