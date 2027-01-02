#!/usr/bin/env node
/**
 * Narrow CI optimization. Source of reuse is an immutable native Actions
 * artifact on an independently successful reviewed main push, never PR input.
 * Inability to establish the whole proof runs the original checks.
 * No database, deployment, secrets or permission changes.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPOSITORY = 'ivanzhao299/phoenix-erp-v3';
const REPO_ID = 1239767008;
const WORKFLOW = '.github/workflows/ci-build.yml';
const WORKFLOW_ID = 299727510;
const JOB = 'Typecheck, Build, Basic Tests';
const REQUIRED = [
  'API typecheck', 'API build', 'API unit tests (jest)',
  'Web typecheck', 'Web build', 'Egg inventory daily PostgreSQL acceptance',
  'Check nullable-in-unique constraints (g198)', 'Check constraint drift (g201)',
  'Verify incremental build proof controls', 'Select verified incremental scope', 'Install dependencies',
  'Record successful CI build proof', 'Upload successful CI build proof',
];
const DAY = 86400000;
const TTL = 7 * DAY;
const SHA = /^[a-f0-9]{40}$/;
const SUM = /^[a-f0-9]{64}$/;
const integer = n => Number.isSafeInteger(n) && n > 0;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export const full = reason => ({ apiCompile: false, apiUnit: false, webCompile: false, reason });
const lower = (a,b) => ({
  apiCompile: a.apiCompile && b.apiCompile,
  apiUnit: a.apiUnit && b.apiUnit,
  webCompile: a.webCompile && b.webCompile,
});
const any = x => x.apiCompile || x.apiUnit || x.webCompile;

function webStyle(p) {
  return p === 'apps/web/public/runtime-design-system.css' || /^apps\/web\/src\/[\w./()@\[\] -]+\.css$/.test(p);
}
function webCode(p) {
  // Do NOT classify package dependencies, config, public scripts, tests of
  // actual API contracts outside this tree, or runtime workflow/schema changes.
  return webStyle(p) || /^apps\/web\/src\/[\w./()@\[\] -]+\.(?:ts|tsx)$/.test(p);
}
function governanceDoc(p) {
  // Explicit Markdown-only governance files. These may affect governance/static
  // tests: ONLY compilation can be reused; API/Web tests and DB gates still run.
  return /^(?:AGENTS|CLAUDE|PROJECT_COMMAND_CENTER)\.md$/.test(p) ||
    /^(?:docs\/development-environment|docs\/ops|agents)\/[\w./()@\[\] -]+\.md$/.test(p);
}
export function parseRaw(raw) {
  if (!Buffer.isBuffer(raw)) throw Error('raw');
  // Git --raw --no-renames -z emits one metadata and one pathname per entry.
  const fields = raw.toString('utf8').split('\0');
  if (fields.pop() !== '' || fields.length % 2) throw Error('raw');
  const rows = [];
  const seen = new Set();
  for (let i=0;i<fields.length;i+=2) {
    const m = /^:([0-7]{6}) ([0-7]{6}) ([a-f0-9]{40}) ([a-f0-9]{40}) ([A-Z])$/.exec(fields[i]);
    const p = fields[i+1];
    if (!m || !p || p.includes('\uFFFD') || /[\r\n\\\0]/.test(p) ||
      p.startsWith('/') || p.split('/').some(x=>!x || x==='.' || x==='..') || seen.has(p)) throw Error('raw');
    seen.add(p);
    rows.push({oldMode:m[1],newMode:m[2],status:m[5],path:p});
  }
  return rows;
}
function deploymentDoc(p) {
  // Not operational receipts, schema plans, release evidence or arbitrary
  // docs/ops folders. These are developer guidance and process templates.
  return /^(?:AGENTS|CLAUDE|PROJECT_COMMAND_CENTER)\.md$/.test(p) ||
    /^(?:docs\/development-environment|agents)\/[\w.-]+\.md$/.test(p) ||
    /^docs\/ops\/(?:AGENT_[A-Z0-9_]+|MULTI_AGENT_PARALLEL_CLOSED_LOOP_RUNBOOK|DEVSECOPS_WORKFLOW)\.md$/.test(p) ||
    /^docs\/ops\/templates\/devsecops\/[\w.-]+\.md$/.test(p);
}
export function deploymentDocsOnly(rows) {
  return classify(rows).reason==='governance-md-only'&&rows.every(x=>deploymentDoc(x.path));
}
export function classify(rows) {
  if (!rows.length) return full('empty-diff');
  // Rename/delete, mode/symlink/submodule transitions must not reuse. New
  // Markdown can safely be compile-neutral; new Web source files cannot.
  const mods = rows.every(x=>x.status==='M' && x.oldMode==='100644' && x.newMode==='100644');
  if (mods && rows.every(x=>webStyle(x.path))) return {apiCompile:true,apiUnit:true,webCompile:false,reason:'web-css-only'};
  if (mods && rows.every(x=>webCode(x.path))) return {apiCompile:true,apiUnit:false,webCompile:false,reason:'web-source-only'};
  const docs = rows.every(x=>governanceDoc(x.path) && ((x.status==='M'&&x.oldMode==='100644'&&x.newMode==='100644') ||
    (x.status==='A'&&x.oldMode==='000000'&&x.newMode==='100644')));
  if (docs) return {apiCompile:true,apiUnit:false,webCompile:true,reason:'governance-md-only'};
  return full('mixed-or-unreviewed-input');
}

const cleanText=(v,n=100)=>typeof v==='string' && v.length>0 && v.length<=n && /^[a-zA-Z0-9_.-]+$/.test(v);
const runtimeKeys=['imageOs','imageVersion','runnerOs','runnerArch','platform','arch','node','pnpm'];
export function validRuntime(x) {
  return !!x && Object.keys(x).sort().join()===runtimeKeys.slice().sort().join() && runtimeKeys.every(k=>cleanText(x[k]));
}
const sameRuntime=(a,b)=>validRuntime(a)&&validRuntime(b)&&runtimeKeys.every(k=>a[k]===b[k]);
function runtime() {
  const x={imageOs:process.env.ImageOS,imageVersion:process.env.ImageVersion,runnerOs:process.env.RUNNER_OS,
    runnerArch:process.env.RUNNER_ARCH,platform:process.platform,arch:process.arch,node:process.version,
    pnpm:execFileSync('pnpm',['--version'],{encoding:'utf8',timeout:5000,maxBuffer:1024}).trim()};
  if(!validRuntime(x)||x.runnerOs!=='Linux') throw Error('runner fingerprint unavailable');
  return x;
}
export function eventBase(e,env,head) {
  if (env.GITHUB_ACTIONS!=='true'||env.GITHUB_REPOSITORY!==REPOSITORY||env.GITHUB_SHA!==head||!SHA.test(head)) throw Error('not trusted CI context');
  if (env.GITHUB_EVENT_NAME==='pull_request' && e.pull_request?.base?.ref==='main' &&
    e.pull_request.base.repo?.id===REPO_ID && SHA.test(e.pull_request.base.sha))return e.pull_request.base.sha;
  if(env.GITHUB_EVENT_NAME==='push' && env.GITHUB_REF==='refs/heads/main' && e.ref==='refs/heads/main' &&
    e.repository?.id===REPO_ID&&e.after===head&&SHA.test(e.before)&&!/^0+$/.test(e.before))return e.before;
  throw Error('no trusted base');
}

function git(args) { return execFileSync('git',args,{timeout:10000,maxBuffer:10485760,stdio:['ignore','pipe','ignore']}); }
const gitText=args=>git(args).toString('utf8').trim();
const ancestor=(a,b)=>{if(!SHA.test(a)||!SHA.test(b))return false;try{git(['merge-base','--is-ancestor',a,b]);return true;}catch{return false;}};
// Exact cross-input audit pins from reviewed main 7742de31. A future
// source/config/helper change could introduce a new cross-app dependency;
// a successful full run alone must not silently authorize a new exclusion.
// Reviewed input boundaries must be explicitly refreshed in a later PR.
const REVIEWED = Object.freeze({
  api:'4f1bd1679fd1ee6ee684f3dc19a9741428edf3a0a189e92831c98a47c3851165',
  web:'945f2cc6c2cc195a4f16ec281d1c3ec35c064a67842d9ea95a3e8cd6962e4232',
  shared:'3b2dcdb5f98af26503b662f4818de606cb359225b814c414683dc23c95a270cc',
});
function treeHash(sha,paths,exclude=new Set()){
  const rows=git(['ls-tree','-r','-z',sha,'--',...paths]).toString('utf8').split('\0');
  if(rows.pop()!==''||rows.some(r=>!r.includes('\t')||r.includes('\uFFFD')))throw Error('tree identity');
  return hash(Buffer.from(rows.filter(r=>!exclude.has(r.slice(r.indexOf('\t')+1))).map(r=>r+'\0').join('')));
}
function reviewed(sha){
  const baseTree=treeHash(sha,['scripts','package.json','pnpm-lock.yaml','pnpm-workspace.yaml','.npmrc','.pnpmfile.cjs'],
   new Set(['scripts/ci/incremental-build-proof.mjs','scripts/ci/incremental-build-proof.test.mjs']));
  if(baseTree!==REVIEWED.shared)return {apiCompile:false,apiUnit:false,webCompile:false};
  const api=treeHash(sha,['apps/api'])===REVIEWED.api;
  const web=treeHash(sha,['apps/web'])===REVIEWED.web;
  return {apiCompile:api,apiUnit:api,webCompile:web};
}
const rows=(a,b)=>parseRaw(git(['diff','--raw','--no-abbrev','--no-renames','-z',a,b]));
export const graph={ancestor,reviewed,rows,scope:(a,b)=>classify(rows(a,b)),
  workflowHash:sha=>hash(git(['show',sha+':'+WORKFLOW]))};

function gh(endpoint, binary=false) {
  // Credentials remain in the existing GitHub Actions read token environment.
  // No endpoint, repo, run ID or artifact ID is accepted from a PR-supplied URL.
  const out=execFileSync('gh',['api','-H','X-GitHub-Api-Version: 2022-11-28',endpoint],
    {timeout:5000,maxBuffer:binary?262144:2097152,stdio:['ignore','pipe','ignore']});
  return binary?out:JSON.parse(out.toString('utf8'));
}
const root='repos/'+REPOSITORY+'/actions';
const native={
  runs:()=>gh(root+'/workflows/'+WORKFLOW_ID+'/runs?branch=main&event=push&status=success&per_page=12').workflow_runs,
  run:id=>gh(root+'/runs/'+id),
  jobs:(id,attempt)=>gh(root+'/runs/'+id+'/attempts/'+attempt+'/jobs?per_page=100').jobs,
  artifacts:id=>gh(root+'/runs/'+id+'/artifacts?per_page=100').artifacts,
  archive:id=>gh(root+'/artifacts/'+id+'/zip',true),
};
export function receiptFromZip(bytes, expected) {
  if(!Buffer.isBuffer(bytes)||bytes.length<4||bytes.length>262144||!SUM.test(expected)||hash(bytes)!==expected)throw Error('artifact identity');
  const dir=mkdtempSync(join(tmpdir(),'phoenix-proof-'));
  try{
    const path=join(dir,'proof.zip');
    writeFileSync(path,bytes,{mode:0o600});
    const files=execFileSync('unzip',['-Z1',path],{timeout:5000,maxBuffer:4096,stdio:['ignore','pipe','ignore']}).toString('utf8').trim();
    if(files!=='receipt.json')throw Error('unexpected artifact member');
    return JSON.parse(execFileSync('unzip',['-p',path,'receipt.json'],{timeout:5000,maxBuffer:8192,stdio:['ignore','pipe','ignore']}).toString('utf8'));
  }finally{rmSync(dir,{recursive:true});}
}
function recent(date,now){const t=Date.parse(date);return Number.isFinite(t)&&t<=now&&now-t<=TTL;}
function trustedRun(r,now) {
  return r && integer(r.id)&&integer(r.run_attempt)&&r.workflow_id===WORKFLOW_ID&&r.path===WORKFLOW&&
    r.repository?.id===REPO_ID&&r.head_repository?.id===REPO_ID&&r.event==='push'&&r.head_branch==='main'&&
    r.status==='completed'&&r.conclusion==='success'&&SHA.test(r.head_sha)&&recent(r.run_started_at,now)&&recent(r.updated_at,now);
}
export function trustedJob(jobs,r){
  if(!Array.isArray(jobs))return false;
  const named=jobs.filter(j=>j.name===JOB);
  if(named.length!==1)return false;
  const j=named[0];
  if(j.status!=='completed'||j.conclusion!=='success'||j.run_id!==r.id||j.run_attempt!==r.run_attempt||!Array.isArray(j.steps))return false;
  return REQUIRED.every(n=>{
    const s=j.steps.filter(s=>s.name===n);
    return s.length===1&&s[0].status==='completed'&&s[0].conclusion==='success';
  });
}
export function trustedArtifact(list,r,now) {
  if(!Array.isArray(list))return null;
  const named=list.filter(a=>a.name==='phoenix-ci-proof-'+r.id+'-'+r.run_attempt);
  if(named.length!==1)return null;
  const a=named[0];
  if(a.expired!==false||!integer(a.id)||!integer(a.size_in_bytes)||a.size_in_bytes>262144||!recent(a.created_at,now)||
     typeof a.digest!=='string'||!/^sha256:[a-f0-9]{64}$/.test(a.digest))return null;
  if(a.workflow_run&&(a.workflow_run.id!==r.id||a.workflow_run.head_sha!==r.head_sha||
     a.workflow_run.repository_id!==REPO_ID||a.workflow_run.head_repository_id!==REPO_ID))return null;
  return a;
}
export function matchingReceipt(p,r,workflowHash,toolchain){
  return p && p.version===1 && p.repositoryId===REPO_ID && p.repository===REPOSITORY && p.workflow===WORKFLOW &&
    p.full===true&&p.runId===r.id&&p.attempt===r.run_attempt&&p.head===r.head_sha&&p.workflowHash===workflowHash&&
    sameRuntime(p.runtime,toolchain);
}
export function decide({head,base,toolchain,now=Date.now()},deps= {graph,native,receiptFromZip}){
  const g=deps.graph,n=deps.native;
  if(!SHA.test(head)||!SHA.test(base)||!validRuntime(toolchain)||!g.ancestor(base,head)||base===head)return full('invalid-base');
  const eventScope=g.scope(base,head);
  if(!any(eventScope))return eventScope;
  const bounded=lower(eventScope,g.reviewed(head));
  if(!any(bounded))return full('audited-boundary-changed');
  const workflowHash=g.workflowHash(head);
  if(!SUM.test(workflowHash))return full('invalid-workflow-hash');
  const runs=n.runs();
  if(!Array.isArray(runs))return full('no-source-runs');
  let attempted=0; const deadline=Date.now()+15000;
  for(const hint of runs.slice(0,12)){
    if(Date.now()>deadline||attempted>=4)break;
    try{
      // Enforce provenance using the run endpoint, not listing/PR assertions.
      if(!integer(hint.id)||!SHA.test(hint.head_sha)||!g.ancestor(hint.head_sha,base))continue;
      attempted++;
      const r=n.run(hint.id);
      if(!trustedRun(r,now)||r.id!==hint.id||r.head_sha!==hint.head_sha||g.workflowHash(r.head_sha)!==workflowHash)continue;
      const sourceScope=g.scope(r.head_sha,head), flags=lower(lower(bounded,sourceScope),g.reviewed(r.head_sha));
      if(!any(flags)||!trustedJob(n.jobs(r.id,r.run_attempt),r))continue;
      const a=trustedArtifact(n.artifacts(r.id),r,now);
      if(!a)continue;
      const receipt=deps.receiptFromZip(n.archive(a.id),a.digest.slice(7));
      if(!matchingReceipt(receipt,r,workflowHash,toolchain))continue;
      return {...flags,reason:eventScope.reason,sourceRun:r.id,sourceAttempt:r.run_attempt,sourceSha:r.head_sha};
    }catch{/* Any malformed, denied, old, incompatible or unavailable proof is ignored. */}
  }
  return full('no-verified-full-main-proof');
}
function current() {
  const head=gitText(['rev-parse','HEAD']);
  return {head,base:eventBase(JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH,'utf8')),process.env,head),toolchain:runtime()};
}
function emit(result) {
  const out=process.env.GITHUB_OUTPUT;
  const fields={reuse_api_compile:result.apiCompile,reuse_api_unit:result.apiUnit,reuse_web_compile:result.webCompile};
  appendFileSync(out,Object.entries(fields).map(([k,v])=>k+'='+String(v)+'\n').join(''));
  console.log(JSON.stringify({ ...fields,reason:result.reason,sourceRun:result.sourceRun??null,sourceAttempt:result.sourceAttempt??null,sourceSha:result.sourceSha??null }));
}
function issue(path) {
  const head=gitText(['rev-parse','HEAD']);
  const env=process.env;
  if(!SHA.test(head)||env.GITHUB_SHA!==head||env.GITHUB_REPOSITORY!==REPOSITORY||env.GITHUB_EVENT_NAME!=='push'||
     env.GITHUB_REF!=='refs/heads/main'||env.GITHUB_ACTIONS!=='true'||!integer(Number(env.GITHUB_RUN_ID))||
     !integer(Number(env.GITHUB_RUN_ATTEMPT)))throw Error('not protected main proof issuer');
  const proof={version:1,repositoryId:REPO_ID,repository:REPOSITORY,workflow:WORKFLOW,full:true,
    runId:Number(env.GITHUB_RUN_ID),attempt:Number(env.GITHUB_RUN_ATTEMPT),head,workflowHash:graph.workflowHash(head),runtime:runtime()};
  if(!SUM.test(proof.workflowHash))throw Error('workflow identity');
  writeFileSync(path,JSON.stringify(proof)+'\n',{flag:'wx',mode:0o600});
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  if(process.argv[2]==='select'){
    let result;
    try{result=decide(current());}catch{result=full('proof-unavailable');}
    emit(result);
  }else if(process.argv[2]==='docs-only'){
    let yes=false;
    try{
      const head=gitText(['rev-parse','HEAD']);
      const data=JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH,'utf8'));
      if(process.env.GITHUB_EVENT_NAME==='push'&&process.env.GITHUB_REF==='refs/heads/main'){
        const base=eventBase(data,process.env,head),h=graph.reviewed(head),b=graph.reviewed(base);
        yes=base!==head&&graph.ancestor(base,head)&&h.apiCompile&&h.webCompile&&b.apiCompile&&b.webCompile&&deploymentDocsOnly(graph.rows(base,head));
      }
    }catch{/* no unknown scope bypass */}
    appendFileSync(process.env.GITHUB_OUTPUT,'docs_only='+String(yes)+'\n');
    console.log('Governance docs-only main push: '+String(yes));
  }else if(process.argv[2]==='issue'&&process.argv[3])issue(process.argv[3]);
  else throw Error('expected select or issue');
}
