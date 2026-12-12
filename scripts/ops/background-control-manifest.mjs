/** Root-only public projection. Never exposes private floor/config/credentials. */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { CONTRACT, verifyContext, secureJson } from './production-config-guard.mjs';
import { atomicState } from './production-atomic-state.mjs';
import { ancestors, inspectTrustedDirectory, assertSameDirectory, readACLs, parseMountInfo } from './production-trusted-paths.mjs';

export const PUBLIC_DIRECTORY = '/var/lib/phoenix-background-control';
export const KINDS = ['LOCAL', 'EXTERNAL_READ', 'NOTIFICATION', 'CHANJET_AUTH', 'CHANJET_SYNC'];
export const HOLD_KINDS = ['LOCAL', 'EXTERNAL_READ', 'NOTIFICATION'];
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const token = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(value);
const projectionDigest = manifest => createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
export const fail = reason => { throw new Error(`BACKGROUND_HOLD=${reason}`); };
export const CUTOVER_PURPOSE = 'PRODUCTION_CUTOVER';
export const SCHEMA_RELEASE_PURPOSE = 'MODERN_SCHEMA_RELEASE';
const cutoverKeys = ['admissionId','contentHash','manifestId','manifestVersion','mode','snapshotSha256'];
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
function cutoverIdentity(value) { return JSON.stringify(cutoverKeys.map(key => value?.[key])); }
export function assertNoCutoverControlState(record, pending = null) {
  // Even a malformed/partly persisted marker must retain the deny. This is not a receipt verifier.
  if (pending !== null || record && (Object.hasOwn(record, 'purpose') || Object.hasOwn(record, 'cutover') || Object.hasOwn(record,'schemaRelease'))) fail('CUTOVER_DEDICATED_RECOVERY_REQUIRED');
  return true;
}
export function readCutoverPending(directory = CONTRACT.stateDirectory, dependencies = {}) {
  const file = path.join(directory,'cutover-pending.json');
  try { (dependencies.lstat || fs.lstatSync)(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  let value;try { value = (dependencies.read || secureJson)(file); } catch { fail('CUTOVER_PENDING_INVALID'); }
  if (value === null || value === undefined) fail('CUTOVER_PENDING_INVALID');
  return value;
}
export function readSchemaReleasePending(directory = CONTRACT.stateDirectory, dependencies = {}) {
  const file=path.join(directory,'schema-release-pending.json');
  try {(dependencies.lstat||fs.lstatSync)(file);}catch(error){if(error.code==='ENOENT')return null;fail('SCHEMA_RELEASE_PENDING_UNREADABLE');}
  let value;try{value=(dependencies.read||secureJson)(file);}catch{fail('SCHEMA_RELEASE_PENDING_INVALID');}
  if(!value||typeof value!=='object'||Array.isArray(value))fail('SCHEMA_RELEASE_PENDING_INVALID');return value;
}
export function readBackgroundPrivate(directory = CONTRACT.stateDirectory, dependencies = {}) {
  const file = path.join(directory,'background-control.json');
  try { (dependencies.lstat || fs.lstatSync)(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  let record;try { record = (dependencies.read || secureJson)(file); } catch { fail('CONTROL_RECORD_INVALID'); }
  if (!record || typeof record !== 'object' || Array.isArray(record)) fail('CONTROL_RECORD_INVALID');
  return record;
}
export function assertNoCutoverControlFiles(directory = CONTRACT.stateDirectory, dependencies = {}) {
  const exists = dependencies.exists || (file => { try { fs.lstatSync(file); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } });
  const read = dependencies.read || secureJson;
  if (exists(path.join(directory, 'schema-release-pending.json'))) fail('SCHEMA_RELEASE_DEDICATED_RECOVERY_REQUIRED');
  if (exists(path.join(directory, 'cutover-pending.json'))) fail('CUTOVER_DEDICATED_RECOVERY_REQUIRED');
  const file = path.join(directory, 'background-control.json');
  if (!exists(file)) return true;
  let record;try { record = read(file); } catch { fail('CONTROL_RECORD_INVALID'); }
  if (!record || typeof record !== 'object' || Array.isArray(record)) fail('CONTROL_RECORD_INVALID');
  return assertNoCutoverControlState(record);
}
export function validateBinding(binding) {
  if (!binding || !/^\d+-\d+$/.test(binding.owner) || !sha(binding.previousFloorSha) || !sha(binding.targetSha)) fail('EXACT_RUN_AND_DOUBLE_SHA_REQUIRED');
  if (Object.hasOwn(binding, 'previousWebRevision') && (binding.deployMode !== 'full'
    || !sha(binding.previousWebRevision) || !sha(binding.configFloorSha)
    || binding.previousWebRevision === binding.previousFloorSha || binding.previousWebRevision === binding.targetSha)) {
    fail('FULL_SPLIT_WEB_BINDING');
  }
  // previousFloorSha is the previous executor revision (also used by full
  // releases). Descendant API re-anchors separately bind the old config floor.
  if (Object.hasOwn(binding, 'previousConfigFloorSha') && (binding.deployMode !== 'api'
    || !sha(binding.previousConfigFloorSha) || binding.previousConfigFloorSha === binding.previousFloorSha
    || binding.previousFloorSha === binding.targetSha || binding.previousConfigFloorSha === binding.targetSha
    || Object.hasOwn(binding, 'configFloorSha'))) fail('API_REANCHOR_CONFIG_FLOOR_BINDING');
  if(binding.purpose===SCHEMA_RELEASE_PURPOSE){
    const s=binding.schemaRelease;
    if(!s||typeof s!=='object'||Array.isArray(s)||Object.keys(s).sort().join(',')!=='contextDigest,preparationSha256'
      ||!hash(s.contextDigest)||!hash(s.preparationSha256)||binding.deployMode!=='api'||binding.previousFloorSha===binding.targetSha
      ||Object.hasOwn(binding,'configFloorSha')||Object.hasOwn(binding,'cutover'))fail('SCHEMA_RELEASE_BINDING_REQUIRED');
  } else if (Object.hasOwn(binding, 'purpose') || Object.hasOwn(binding, 'cutover') || Object.hasOwn(binding,'schemaRelease')) {
    const c = binding.cutover;
    if (binding.purpose !== CUTOVER_PURPOSE || Object.hasOwn(binding,'schemaRelease') || !c || typeof c !== 'object' || Array.isArray(c)
      || JSON.stringify(Object.keys(c).sort()) !== JSON.stringify(cutoverKeys) || !uuid(c.manifestId) || !uuid(c.admissionId)
      || !Number.isSafeInteger(c.manifestVersion) || c.manifestVersion < 0 || !hash(c.contentHash) || !hash(c.snapshotSha256)
      || !['INIT','ATTACH'].includes(c.mode) || binding.previousFloorSha !== binding.targetSha
      || ['deployMode','configFloorSha','previousConfigFloorSha','previousWebRevision'].some(key => Object.hasOwn(binding,key))) fail('CUTOVER_BINDING_REQUIRED');
  }
  return binding;
}
/** Preserve presence as well as value across private receipts. An omitted
 * extension must never silently turn a new authorization into a legacy one. */
export function assertSameBinding(actual, expected) {
  validateBinding(expected);
  try { validateBinding(actual); } catch { fail('OWNER_OR_TRANSACTION_MISMATCH'); }
  for (const key of ['owner', 'previousFloorSha', 'targetSha', 'deployMode', 'configFloorSha', 'previousConfigFloorSha', 'previousWebRevision', 'purpose']) {
    if (Object.hasOwn(actual, key) !== Object.hasOwn(expected, key) || actual[key] !== expected[key]) fail('OWNER_OR_TRANSACTION_MISMATCH');
  }
  if (Object.hasOwn(actual, 'cutover') !== Object.hasOwn(expected, 'cutover')
    || cutoverIdentity(actual.cutover) !== cutoverIdentity(expected.cutover)) fail('OWNER_OR_TRANSACTION_MISMATCH');
  if(Object.hasOwn(actual,'schemaRelease')!==Object.hasOwn(expected,'schemaRelease')
    ||actual.schemaRelease?.contextDigest!==expected.schemaRelease?.contextDigest||actual.schemaRelease?.preparationSha256!==expected.schemaRelease?.preparationSha256)fail('OWNER_OR_TRANSACTION_MISMATCH');
  return true;
}
export function bindingFromPrivateRecord(record) {
  validateBinding(record);
  const binding = { owner: record.owner, previousFloorSha: record.previousFloorSha, targetSha: record.targetSha };
  for (const key of ['deployMode', 'configFloorSha', 'previousConfigFloorSha', 'previousWebRevision']) {
    if (Object.hasOwn(record, key)) binding[key] = record[key];
  }
  if (Object.hasOwn(record,'purpose')) binding.purpose = record.purpose;
  if (Object.hasOwn(record,'cutover')) binding.cutover = structuredClone(record.cutover);
  if (Object.hasOwn(record,'schemaRelease')) binding.schemaRelease = structuredClone(record.schemaRelease);
  return validateBinding(binding);
}
export function validateParticipants(participants, { targetSha, allowChanjet = false } = {}) {
  if (!Array.isArray(participants) || participants.length < 1 || participants.length > 128) fail('PARTICIPANT_INVENTORY_REQUIRED');
  const boots = new Set(); const containers = new Set();
  for (const p of participants) {
    if (!p || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(p.bootId) || !/^[a-f0-9]{64}$/.test(p.containerId) || !sha(p.revision)
      || (targetSha && p.revision !== targetSha) || !Array.isArray(p.allowedKinds) || new Set(p.allowedKinds).size !== p.allowedKinds.length
      || p.allowedKinds.some(k => !(allowChanjet ? KINDS : HOLD_KINDS).includes(k)) || boots.has(p.bootId) || containers.has(p.containerId)) fail('PARTICIPANT_BINDING');
    boots.add(p.bootId); containers.add(p.containerId);
  }
  return participants;
}
export function validateManifest(m) {
  if (!m || m.protocolVersion !== 1 || !['OPEN', 'FENCED', 'CODE_HOLD'].includes(m.phase) || !token(m.owner)
    || !Number.isSafeInteger(m.generation) || m.generation < 1 || !sha(m.targetSha)) fail('MANIFEST_INVALID');
  validateParticipants(m.participants, { targetSha: m.phase === 'OPEN' ? m.targetSha : undefined });
  return m;
}
export function inspectPublicDirectory(directory = PUBLIC_DIRECTORY) {
  if (directory !== PUBLIC_DIRECTORY) fail('PUBLIC_PATH_NOT_APPROVED');
  const names = ancestors(directory); const acls = readACLs(names);
  const snapshots = names.map((name, i) => {
    const s = fs.lstatSync(name);
    if (!s.isDirectory() || s.isSymbolicLink() || fs.realpathSync(name) !== name || s.uid !== 0 || (s.mode & 0o022)
      || !Array.isArray(acls[i]) || acls[i].some(value => value !== false)) fail('PUBLIC_DIRECTORY_UNTRUSTED');
    if (name === directory && (s.mode & 0o7777) !== 0o555) fail('PUBLIC_DIRECTORY_MODE');
    return { path: name, dev: s.dev, ino: s.ino, mode: s.mode, uid: s.uid };
  });
  // Public mount is separate from private 0700 controlRoot. The host source must
  // be on the same approved root filesystem, never an attacker-controlled bind.
  inspectTrustedDirectory('/var/lib', CONTRACT);
  const relevant = parseMountInfo(fs.readFileSync('/proc/self/mountinfo', 'utf8')).filter(m => names.includes(m.target));
  if (new Set(relevant.map(m => m.target)).size !== relevant.length || relevant.some(m => !CONTRACT.controlMounts.some(a => a.target === m.target && a.root === m.root && a.filesystem === m.filesystem))) fail('PUBLIC_DIRECTORY_UNAPPROVED_MOUNT');
  const rootStat = fs.statSync('/var/lib');
  if (fs.statSync(directory).dev !== rootStat.dev) fail('PUBLIC_DIRECTORY_FILESYSTEM');
  return { snapshots, mounts: relevant };
}
/** Explicit root/FD9 installation of the non-secret projection directory only.
 * Does not initialize OPEN, alter private state, or imply a legacy drain. */
export function initializePublicProjection() {
  verifyContext(CONTRACT.repository, CONTRACT.stateDirectory);
  inspectTrustedDirectory('/var/lib', CONTRACT);
  if (!fs.existsSync(PUBLIC_DIRECTORY)) {
    fs.mkdirSync(PUBLIC_DIRECTORY, { mode: 0o555 });
    const parent = fs.openSync('/var/lib', fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
  }
  return inspectPublicDirectory(PUBLIC_DIRECTORY);
}
function manifestFileIdentity(s) { return [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs]; }
function publicRegular(s) {
  if (!s.isFile() || s.isSymbolicLink() || s.uid !== 0 || (s.mode & 0o7777) !== 0o444 || s.nlink !== 1 || s.size > 65536) fail('PUBLIC_FILE_UNTRUSTED');
}
export function readPublicManifest(directory = PUBLIC_DIRECTORY, inspect = inspectPublicDirectory) {
  const before = inspect(directory); const file = path.join(directory, 'manifest.json');
  if (!fs.existsSync(file)) return null;
  let fd;
  try {
    const initial = fs.lstatSync(file); publicRegular(initial);
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const opened = fs.fstatSync(fd); publicRegular(opened);
    if (JSON.stringify(manifestFileIdentity(initial)) !== JSON.stringify(manifestFileIdentity(opened))) fail('PUBLIC_FILE_CHANGED');
    const value = JSON.parse(fs.readFileSync(fd, 'utf8'));
    const after = fs.fstatSync(fd); const named = fs.lstatSync(file); publicRegular(after); publicRegular(named);
    if (JSON.stringify(manifestFileIdentity(opened)) !== JSON.stringify(manifestFileIdentity(after))
      || JSON.stringify(manifestFileIdentity(after)) !== JSON.stringify(manifestFileIdentity(named))) fail('PUBLIC_FILE_CHANGED');
    assertSameDirectory(before, inspect(directory));
    return validateManifest(value);
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}
export function atomicPublicManifest(directory, manifest, inspect = inspectPublicDirectory) {
  validateManifest(manifest); const before = inspect(directory); const file = path.join(directory, 'manifest.json');
  const original = fs.existsSync(file) ? fs.lstatSync(file) : undefined; if (original) publicRegular(original);
  const temporary = path.join(directory, `.manifest-${randomUUID()}.tmp`); let fd;
  try {
    fd = fs.openSync(temporary, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o444);
    fs.fchmodSync(fd, 0o444); fs.writeFileSync(fd, JSON.stringify(manifest) + '\n'); fs.fsyncSync(fd);
    const written = fs.fstatSync(fd); publicRegular(written); fs.closeSync(fd); fd = undefined;
    assertSameDirectory(before, inspect(directory));
    const current = fs.existsSync(file) ? fs.lstatSync(file) : undefined; if (current) publicRegular(current);
    if (JSON.stringify(current && manifestFileIdentity(current)) !== JSON.stringify(original && manifestFileIdentity(original))) fail('PUBLIC_DESTINATION_CHANGED');
    const named = fs.lstatSync(temporary); publicRegular(named);
    if (named.ino !== written.ino || named.dev !== written.dev || named.size !== written.size) fail('PUBLIC_TEMPORARY_CHANGED');
    fs.renameSync(temporary, file);
    const dirFd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    assertSameDirectory(before, inspect(directory));
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    // Deliberately retain a failed temp for root reconciliation; never remove a
    // file that may have been replaced by another actor after a failure.
  }
}
export class BackgroundManifestPublisher {
  constructor(options = {}, dependencies = {}) {
    this.directory = options.publicDirectory || PUBLIC_DIRECTORY;
    this.stateDirectory = options.stateDirectory || CONTRACT.stateDirectory;
    this.privateFile = path.join(this.stateDirectory, 'background-control.json');
    this.generationFile = path.join(this.stateDirectory, 'background-generation.json');
    this.guard = dependencies.guard || (() => verifyContext(CONTRACT.repository, this.stateDirectory));
    this.inspect = dependencies.inspect || inspectPublicDirectory;
    this.readPrivate = dependencies.readPrivate || (() => readBackgroundPrivate(this.stateDirectory));
    this.writePrivate = dependencies.writePrivate || (value => atomicState(this.privateFile, value));
    this.writePublic = dependencies.writePublic || (value => atomicPublicManifest(this.directory, value, this.inspect));
    this.readPublic = dependencies.readPublic || (() => readPublicManifest(this.directory, this.inspect));
    this.readCutoverPending = dependencies.readCutoverPending || (() => readCutoverPending(this.stateDirectory));
    this.readSchemaReleasePending=dependencies.readSchemaReleasePending||(()=>readSchemaReleasePending(this.stateDirectory));
    this.verifyCutoverReleaseAuthority=dependencies.verifyCutoverReleaseAuthority||(()=>false);
    this.verifySchemaReleaseAuthority=dependencies.verifySchemaReleaseAuthority||(()=>false);
    // The durable generation high-water mark survives hold reconciliation.
    // Without it, clearing a stranded record resets the next fence to
    // generation 1 while live participants still watermark the stranded
    // generation, and every fresh manifest is rejected as a replay.
    this.readHighWater = dependencies.readHighWater || (() => {
      if (!fs.existsSync(this.generationFile)) return 0;
      const value = JSON.parse(fs.readFileSync(this.generationFile, 'utf8'));
      if (!value || value.schema !== 'phoenix.background-generation/1'
        || !Number.isSafeInteger(value.generation) || value.generation < 0) fail('GENERATION_STATE');
      return value.generation;
    });
    this.writeHighWater = dependencies.writeHighWater || (generation => {
      if (!Number.isSafeInteger(generation) || generation < 1) fail('GENERATION_STATE');
      atomicState(this.generationFile, { schema: 'phoenix.background-generation/1', generation, updatedAt: this.now() });
    });
    this.now = dependencies.now || (() => new Date().toISOString());
  }
  assertOwned(binding) {
    validateBinding(binding); this.guard();
    const record = this.readPrivate();
    assertSameBinding(record, binding);
    if (!record || record.owner !== binding.owner || record.previousFloorSha !== binding.previousFloorSha || record.targetSha !== binding.targetSha
      || !['FENCED', 'CODE_HOLD'].includes(record.phase)) fail('OWNER_OR_TRANSACTION_MISMATCH');
    const manifest = this.readPublic();
    if (!manifest || manifest.owner !== binding.owner || manifest.targetSha !== binding.targetSha || manifest.generation !== record.generation
      || !['FENCED', 'CODE_HOLD'].includes(manifest.phase) || record.manifestDigest !== projectionDigest(manifest)) fail('PUBLIC_PRIVATE_BINDING_MISMATCH');
    return { record, manifest };
  }
  nextGeneration(){
    const value=Math.max(this.readPrivate()?.generation||0,this.readPublic()?.generation||0,this.readHighWater())+1;
    if(!Number.isSafeInteger(value))fail('GENERATION_EXHAUSTED');
    return value;
  }
  assertFenceStart(binding,participants) {
    validateBinding(binding); validateParticipants(participants, { targetSha: binding.previousFloorSha }); this.guard(); this.inspect(this.directory);
    const previous = this.readPrivate(); const publicPrevious = this.readPublic();
    const pending = this.readCutoverPending();
    const schemaPending=this.readSchemaReleasePending();
    if(binding.purpose===SCHEMA_RELEASE_PURPOSE){
      if(pending!==null||schemaPending?.schema!=='phoenix.modern-schema-release-pending/v1'||schemaPending.phase!=='REGISTERED'
        ||this.verifySchemaReleaseAuthority(binding,'FENCE')!==true)fail('SCHEMA_RELEASE_AUTHORITY_REQUIRED');
      assertSameBinding(schemaPending,binding);assertNoCutoverControlState(previous,pending);
    }else if(schemaPending!==null)fail('SCHEMA_RELEASE_DEDICATED_RECOVERY_REQUIRED');
    else if (binding.purpose === CUTOVER_PURPOSE) {
      if (!pending || pending.schema !== 'phoenix.production-cutover-pending/1' || pending.phase !== 'PREPARED') fail('CUTOVER_PENDING_AUTHORITY_REQUIRED');
      assertSameBinding(pending,binding);
    } else assertNoCutoverControlState(previous,pending);
    if (previous && previous.phase !== 'OPEN') fail('UNFINISHED_BACKGROUND_TRANSACTION');
    if (publicPrevious && (publicPrevious.phase !== 'OPEN' || !previous || previous.generation !== publicPrevious.generation
      || previous.owner !== publicPrevious.owner || previous.targetSha !== publicPrevious.targetSha
      || publicPrevious.targetSha !== binding.previousFloorSha || previous.manifestDigest !== projectionDigest(publicPrevious))) fail('UNRECONCILED_PUBLIC_STATE');
    return this.nextGeneration();
  }
  fence(binding,participants){
    const generation=this.assertFenceStart(binding,participants);
    const manifest = { protocolVersion: 1, phase: 'FENCED', owner: binding.owner, generation, targetSha: binding.targetSha, participants };
    const record = { protocolVersion: 1, ...binding, generation, phase: 'PUBLISHING_FENCE', manifestDigest: projectionDigest(manifest), updatedAt: this.now() };
    this.writePrivate(record); // Crash before public fence cannot authorize any deploy.
    this.writePublic(manifest); // Durable deny occurs before any lock wait/deploy.
    this.writePrivate({ ...record, phase: 'FENCED' });
    this.writeHighWater(generation);
    return manifest;
  }
  hold(binding, reason) {
    const { record } = this.assertOwned(binding);
    // No secret/raw failure text is persisted; callers use fixed reason codes.
    if (!/^[A-Z0-9_]{1,100}$/.test(reason)) fail('INVALID_REASON');
    this.writePrivate({ ...record, holdReason: reason, updatedAt: this.now() });
  }
  async openCompletedCutover(binding,participants,verify){
    const {record,manifest}=this.assertOwned(binding);
    const admit=()=>{
      const pending=this.readCutoverPending();
      if(binding.purpose!==CUTOVER_PURPOSE||pending?.schema!=='phoenix.production-cutover-pending/1'
        ||pending.phase!=='PREPARED'||this.readSchemaReleasePending()!==null
        ||this.verifyCutoverReleaseAuthority(binding,record.generation)!==true)fail('CUTOVER_DEDICATED_RECOVERY_REQUIRED');
      assertSameBinding(pending,binding);
    };
    admit();validateParticipants(participants,{targetSha:binding.targetSha});
    if(record.phase!=='FENCED'||manifest.phase!=='FENCED'||typeof verify!=='function'||await verify()!==true)fail('SUCCESS_RECEIPT_REQUIRED');
    const current=this.assertOwned(binding);admit();
    if(current.record.generation!==record.generation||current.record.manifestDigest!==record.manifestDigest)fail('OPEN_AUTHORITY_CHANGED');
    const generation=record.generation+1;
    if(!Number.isSafeInteger(generation))fail('GENERATION_EXHAUSTED');
    const next={protocolVersion:1,phase:'OPEN',owner:record.owner,generation,targetSha:record.targetSha,participants};
    this.writeHighWater(generation);
    // The original owner and result remain in the private terminal receipt. The ordinary OPEN projection carries no pilot binding.
    this.writePrivate({...next,previousFloorSha:binding.previousFloorSha,manifestDigest:projectionDigest(next),updatedAt:this.now()});
    this.writePublic(next);return next;
  }
  assertCompletedCutoverOpen(binding,generation){
    this.guard();
    const record=this.readPrivate(),manifest=this.readPublic();
    if(!record||!manifest||record.phase!=='OPEN'||manifest.phase!=='OPEN'||record.owner!==binding.owner
      ||manifest.owner!==binding.owner||record.previousFloorSha!==binding.previousFloorSha||record.targetSha!==binding.targetSha
      ||manifest.targetSha!==binding.targetSha||record.generation!==generation+1||manifest.generation!==record.generation
      ||record.manifestDigest!==projectionDigest(manifest))fail('CUTOVER_PUBLIC_OPEN_UNPROVEN');
    assertNoCutoverControlState(record);
    return manifest;
  }
  /** Rebind an existing OPEN grant to a new boot of the same executor. */
  async rebindDisconnectedOpen(binding, expected, participant, verifyRecovery) {
    const readBound = () => {
      this.guard();
      const record = this.readPrivate(), manifest = this.readPublic();
      if (this.readSchemaReleasePending() !== null) fail('SCHEMA_RELEASE_DEDICATED_RECOVERY_REQUIRED');
      assertNoCutoverControlState(record, this.readCutoverPending());
      assertSameBinding(record, binding);
      if (record.phase !== 'OPEN' || record.holdReason || manifest?.phase !== 'OPEN' ||
        record.generation !== expected.generation || manifest.generation !== expected.generation ||
        manifest.owner !== binding.owner || manifest.targetSha !== binding.targetSha ||
        manifest.participants.length !== 1 || manifest.participants[0].bootId !== expected.bootId ||
        record.manifestDigest !== expected.manifestDigest || projectionDigest(manifest) !== expected.manifestDigest) {
        fail('OPEN_REBIND_AUTHORITY_CHANGED');
      }
      return { record, old: manifest.participants[0] };
    };
    const { old } = readBound();
    validateParticipants([participant], { targetSha: binding.targetSha });
    if (participant.bootId === old.bootId || participant.containerId !== old.containerId ||
      participant.revision !== old.revision || JSON.stringify([...participant.allowedKinds].sort()) !==
      JSON.stringify([...old.allowedKinds].sort())) fail('OPEN_REBIND_PARTICIPANT_CHANGED');
    if (typeof verifyRecovery !== 'function' || await verifyRecovery() !== true) fail('OPEN_REBIND_PROOF_REQUIRED');
    const { record } = readBound();
    const generation = this.nextGeneration();
    const next = { protocolVersion: 1, phase: 'OPEN', owner: binding.owner, generation,
      targetSha: binding.targetSha, participants: [participant] };
    this.writeHighWater(generation);
    this.writePrivate({ ...record, generation, manifestDigest: projectionDigest(next), updatedAt: this.now() });
    this.writePublic(next);
    return next;
  }
  async open(binding, participants, verifySuccess) {
    const { record } = this.assertOwned(binding);
    const releaseAdmission=()=>{
      const pending=this.readSchemaReleasePending();
      if(binding.purpose===SCHEMA_RELEASE_PURPOSE){
        if(this.readCutoverPending()!==null||pending?.schema!=='phoenix.modern-schema-release-pending/v1'||pending.phase!=='INGRESS_RELEASED'
          ||this.verifySchemaReleaseAuthority(binding,'OPEN')!==true)fail('SCHEMA_RELEASE_FORMAL_COMPLETION_REQUIRED');
        assertSameBinding(pending,binding);
      }else{if(pending!==null)fail('SCHEMA_RELEASE_DEDICATED_RECOVERY_REQUIRED');assertNoCutoverControlState(record,this.readCutoverPending());}
    };
    releaseAdmission();
    validateParticipants(participants, { targetSha: binding.targetSha });
    if (typeof verifySuccess !== 'function' || await verifySuccess({ ...binding, participants }) !== true) fail('SUCCESS_RECEIPT_REQUIRED');
    const verified = this.assertOwned(binding); // Verification may take time; recheck exact owner/generation.
    releaseAdmission();
    if (verified.record.generation !== record.generation || verified.record.manifestDigest !== record.manifestDigest) fail('OPEN_AUTHORITY_CHANGED');
    const generation = record.generation + 1;
    if (!Number.isSafeInteger(generation)) fail('GENERATION_EXHAUSTED');
    const manifest = { protocolVersion: 1, phase: 'OPEN', owner: binding.owner, generation, targetSha: binding.targetSha, participants };
    const next = { ...record, generation, phase: 'OPEN', manifestDigest: projectionDigest(manifest), updatedAt: this.now() };
    // Formal immutable deployment SUCCESS was verified above. Commit the exact
    // next public projection digest to the private authority BEFORE publishing
    // OPEN. A crash may leave private OPEN/public FENCED (manual reconciliation),
    // never public OPEN ahead of its committed authority record.
    // Modern OPEN is the release commit point. Its immutable full-evidence
    // intent and high-water mark must already be durable before publication;
    // there is no fallible write after the public projection is committed.
    if(binding.purpose===SCHEMA_RELEASE_PURPOSE){this.writeHighWater(generation);this.writePrivate(next);this.writePublic(manifest);}
    else{this.writePrivate(next);this.writePublic(manifest);this.writeHighWater(generation);}
    return manifest;
  }
}
