import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync,writeFileSync,readFileSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseRaw,classify,deploymentDocsOnly,decide,full,validRuntime,eventBase,trustedJob,trustedArtifact,matchingReceipt,receiptFromZip } from './incremental-build-proof.mjs';

const css='apps/web/public/runtime-design-system.css';
const ts='apps/web/src/app/(admin)/store/page.tsx';
const mod=p=>({oldMode:'100644',newMode:'100644',status:'M',path:p});
const flags=x=>[x.apiCompile,x.apiUnit,x.webCompile];
const A='a'.repeat(40),B='b'.repeat(40),C='c'.repeat(40),H='1'.repeat(64);
const R='ivanzhao299/phoenix-erp-v3', RID=1239767008;
const workflow='.github/workflows/ci-build.yml';
const now=Date.parse('2027-01-02T09:20:00Z'),date='2027-01-02T08:00:00Z';
const runtime={imageOs:'ubuntu26',imageVersion:'20270101.1.0',runnerOs:'Linux',runnerArch:'X64',platform:'linux',arch:'x64',node:'v20.20.1',pnpm:'9.15.9'};
const jobNames=['API typecheck','API build','API unit tests (jest)','Web typecheck','Web build','Egg inventory daily PostgreSQL acceptance','Check nullable-in-unique constraints (g198)','Check constraint drift (g201)','Verify incremental build proof controls','Select verified incremental scope','Install dependencies','Record successful CI build proof','Upload successful CI build proof'];
function fixture(){
 const source={id:100,run_attempt:1,workflow_id:299727510,path:workflow,repository:{id:RID},head_repository:{id:RID},
   event:'push',head_branch:'main',status:'completed',conclusion:'success',head_sha:A,run_started_at:date,updated_at:date};
 const jobs=[{name:'Typecheck, Build, Basic Tests',status:'completed',conclusion:'success',run_id:100,run_attempt:1,
  steps:jobNames.map(name=>({name,status:'completed',conclusion:'success'}))}];
 const receipt={version:1,repositoryId:RID,repository:R,workflow,full:true,runId:100,attempt:1,head:A,workflowHash:H,runtime:{...runtime}};
 const artifact={id:121,name:'phoenix-ci-proof-100-1',expired:false,size_in_bytes:200,created_at:date,
    digest:'sha256:'+'2'.repeat(64),workflow_run:{id:100,head_sha:A,repository_id:RID,head_repository_id:RID}};
 const data={source,jobs,receipt,artifact};
 const g={ancestor:()=>true,scope:()=>classify([mod(css)]),workflowHash:()=>H,reviewed:()=>({apiCompile:true,apiUnit:true,webCompile:true})};
 const n={runs:()=>[{id:100,head_sha:A}],run:()=>data.source,jobs:()=>data.jobs,artifacts:()=>[data.artifact],archive:()=>Buffer.from('fixture')};
 const input={head:C,base:B,toolchain:{...runtime},now};
 return {data,g,n,input,run:()=>decide(input,{graph:g,native:n,receiptFromZip:()=>data.receipt})};
}
const fallback=f=>{const result=f.run();assert.deepEqual(flags(result),[false,false,false]);assert.equal(result.sourceRun,undefined)};
test('single modified reviewed CSS -> backend compiler/Jest only, never Web or DB',()=>assert.deepEqual(flags(classify([mod(css)])),[true,true,false]));
test('modified Web TSX -> API compiler only, retain cross-domain Jest',()=>assert.deepEqual(flags(classify([mod(ts)])),[true,false,false]));
test('governance markdown -> compiler only; API/Web tests and DB/security continue',()=>assert.deepEqual(flags(classify([mod('AGENTS.md'),{oldMode:'000000',newMode:'100644',status:'A',path:'docs/ops/templates/devsecops/work-package.md'}])),[true,false,true]));
for(const [label,rows] of [
 ['API finance', [mod('apps/api/src/modules/finance-v2/foo.ts'),mod(css)]],
 ['DB migration',[mod('apps/api/src/database/migrations/new.ts')]],
 ['old SQL migration',[mod('migrations/20260623.sql')]],
 ['lockfile',[mod(css),mod('pnpm-lock.yaml')]],
 ['workflow',[mod('.github/workflows/ci-security.yml'),mod(css)]],
 ['selector change',[mod('scripts/ci/incremental-build-proof.mjs'),mod(css)]],
 ['shared tests',[mod('scripts/test-egg-daily-pg.sh'),mod(css)]],
 ['public JS',[mod('apps/web/public/service-worker.js')]],
 ['new Web file',[{...mod(ts),status:'A',oldMode:'000000'}]],
 ['deleted CSS',[{...mod(css),status:'D',newMode:'000000'}]],
 ['symlink',[{...mod(css),newMode:'120000',status:'T'}]],
 ['mode change',[{...mod(css),newMode:'100755'}]],
 ['submodule',[{...mod(css),newMode:'160000',status:'T'}]],
 ['unknown doc data',[mod('docs/schema-snapshot.sql')]],
 ['mixed docs and Web',[mod('AGENTS.md'),mod(css)]],
 ['unknown file',[mod('unreviewed.md')]],
 ['no change',[]]
])test('full: '+label,()=>assert.deepEqual(flags(classify(rows)),[false,false,false]));
const raw=(p,mode='100644',status='M')=>Buffer.from(':'+mode+' 100644 '+A+' '+B+' '+status+'\0'+p+'\0');
test('raw parses spaces and exact Git metadata',()=>assert.deepEqual(parseRaw(raw('apps/web/src/app/(admin)/foo x.css')),[mod('apps/web/src/app/(admin)/foo x.css')]));
for(const p of ['../escape.css','/root/a.css','web/a\nb.css','web\\path.css','a//b.css','a/./b.css','\uFFFD.css'])test('raw rejects malformed '+JSON.stringify(p),()=>assert.throws(()=>parseRaw(raw(p))));
test('raw rejects truncated NUL, renamed metadata and duplicate path',()=>{assert.throws(()=>parseRaw(raw(css).subarray(0,-1)));assert.throws(()=>parseRaw(raw(css,'100644','R100')));assert.throws(()=>parseRaw(Buffer.concat([raw(css),raw(css)])));});
test('native protected main proof permits exact reviewed CSS scope',()=>{const f=fixture(),r=f.run();assert.deepEqual(flags(r),[true,true,false]);assert.equal(r.sourceRun,100);assert.equal(r.sourceSha,A)});
test('native source scope reduces event scope, not union',()=>{const f=fixture();f.g.scope=(x)=>classify([mod(x===B?css:ts)]);assert.deepEqual(flags(f.run()),[true,false,false])});
test('reviewed source API boundary must match; changed API source is full',()=>{const f=fixture();f.g.reviewed=x=>x===A?full('changed'):({apiCompile:true,apiUnit:true,webCompile:true});fallback(f)});
test('reviewed Web boundary changed only -> docs can reuse only audited API compilation',()=>{const f=fixture();f.g.scope=()=>classify([mod('AGENTS.md')]);f.g.reviewed=()=>({apiCompile:true,apiUnit:true,webCompile:false});assert.deepEqual(flags(f.run()),[true,false,false])});
test('all frozen boundary pins missing -> no network/proof use',()=>{const f=fixture();f.g.reviewed=()=>full('unreviewed');f.n.runs=()=>{throw Error('must not call')};fallback(f)});
test('non-ancestor base -> do not read runs',()=>{const f=fixture();f.g.ancestor=()=>false;f.n.runs=()=>{throw Error('must not call')};fallback(f)});
test('real graph source must be ancestor; listing cannot override',()=>{const f=fixture();f.g.ancestor=x=>x!==A;fallback(f)});
for(const [label,edit] of [
 ['PR source',f=>f.data.source.event='pull_request'],
 ['manual source',f=>f.data.source.event='workflow_dispatch'],
 ['fork',f=>f.data.source.head_repository={id:42}],
 ['wrong branch',f=>f.data.source.head_branch='feature'],
 ['wrong workflow',f=>f.data.source.workflow_id=9],
 ['wrong workflow file',f=>f.data.source.path='.github/workflows/other.yml'],
 ['native job failed',f=>f.data.jobs[0].conclusion='failure'],
 ['native run failure',f=>f.data.source.conclusion='failure'],
 ['cancelled source',f=>f.data.source.status='in_progress'],
 ['API check skipped',f=>f.data.jobs[0].steps[0].conclusion='skipped'],
 ['DB skipped',f=>f.data.jobs[0].steps.find(x=>x.name==='Egg inventory daily PostgreSQL acceptance').conclusion='skipped'],
 ['proof upload skipped',f=>f.data.jobs[0].steps.at(-1).conclusion='skipped'],
 ['missing proof step',f=>f.data.jobs[0].steps.pop()],
 ['rerun mismatch',f=>f.data.source.run_attempt=2],
 ['source run older',f=>f.data.source.run_started_at='2026-12-20T01:00:00Z'],
 ['source future',f=>f.data.source.updated_at='2027-02-03T01:00:00Z'],
 ['old artifact',f=>f.data.artifact.created_at='2026-12-12T01:00:00Z'],
 ['expired artifact',f=>f.data.artifact.expired=true],
 ['wrong artifact identity',f=>f.data.artifact.workflow_run.head_sha=B],
 ['oversize artifact',f=>f.data.artifact.size_in_bytes=999999],
 ['missing digest',f=>delete f.data.artifact.digest],
 ['duplicated artifact',f=>f.n.artifacts=()=>[f.data.artifact,f.data.artifact]],
 ['wrong receipt sha',f=>f.data.receipt.head=B],
 ['wrong receipt repo',f=>f.data.receipt.repositoryId=42],
 ['wrong receipt run',f=>f.data.receipt.runId=999],
 ['reused receipt',f=>f.data.receipt.full=false],
 ['workflow source changed',f=>f.g.workflowHash=x=>x===A?'2'.repeat(64):H],
 ['runner image changed',f=>f.data.receipt.runtime.imageVersion='older'],
 ['pnpm changed',f=>f.data.receipt.runtime.pnpm='9.0.0'],
 ['runner fingerprint absent',f=>delete f.data.receipt.runtime.imageOs],
 ['node changed',f=>f.data.receipt.runtime.node='v20.1.0'],
 ['proof scope includes other changes',f=>f.g.scope=x=>x===A?full('mixed'):classify([mod(css)])],
 ['native source attempted error',f=>f.n.run=()=>{throw Error('403')}],
 ['native archive failure',f=>f.n.archive=()=>{throw Error('403')}]
])test('cannot reuse: '+label,()=>{const f=fixture();edit(f);fallback(f)});
test('invalid runtime manifests reject unknown fields',()=>assert.equal(validRuntime({...runtime,arbitrary:'1'}),false));
test('trusted PR native base and exact checkout',()=>assert.equal(eventBase({pull_request:{base:{ref:'main',repo:{id:RID},sha:B}}},{GITHUB_ACTIONS:'true',GITHUB_EVENT_NAME:'pull_request',GITHUB_REPOSITORY:R,GITHUB_SHA:C},C),B));
test('manual or attacker event cannot select',()=>assert.throws(()=>eventBase({}, {GITHUB_ACTIONS:'true',GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_REPOSITORY:R,GITHUB_SHA:C},C)));
test('protected main push native base and exact checkout',()=>assert.equal(eventBase({ref:'refs/heads/main',repository:{id:RID},after:C,before:B},{GITHUB_ACTIONS:'true',GITHUB_EVENT_NAME:'push',GITHUB_REPOSITORY:R,GITHUB_REF:'refs/heads/main',GITHUB_SHA:C},C),B));
test('zip exact digest, one filename, no extraction traversal or altered payload',()=>{
 const d=mkdtempSync(join(tmpdir(),'phx-proof-test-'));
 try{
   writeFileSync(join(d,'receipt.json'),'{"version":1}');
   execFileSync('zip',['-q',join(d,'proof.zip'),'receipt.json'],{cwd:d});
   const b=readFileSync(join(d,'proof.zip')),sum=createHash('sha256').update(b).digest('hex');
   assert.deepEqual(receiptFromZip(b,sum),{version:1});assert.throws(()=>receiptFromZip(b,'0'.repeat(64)));
   writeFileSync(join(d,'extra.txt'),'x');
   execFileSync('zip',['-q',join(d,'proof.zip'),'extra.txt'],{cwd:d});
   const b2=readFileSync(join(d,'proof.zip')),sum2=createHash('sha256').update(b2).digest('hex');
   assert.throws(()=>receiptFromZip(b2,sum2));
 }finally{rmSync(d,{recursive:true})}
});
test('workflow conditions preserve immutable migration/DB gates and protected-base selector',()=>{
 const wf=readFileSync(new URL('../../.github/workflows/ci-build.yml',import.meta.url),'utf8');
 assert.match(wf,/name: Egg inventory daily PostgreSQL acceptance\n        run: bash scripts\/test-egg-daily-pg.sh/);
 assert.match(wf,/name: Check nullable-in-unique constraints \(g198\)\n        run: node scripts\/check-nullable-in-unique.js/);
 assert.match(wf,/name: Check constraint drift \(g201\)\n        run: node scripts\/check-constraint-drift.js/);
 assert.match(wf,/git show "\$base:scripts\/ci\/incremental-build-proof.mjs"/);
 assert.match(wf,/cmp -s "\$proof_script" scripts\/ci\/incremental-build-proof.mjs/);
 assert.match(wf,/permissions:\n  contents: read\n  packages: read\n  actions: read/);
 assert.match(wf,/persist-credentials: false/);
 assert.match(wf,/github.event_name == 'push' && github.ref == 'refs\/heads\/main'/);
 assert.match(wf,/steps.incremental.outputs.reuse_api_compile != 'true' && steps.incremental.outputs.reuse_api_unit != 'true' && steps.incremental.outputs.reuse_web_compile != 'true'/);
 for(const x of ['API typecheck','API build','API unit tests (jest)','Web typecheck','Web build'])assert.ok(wf.includes('name: '+x+'\n        if: steps.incremental.outputs.reuse_'));
 assert.doesNotMatch(wf,/actions: write|pull-requests: write|contents: write|packages: write/);
});

for(const name of ['AGENTS.md','CLAUDE.md','PROJECT_COMMAND_CENTER.md','agents/erp-agent.md','docs/development-environment/cleanup-policy.md','docs/ops/AGENT_RELEASE_STATE_MACHINE.md','docs/ops/DEVSECOPS_WORKFLOW.md','docs/ops/templates/devsecops/work-package.md'])test('no new image, retain tests: '+name,()=>assert.equal(deploymentDocsOnly([mod(name)]),true));
for(const name of ['docs/ops/runs/acceptance.md','docs/ops/production-income-receipt.md','docs/ops/PRODUCTION_APPROVAL.md','docs/schema-notice.md','migrations/README.md','scripts/ops/prepare.mjs','apps/web/src/app/page.tsx','pnpm-lock.yaml','docs/development-environment/config.json'])test('cannot suppress image for '+name,()=>assert.equal(deploymentDocsOnly([mod(name)]),false));
test('docs image selector rejects unknown, removed, binary/mixed paths',()=>{assert.equal(deploymentDocsOnly([]),false);assert.equal(deploymentDocsOnly([{...mod('AGENTS.md'),status:'D',newMode:'000000'}]),false);assert.equal(deploymentDocsOnly([mod('AGENTS.md'),mod('pnpm-lock.yaml')]),false);assert.equal(deploymentDocsOnly([{...mod('AGENTS.md'),newMode:'120000'}]),false)});
test('deploy still runs full regression for docs, normal image and manual dispatch gates untouched',()=>{
 const wf=readFileSync(new URL('../../.github/workflows/deploy.yml',import.meta.url),'utf8');
 assert.match(wf,/name: Detect verified governance docs-only push\n        id: docs\n        if: github.event_name == 'push' && github.ref == 'refs\/heads\/main'/);
 assert.match(wf,/elif \[ "\$OPS_ONLY" = "true" \]; then\n +MODE="ops-only"\n +elif \[ "\$IS_PUSH" = "true" \] && \[ "\$GOV_DOCS_ONLY" = "true" \]; then\n +MODE="test-only"/);
 assert.match(wf,/test-only\)\n +echo "build_web=false".*\n +echo "build_api=false".*\n +echo "run_test=true".*\n +echo "run_mig=false"/);
 assert.match(wf,/name: Type-check & Regression\n    needs: detect-changes\n    if: needs.detect-changes.outputs.run_test == 'true'/);
 assert.match(wf,/name: Run DDL migrations/);assert.match(wf,/name: Regression — finance/);
 assert.match(wf,/name: Check entity ↔ DB schema sync/);
 assert.match(wf,/name: Production config floor, environment and rollback contracts/);
 assert.match(wf,/github.event_name == 'workflow_dispatch'/);
 assert.match(wf,/needs.detect-changes.outputs.build_web == 'true' \|\| needs.detect-changes.outputs.build_api == 'true'/);
 assert.match(wf,/needs.detect-changes.outputs.mode == 'web' \|\| needs.detect-changes.outputs.mode == 'api' \|\| needs.detect-changes.outputs.mode == 'full'/);
});
