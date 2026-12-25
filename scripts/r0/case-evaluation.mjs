// Pure evidence checks shared by the pinned entry point and isolated in-memory tests.
// This module has no approval, environment, file selection or deployment entry point.
import { baseline, continuous } from './window-continuity.mjs';
import { createHash } from 'node:crypto';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

export function evaluateCases(read, expectedCasesDigest) {
  const csv = read('cases.csv');
  if (sha(csv) !== expectedCasesDigest)
    throw Error('Reconcile the approved case list first');
  const caseRows = csv
    .toString()
    .trim()
    .split(/\r?\n/)
    .slice(1)
    .map((row) => row.split(','))
    .filter((r) => r[7] === 'T18');
  const required = caseRows.map((r) => r[0]);
  const prerequisites = ['T14', 'T16', 'T17', 'T38'];
  const oldObjects = read('t38-objects.csv').toString().trim().split(/\r?\n/).slice(1).map(line => line.split(',')[0]);
  const iso = (day, n) => new Date(Date.parse(day) + n * 86400000).toISOString().slice(0, 10);
  const pinned = JSON.parse(read('t18-basis.json'));
  // Required positive controls for each local case. A generic HTTP success
  // from the same run is insufficient to prove a particular business result.
  const round4Controls = {
    M03: 'site:SITE_SKU_SCOPE,SITE_SHIFT_DETAIL,SITE_SHIFT_LEDGER',
    M05: 'site:SITE_BANK',
    S02: 'site:SITE_CROSS_ORG,SITE_SHIFT_DETAIL,SITE_SHIFT_LEDGER',
    S04: 'site:SITE_DEFAULT,SITE_REVOKE,SITE_DENY',
    S05: 'site:SITE_REVOKE,SITE_PARENT core:R0_ANCESTOR_EXPORT',
    S07: 'site:SITE_ADMIN core:SITE_OFFICE_RECOVERY,R0_RECOVERED_ACCESS,R2_RECOVERED_WRITE',
    P07: 'core:SITE_SAFETY,R1_PR03_PR04_IV03_IV08,SITE_HOLD',
    P09: 'core:SITE_REVERSE,SITE_SEAL,R1_EXTRA_SIGN',
    X04: 'site:SITE_CALLBACK,R0_AUDIT_ROLLBACK',
    N04: 'core:SITE_WRONG_TARGET,SITE_BACKUP_ROLE,R0_WAL_PROMOTE,T17_NEW_CLUSTER',
    N05: 'site:SITE_NAMES,R0_TENANT_COUNTS',
    N07: 'core:SITE_LAST_STOCK,R2_RESERVE_RACE,R1_LOST_RESPONSE',
    N08: 'core:SITE_FLOCK_HISTORY,SITE_FLOCK_DUE,R1_REOCCUPY,R1_PR01',
    N11: 'core:SITE_RETEST,SITE_SAFETY',
  };
  const round5Controls = {
    G01: 'site:SITE_HOUSE_MAP,SITE_MAPPING_CHANGE,SITE_STATION,SITE_PARENT,SITE_FLOCK_HISTORY,R1_PR01,SITE_SHIFT_LEDGER',
    M01: 'site:SITE_MATERIAL,SITE_MATERIAL_RESTORE,SITE_SKU_SCOPE core:SITE_PO_LINK,SITE_PO_SELECTOR,R2_BROWSER',
    M04: 'site:SITE_MATERIAL,SITE_MATERIAL_RESTORE,SITE_STALE_DRAFT,SITE_RESTORED_SKU,SITE_LATE_SHIFT,SITE_SHIFT_DETAIL,SITE_SHIFT_LEDGER',
    S01: 'site:SITE_DUAL_WAREHOUSE,SITE_DEFAULT,SITE_DENY,SITE_NAMES,SITE_REVOKE',
    P08: 'site:SITE_DUTIES,SITE_LATE_SHIFT,SITE_OVERLAP,SITE_CORRECTION,SITE_ALLOCATION,SITE_SHIFT_DETAIL,SITE_SHIFT_LEDGER core:SITE_OVERLAP',
    P11: 'core:T38_TERMINALS,T38_WRITES,R1_LEGACY_AUTH,T38_STALE_MEMBER,T38_TCP',
  };
  const round6Controls = {
    X08: 'core:SITE_FEEDBACK,T38_STALE_MEMBER,R0_RECOVERED_ACCESS',
    X12: 'core:SITE_MINIMAL_PROBE,SITE_DIAGNOSTICS,T17_MEDIA,SITE_BACKUP_ROLE',
    N02: 'core:SITE_TRACE,SITE_COST,R2_COST,R2_S01_F02_F03,R0_RETENTION',
    N13: 'core:T17_ORIGINAL,T17_HOLD,T17_ROTATION,R0_WAL_PROMOTE,T17_MEDIA,T17_NEW_CLUSTER,T17_DAMAGED_BACKUP,T17_TAKEOVER_ROLLBACK,T17_ORIGINAL_RECOVERED,R2_RECOVERED_WRITE,R2_RECOVERED_JOURNAL,T17_API_STOP_TO_VERIFIED_WRITE_MS',
  };
  const controls = {
    ...round6Controls,
    ...round5Controls,
    ...round4Controls,
    G02: 'core:SITE_EMPTY,R0_dict,R0_schema,R1_UPGRADE,R35_DRIFT',
    M02: 'site:SITE_MASTER',
    M06: 'site:SITE_MASTER',
    S03: 'site:SITE_LIFECYCLE',
    P01: 'site:SITE_SHIFT,SITE_SHIFT_DETAIL,SITE_SHIFT_LEDGER',
    P02: 'site:SITE_ALLOCATION,SITE_SHIFT_RIGHTS,SITE_SHIFT_DETAIL',
    P03: 'site:SITE_SHIFT_DETAIL,SITE_ALLOCATION,SITE_SHIFT_LEDGER',
    P04: 'site:SITE_SHIFT_RIGHTS,SITE_SHIFT_DETAIL core:SITE_POST',
    P05: 'site:SITE_SHIFT_RIGHTS,SITE_SHIFT_DETAIL core:SITE_POST,R1_LOST_RESPONSE,SITE_TABS',
    P06: 'core:SITE_QUANTITY site:SITE_CORRECTION,SITE_SHIFT_LEDGER',
    P10: 'site:SITE_REFERENCE,SITE_SHIFT_LEDGER',
    P12: 'core:SITE_RACE,R1_PR02_IV01,R1_LOST_RESPONSE',
    P13: 'site:SITE_SHIFT_DETAIL,SITE_SHIFT_RIGHTS core:SITE_POST',
    N09: 'opening:OPEN,RECEIPT,SYNTHETIC_CHECK,CUSTODY_SETTLED count:OPENING_REPORT,OPENING_CUSTODY,OPENING_RECEIPTS,OPENING_REVIEW',
  };
  function positive(name, value) {
    if (typeof value !== 'string') {
      return ['OPEN', 'RECEIPT', 'SYNTHETIC_CHECK', 'CUSTODY_SETTLED'].includes(name) && value?.event === name;
    }
    if (!value.startsWith(name + '=')) return false;
    const detail = value.slice(name.length + 1);
    if (name === 'R0_dict' || name === 'R0_schema') return /^[a-f0-9]{64}$/.test(detail);
    if (name === 'T17_API_STOP_TO_VERIFIED_WRITE_MS')
      return /^[1-9]\d*$/.test(detail) && Number(detail) <= 3600000;
    if (name === 'R1_UPGRADE') return detail === 'VERIFIED';
    if (name === 'OPENING_REPORT') return /^[a-f0-9-]{36}\/1000$/.test(detail);
    if (name === 'OPENING_RECEIPTS') return detail === '2/1000/2';
    if (name === 'OPENING_REVIEW') return detail === '2';
    if (name === 'OPENING_CUSTODY') return /^(post|returnExtra|confirmExtra)\/[a-f0-9-]{36}\/\d+\/\d+\/\d+\/\d+$/.test(detail);
    if (name === 'SITE_SHIFT_DETAIL') {
      const { reports, deliveries, lines } = JSON.parse(detail);
      return reports.map((r) => r.qty).join() === '100,200' &&
        deliveries.flatMap((d) => d.actual).join() === '100,50,150' &&
        lines.length === 3 && lines.every((line, i) => {
          const qty = [100, 50, 150][i];
          return line === [reports[i ? 1 : 0].id, deliveries[i === 2 ? 1 : 0].id,
            i === 1 ? 2 : 1, qty, qty, 'QUARANTINE'].join('|');
        });
    }
    if (name === 'SITE_LAST_STOCK')
      return /^PASS orders=[a-f0-9-]{36}\/[a-f0-9-]{36} reserved=[a-f0-9-]{36} race=20\+20\/38 available=18 reservedQty=20 entries=2 net=0 fault=rollback receipts=1 released=38$/.test(detail);
    if (name === 'SITE_RETEST')
      return /^PASS lot=[a-f0-9-]{36} failed=10 damaged=4 destroy=2\+2 retest=6 left=96 over=denied approvals=4 rolled-back=1 docs=[a-f0-9/-]+$/.test(detail);
    if (name === 'SITE_OFFICE_RECOVERY')
      return detail === 'PASS lost=2 same-person=denied rebound=2 active=2 incident=1 replay=denied';
    return /^PASS(?: |$)/.test(detail);
  }
  // Match every referenced log entry in the bundled local rehearsals. This only
  // checks consistency, not the authenticity of an operator or physical count.
  function matchesRehearsal(row, bytes, basis) {
    if (sha(bytes) !== row.evidenceSha256) return false;
    // Pin reviewed excerpts separately from the editable manifest. A caller cannot
    // turn altered quantities or a HOLD into a success by updating both local hashes.
    const sixth = Object.hasOwn(round6Controls, row.code);
    const fifth = Object.hasOwn(round5Controls, row.code);
    const reviewed = sixth ? '20dc9b9787a3b52b7ab58a7c7cc1a7319627025b39fe4f596eb76b4c80d5ea76'
      : fifth ? '5c0a481327257db571448f803d8bd4dfec8d46fff260ca317e7cafba3bdecf68'
      : Object.hasOwn(round4Controls, row.code)
      ? 'bcf18547da802433e34cde6439eaacbfabd2b9ee425006371c40a5d458868f6c'
      : 'ccafd38aa070931cc8f2852e0f0545e46cd4142935184cc48101243b9e8571e7';
    if (row.evidenceSha256 !== reviewed) return false;
    const log = JSON.parse(bytes);
    if (
      !Object.hasOwn(controls, row.code) ||
      row.fixture !== (row.code === 'N09' ? 'OBSERVATION_OPENING' : 'ISOLATED_REHEARSAL') ||
      log.scope !== 'LOCAL_SYNTHETIC' ||
      log.harness !== row.suite ||
      log.H2 !== false ||
      log.H3 !== false ||
      !Object.entries(basis).every(([k, value]) => log.application[k] === value) ||
      row.expected !== caseRows.find(([code]) => code === row.code)?.[5]
    ) return false;
    if (sixth || fifth || Object.hasOwn(round4Controls, row.code)) {
      const harness = sixth ? '8b99b1e049806d3c8d95deb4ceb261e4f77c3127'
        : fifth ? '717d572693b9e2a31c7e87e6ab2aa0b797856656' : '128bc6eba38b47f31ce2544d4c046f85930b7a83';
      if (log.harness !== harness) return false;
      if (row.code === 'N02' && sha(read('scope-trace.csv')) !== log.scopeTraceSha256) return false;
      if (row.code === 'N13' && !log.runs.core.extract.some(s => s.startsWith('R0_WAL_PROMOTE=PASS fenced=1 confirmed-gap=0 '))) return false;
      for (const key of Object.keys(row.records)) {
        const run = log.runs[key];
        if (run.revision !== (sixth || fifth || key === 'site' ? log.harness : '76e883e1f64eae8020c9d8cfda0112fd3abc3f4a')) return false;
        const completion = key === 'site' ? 'SITE_SHIFT_LEDGER=PASS ' : 'R0_CLEAN_INSTALL=PASS R0_RESTORE=PASS';
        if (run.exit !== 0 || !run.extract.some((v) => v.startsWith(completion)) ||
            !run.extract.some((v) => /^R0_HTTP=PASS requests=[1-9]\d*$/.test(v))) return false;
      }
    }
    if (row.code === 'M01') {
      const link = log.runs.core.extract.find(v => v.startsWith('SITE_PO_LINK=PASS '));
      const selection = log.runs.core.extract.find(v => v.startsWith('SITE_PO_SELECTOR=PASS '));
      const project = link?.match(/ project=([a-f0-9-]{36}) /)?.[1];
      if (!project || !selection?.includes(' project=' + project + ' ')) return false;
    }
    const records = Object.entries(row.records);
    const references = records.map(([run, markers]) => run + ':' + Object.keys(markers).join(',')).join(' ');
    if (references !== controls[row.code]) return false;
    if (row.code === 'N09') {
      const events = log.runs.opening.extract;
      const receipts = events.filter((e) => e.event === 'RECEIPT');
      const counts = log.runs.count.extract;
      if (receipts.length !== 2 || receipts[0].original !== receipts[1].original ||
        !counts.includes('OPENING_REPORT=' + receipts[0].original + '/1000') ||
        !events.some((e) => e.event === 'OPEN' && e.warehouse === basis.warehouse && e.day === basis.day) ||
        !events.some((e) => e.event === 'CUSTODY_SETTLED' && e.returned === 50 && e.stockEffect === 0) ||
        !counts.includes('OPENING_CUSTODY=post/' + receipts[0].doc + '/100/100/0/0') ||
        !counts.includes('OPENING_CUSTODY=post/' + receipts[1].doc + '/900/900/50/0') ||
        !counts.includes('OPENING_CUSTODY=confirmExtra/' + receipts[1].doc + '/900/900/50/50')) return false;
    }
    return records.every(([run, markers]) => {
      const { logSha256, extract } = log.runs[run];
      const entries = Object.entries(markers);
      return /^[0-9a-f]{64}$/.test(logSha256) && entries.length > 0 &&
        entries.every(([name, indices]) => Array.isArray(indices) && indices.length > 0 &&
          indices.every((index) => {
            if (!Number.isSafeInteger(index) || index < 0 || index >= extract.length) return false;
            return positive(name, extract[index]);
          }));
    });
  }

  // A final run binds its execution log and the individual observations. The
  // summary uses a null reference for N14 itself to avoid a circular digest.
  function matchFinalRun(run, manifest) {
    if (run?.exit !== 0 || !Array.isArray(run.results) || run.results.length !== required.length ||
      run.window !== manifest.window || !/^[0-9a-f]{64}$/.test(run.window)) return false;
    if (Object.keys(run.counts ?? {}).length !== 3 || Object.keys(manifest.counts ?? {}).length !== 3 ||
        !Object.entries(manifest.counts).every(([day, ref]) => run.counts[day] === ref && /^[a-f0-9]{64}$/.test(ref)))
      return false;
    const recorded = new Map(run.results.map(r => [r?.code, r]));
    if (recorded.size !== required.length) return false;
    return prerequisites.every(code => run.prerequisites?.[code] === manifest.prerequisites?.[code] &&
      /^[0-9a-f]{64}$/.test(run.prerequisites?.[code])) &&
      required.every(code => {
        const item = recorded.get(code);
        return item?.status === 'PASS' && item.skipped === 0 && item.unresolved === 0 &&
          (code === 'N14' ? item.ref === null : item.ref === manifest.cases?.[code] && /^[0-9a-f]{64}$/.test(item.ref));
      });
  }

  function review(manifest, get, basis = pinned, opening = baseline()) {
    const { image, tag } = manifest;
    const valid =
      /^sha256:[0-9a-f]{64}$/.test(image) &&
      /^[0-9a-f]{16}$/.test(tag) &&
      /^[0-9a-f]{40}$/.test(manifest.source) &&
      manifest.source === basis.source &&
      image === basis.image &&
      tag === basis.tag &&
      basis.runnerSha256 === sha(read('../../scripts/r0/window.mjs')) &&
      basis.sqlSha256 === sha(read('../../scripts/r0/inventory-days.sql')) &&
      basis.witnessSha256 === sha(read('../../scripts/r0/window-check.mjs'));
    const confirmed = JSON.parse(read('r0-confirmed.json'));
    // The reviewed wording and identity of each local rehearsal are pinned as well
    // as its underlying extracts. Independent TEST_RECORD evidence follows its own path.
    const reviewedCases = JSON.parse(read('t18.json')).cases;
    const reviewedIndex = sha(JSON.stringify(Object.keys(controls).sort().map(code => [code, reviewedCases[code]]))) ===
      '55da65f6cfda6ca407ea14bac42df9be60801482d165402eb23ffb85391e5a9b';
    const blocks = [];
    if (confirmed.scope !== 'R0_TESTED_ONLY' || confirmed.evidenceSha256 !== sha(read('evidence.json')))
      blocks.push('R0_SCOPE');
    if (!valid) blocks.push('CANDIDATE');
    // Content-addressed files must contain the exact code, result and artifact identity.
    const executionIds = new Map();
    // A collector outside the submitted bundle pins the run and all 50 emitted observations.
    // Re-hashing an edited manifest or switching two passing logs cannot supply this independent index.
    let collector;
    function caseObservation(run) {
      if (!collector) {
        if (!original(basis.executionIndexSha256)) return false;
        collector = JSON.parse(get(basis.executionIndexSha256, 'bin'));
      }
      const index = collector.logs;
      if (collector.format !== 'phoenix-execution-index/1' || Object.keys(index).length !== required.length ||
          new Set(Object.values(index)).size !== required.length || !required.every(code => /^[a-f0-9]{64}$/.test(index[code])) ||
          index[run.code] !== run.logSha256) return false;
      const measured = JSON.parse(get(run.logSha256, 'bin'));
      const spec = caseRows.find(row => row[0] === run.code);
      return measured.format === 'phoenix-case-observation/1' &&
        ['runId','image','tag','revision','installation'].every(k => collector[k] === run[k] && measured[k] === run[k]) &&
        ['code','actor','expected','actual','counterexample'].every(k => measured[k] === run[k]) &&
        measured.task === spec[1] && measured.scenario === spec[4] && measured.expected === spec[5] &&
        measured.positive === true && measured.negative === true && measured.unexpectedEffects === 0 &&
        measured.positiveSha256 !== measured.negativeSha256 &&
        hasBytes(measured.positiveSha256) && hasBytes(measured.negativeSha256);
    }
    function proof(code, ref) {
      if (!valid || !/^[a-f0-9]{64}$/.test(ref)) return null;
      try {
        const bytes = get(ref);
        if (sha(bytes) !== ref) return null;
        const row = JSON.parse(bytes);
        if (row.code !== code) return null;
        if (required.includes(code) || prerequisites.includes(code)) {
          if (row.fixture === 'TEST_RECORD') {
            if (!original(row.originalSha256)) return null;
            const run = JSON.parse(get(row.originalSha256, 'bin'));
            if (run.format !== 'phoenix-site-run/1' || run.exit !== 0 || !/^[0-9a-f]{32}$/.test(run.runId) ||
              !['code', 'image', 'tag', 'revision', 'installation', 'actor', 'expected', 'actual',
                'counterexample', 'result', 'skipped', 'unresolved'].every(field => run[field] === row[field]) ||
              !original(run.logSha256)) return null;
            if (required.includes(code) && !caseObservation(run)) return null;
            if (code === 'N14' && !matchFinalRun(run, manifest)) return null;
            if (prerequisites.includes(code) && (code === 'T38' ? !retirement(run) : !fieldTrial(run))) return null;
            executionIds.set(code, run.runId);
          } else if (!reviewedIndex || reviewedCases[code] !== ref ||
            !/^[0-9a-f]{64}$/.test(row.evidenceSha256) ||
            !matchesRehearsal(row, get(row.evidenceSha256, 'extract'), basis)) return null;
        }
        return row.image === image &&
          row.tag === tag &&
          row.revision === manifest.source &&
          row.installation === basis.installationSha256 &&
          row.result === 'PASS' &&
          ['actor', 'source', 'expected', 'actual', 'counterexample'].every(
            (k) => typeof row[k] === 'string' && row[k].trim(),
          ) &&
          row.skipped === 0 &&
          row.unresolved === 0
          ? row
          : null;
      } catch {
        return null;
      }
    }
    let w;
    try {
      const raw = get(manifest.window);
      if (valid && sha(raw) === manifest.window) w = JSON.parse(raw);
    } catch {
      w = null;
    }
    const calendar =
      w?.status === 'SYNTHETIC_COMPLETE' &&
      continuous(w, opening) &&
      w.tag === tag &&
      w.checks?.app?.id === image &&
      w.day === basis.day &&
      w.warehouse === basis.warehouse &&
      w.complete === 3 &&
      w.physical === 'UNVERIFIED' &&
      w.H2 === false &&
      typeof w.warehouse === 'string' &&
      w.warehouse.trim() !== '' &&
      w.restarted === true &&
      w.missing === 0 &&
      w.stock === 1450 &&
      w.ledger === w.stock &&
      Array.isArray(w.days) &&
      w.days.length === 4 &&
      /^\d{4}-\d{2}-\d{2}$/.test(w.day) &&
      Number.isFinite(Date.parse(w.day)) &&
      iso(w.day, 0) === w.day &&
      Date.parse(iso(w.day, 4) + 'T00:03:00+07:00') <= Date.now() &&
      new Set(w.days.map((d) => d?.digest)).size === 4 &&
      w.days.every(
        (r, i) =>
          r?.warehouse === w.warehouse &&
          r.day === iso(w.day, i) &&
          r.mode === 'TIMER' &&
          r.timely === true &&
          /(?:Z|[+-]\d{2}:\d{2})$/.test(r.at_time) &&
          Date.parse(r.at_time) >= Date.parse(iso(w.day, i + 1) + 'T00:00:00+07:00') &&
          Date.parse(r.at_time) < Date.parse(iso(w.day, i + 1) + 'T00:02:00+07:00') &&
          r.seals === 1 &&
          r.agrees === true &&
          r.balanced === true &&
          r.closing === [1000, 1100, 1400, 1450][i] &&
          r.bridge === (i === 3 ? 50 : 0) &&
          r.timer_window === (i === 3) &&
          /^[0-9a-f]{64}$/.test(r.digest),
      );
    if (!calendar) blocks.push('T14_TIMER');
    // Independent review must still verify field identities and the signed originals.
    const originals = new Set();
    // Case-specific observations may reference a shared capture. Physical scans and trial receipts cannot be reused.
    function hasBytes(ref) {
      if (typeof ref !== 'string' || !/^[0-9a-f]{64}$/.test(ref)) return false;
      try {
        const bytes = get(ref, 'bin');
        return !!bytes?.length && sha(bytes) === ref;
      } catch {
        return false;
      }
    }
    function original(ref) {
      if (originals.has(ref) || !hasBytes(ref)) return false;
      originals.add(ref);
      return true;
    }
    function mobileTimeline(trace, run) {
      const events = trace.events;
      if (!Array.isArray(events) || !events.every((e, i) => e.intent === trace.intent &&
          Number.isSafeInteger(e.atMs) && e.atMs > 0 && (!i || e.atMs >= events[i-1].atMs))) return false;
      let cursor = -1;
      for (const kind of ['power-loss','reauthenticated','lookup-confirmed']) {
        cursor = events.findIndex((e,i) => i > cursor && e.kind === kind);
        if (cursor < 0) return false;
      }
      if (!original(trace.serverReceiptSha256)) return false;
      const server = JSON.parse(get(trace.serverReceiptSha256, 'bin'));
      return server.format === 'phoenix-intent-receipt/1' && server.role === trace.role &&
        server.intent === trace.intent && ['runId','image','tag','revision','installation'].every(k => server[k] === run[k]) &&
        Array.isArray(server.postings) && server.postings.length === 1 &&
        typeof server.postings[0] === 'string' && !!server.postings[0].trim() && server.postings[0] === events[cursor].document;
    }
    function acknowledgements(restored, run) {
      // Pin the source watermark independently. A zero-gap assertion by the restore target is insufficient.
      if (!original(basis.confirmedWritesSha256)) return false;
      const source = JSON.parse(get(basis.confirmedWritesSha256, 'bin'));
      if (source.format !== 'phoenix-confirmed-writes/1' || source.sourceHostSha256 !== restored.sourceHostSha256 ||
          source.confirmedLsn !== restored.confirmedLsn ||
          !['runId','image','tag','revision','installation'].every(k => source[k] === run[k]) ||
          !Array.isArray(source.receipts) || !source.receipts.length || !Array.isArray(restored.receipts) ||
          source.receipts.length !== restored.receipts.length) return false;
      const found = new Map(restored.receipts.map(r => [r.id, r.digest]));
      return found.size === restored.receipts.length && source.receipts.every(r =>
        typeof r.id === 'string' && !!r.id.trim() && typeof r.digest === 'string' && /^[0-9a-f]{64}$/.test(r.digest) &&
        found.get(r.id) === r.digest && found.delete(r.id));
    }
    // The observation custodian supplies the reviewed digest separately from the submitted window.
    // An internally consistent record cannot authenticate a device, reviewer or physical event.
    function fieldTrial(run) {
      const entry = JSON.parse(get(run.logSha256, 'bin'));
      if (entry.format !== 'phoenix-field-trial/1' ||
          !['code','runId','image','tag','revision','installation'].every(key => entry[key] === run[key]) ||
          !original(entry.rawSha256)) return false;
      const key = value => typeof value === 'string' && /^[a-z0-9_-]{3,64}$/.test(value);
      if (run.code === 'T14') {
        return calendar && entry.window === manifest.window && entry.window === basis.observedWindowSha256 &&
          entry.warehouse === w.warehouse && Array.isArray(entry.days) && entry.days.length === 3 &&
          w.days.slice(1).every((day, i) => {
            const rec = entry.days[i];
            return rec.day === day.day && rec.digest === day.digest && rec.at_time === day.at_time &&
              rec.count === manifest.counts?.[day.day] && original(rec.receiptSha256);
          });
      }
      if (run.code === 'T16') {
        const expected = basis.mobileRoles;
        return Array.isArray(expected) && expected.every(key) &&
          ['production','warehouse','commerce'].every(area => expected.some(role => basis.mobileAreas?.[role] === area)) &&
          new Set(expected).size === expected.length &&
          Array.isArray(entry.trials) && entry.trials.length === expected.length &&
          expected.every(role => {
            const item = entry.trials.find(t => t.role === role);
            if (!key(item?.device) || !key(basis.mobileAreas?.[role]) || !original(item.traceSha256)) return false;
            const trace = JSON.parse(get(item.traceSha256, 'bin'));
            return trace.format === 'phoenix-mobile-trace/1' && trace.area === basis.mobileAreas[role] && mobileTimeline(trace,run) &&
              ['runId','image','tag','revision','installation'].every(k => trace[k] === run[k]) &&
              ['role','device','physical','powerLoss','weakNetwork','reauthenticated','draftPrompt','oldSessionDenied',
                'staleCacheCleared','postings','intent','recovered'].every(k => trace[k] === item[k]) &&
              item.physical === true && item.powerLoss === true &&
              item.weakNetwork === true && item.reauthenticated === true && item.draftPrompt === true &&
              item.oldSessionDenied === true && item.staleCacheCleared === true &&
              item.postings === 1 && key(item.intent) && item.recovered === item.intent;
          }) && new Set(entry.trials.map(t => t.intent)).size === expected.length;
      }
      if (run.code !== 'T17') return false;
      const elapsed = entry.verifiedAtMs - entry.stoppedAtMs;
      if (!original(entry.restoreLogSha256) || !original(entry.alertReceiptSha256)) return false;
      const restored = JSON.parse(get(entry.restoreLogSha256, 'bin'));
      const alert = JSON.parse(get(entry.alertReceiptSha256, 'bin'));
      const sites = basis.recoverySites;
      return restored.format === 'phoenix-restore-log/1' && alert.format === 'phoenix-recovery-alert/1' &&
        ['runId','image','tag','revision','installation'].every(k => restored[k] === run[k] && alert[k] === run[k]) &&
        ['sourceSite','restoreSite','stoppedAtMs','verifiedAtMs','fenced','stockReplayedOnce','paymentReplayedOnce',
          'rotationVerified','originalVerified','tableDifferences','sequenceDifferences'].every(k => restored[k] === entry[k]) &&
        key(entry.sourceSite) && key(entry.restoreSite) && entry.sourceSite !== entry.restoreSite &&
        ['source','restore'].every(kind => /^[0-9a-f]{64}$/.test(restored[kind + 'HostSha256']) &&
          sites?.[kind]?.hostSha256 === restored[kind + 'HostSha256'] && sites[kind].id === entry[kind + 'Site']) &&
        restored.sourceHostSha256 !== restored.restoreHostSha256 && acknowledgements(restored,run) &&
        typeof restored.confirmedLsn === 'string' && /^[0-9A-F]{1,8}\/[0-9A-F]{1,8}$/.test(restored.confirmedLsn) &&
        !/^0+\/0+$/.test(restored.confirmedLsn) &&
        restored.confirmedLsn === restored.replayedLsn && alert.restoreSite === entry.restoreSite &&
        Number.isSafeInteger(alert.receivedAtMs) && alert.receivedAtMs >= entry.stoppedAtMs && alert.receivedAtMs <= entry.verifiedAtMs &&
        Number.isSafeInteger(entry.stoppedAtMs) && entry.stoppedAtMs > 0 && Number.isSafeInteger(entry.verifiedAtMs) &&
        elapsed > 0 && elapsed <= 3600000 && entry.rtoMs === elapsed && entry.confirmedGap === 0 &&
        entry.fenced === true && entry.alertReceived === true && entry.rotationVerified === true &&
        entry.originalVerified === true && entry.stockReplayedOnce === true && entry.paymentReplayedOnce === true &&
        entry.tableDifferences === 0 && entry.sequenceDifferences === 0;
    }
    // The expected inventory comes from the reviewed handoff list, never from the submitting application.
    function retirement(run) {
      if (!Array.isArray(run.objects) || run.objects.length !== oldObjects.length ||
          !Array.isArray(run.clients) || !run.clients.length) return false;
      const lines = get(run.logSha256, 'bin').toString().split(/\r?\n/);
      for (const stage of ['BEFORE', 'RESTORED']) {
        const key = 'T38_OBJECTS_' + stage + '=';
        const evidence = lines.filter(line => line.startsWith(key));
        if (evidence.length !== 1 || evidence[0] !== key + 'PASS objects=9 nodes=2 identities=2 denials=216 unchanged=13')
          return false;
      }
      function index(ref, identity) {
        if (!original(ref)) return false;
        const row = JSON.parse(get(ref, 'bin'));
        if (row.format !== 'phoenix-retirement/1' || row.runId !== run.runId ||
            !['image','tag','revision','installation'].every(key => row[key] === run[key]) ||
            !Object.entries(identity).every(([key, value]) => row[key] === value) ||
            !original(row.rawSha256)) return false;
        const raw = JSON.parse(get(row.rawSha256, 'bin'));
        const fields = identity.stage === 'restart' ? ['oldProcess','newProcess'] :
          identity.stage === 'object' ? [] : ['denied','changes','positiveControl','beforeSha256','afterSha256'];
        if (raw.format !== 'phoenix-retirement-probe/1' ||
            !['runId','image','tag','revision','installation',...Object.keys(identity),...fields]
              .every(key => raw[key] === row[key])) return false;
        if (identity.stage === 'restart')
          return ['oldProcess','newProcess'].every(key => typeof row[key] === 'string' && row[key].trim()) &&
            row.oldProcess !== row.newProcess;
        if (identity.stage === 'object') return true;
        return row.positiveControl === true && row.denied === true && row.changes === 0 &&
          /^[a-f0-9]{64}$/.test(row.beforeSha256) && row.beforeSha256 === row.afterSha256;
      }
      const covered = new Map(run.objects.map(o => [o.name, o]));
      const channels = ['application','job','device','database'];
      if (new Set(run.clients.map(c => c.id)).size !== run.clients.length ||
          !channels.every(kind => run.clients.some(c => c.kind === kind))) return false;
      return oldObjects.every(name => {
        const item = covered.get(name);
        return ['retired','replaced'].includes(item?.decision) &&
          index(item.evidenceSha256, { stage: 'object', name, decision: item.decision });
      }) && run.clients.every(client => {
        if (!channels.includes(client.kind) || !/^[a-z0-9_-]{3,64}$/.test(client.id) ||
            typeof client.id !== 'string' || !index(client.restartSha256, { id: client.id, kind: client.kind, stage: 'restart' }))
          return false;
        return ['before','after'].every(stage => {
          const attempt = client[stage];
          return attempt?.positiveControl === true && attempt.denied === true && attempt.changes === 0 &&
            index(attempt.logSha256, { id: client.id, kind: client.kind, stage });
        });
      });
    }
    // The roster digest is supplied by independent commissioning, never by the count being reviewed.
    let roster;
    if (calendar && original(basis.countRosterSha256)) {
      try {
        const data = JSON.parse(get(basis.countRosterSha256, 'bin'));
        if (data.format === 'phoenix-count-roster/1' && data.warehouse === basis.warehouse &&
            data.installation === basis.installationSha256 && data.image === image && data.tag === tag &&
            Array.isArray(data.members) && data.members.length > 1 &&
            data.members.every(m => typeof m.account === 'string' && m.account.trim() === m.account && m.account &&
              ['counter','reviewer'].includes(m.role) && typeof m.person === 'string' && /^[a-z0-9_-]{3,64}$/.test(m.person)) &&
            new Set(data.members.map(m => m.account.toLowerCase())).size === data.members.length) {
          roster = new Map(data.members.map(m => [m.account, m]));
        }
      } catch { /* Unauthenticated roster remains a hold. */ }
    }
    // A scan alone cannot establish identity. Require an indexed original tied to this count.
    // Authentication and the two signatures still belong to independent review.
    function physical(count, day) {
      if (!original(count.originalSha256)) return false;
      try {
        const index = JSON.parse(get(count.originalSha256, 'bin'));
        const instant = index.observedAt;
        const person = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{2,63}$/.test(value);
        return index.format === 'phoenix-physical-count/1' && index.day === day.day &&
          ['code','actor','reviewer','warehouse','quantity','digest','image','tag','revision','installation']
            .every(key => index[key] === count[key]) &&
          roster?.get(index.actor)?.role === 'counter' && roster.get(index.reviewer)?.role === 'reviewer' &&
          roster.get(index.actor).person === index.actorPerson && roster.get(index.reviewer).person === index.reviewerPerson &&
          person(index.actorPerson) && person(index.reviewerPerson) && index.actorPerson !== index.reviewerPerson &&
          typeof instant === 'string' && /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\+07:00$/.test(instant) &&
          instant.slice(0, 10) === day.day && Date.parse(instant) < Date.parse(day.at_time) &&
          original(index.scanSha256);
      } catch {
        return false;
      }
    }
    if (
      !calendar ||
      Object.keys(manifest.counts ?? {}).length !== 3 ||
      !w.days.slice(1).every((d) => {
        const count = proof('COUNT-' + d.day, manifest.counts?.[d.day]);
        return (
          count &&
          count.warehouse === w.warehouse &&
          count.digest === d.digest &&
          count.quantity === d.closing &&
          count.observed === true &&
          typeof count.reviewer === 'string' &&
          count.reviewer.trim() &&
          count.actor.trim() !== count.reviewer.trim() &&
          physical(count, d)
        );
      })
    )
      blocks.push('T14_PHYSICAL');
    for (const code of prerequisites) if (!proof(code, manifest.prerequisites?.[code])) blocks.push(code);
    const missing = required.filter((code) => !proof(code, manifest.cases?.[code]));
    // A previous rehearsal can explain progress, but cannot substitute for the final execution.
    if (!missing.includes('N14') && (missing.length || !executionIds.has('N14') ||
        ![...required, ...prerequisites].every(code => executionIds.get(code) === executionIds.get('N14')))) missing.push('N14');
    if (missing.length || Object.keys(manifest.cases || {}).length !== required.length)
      blocks.push('CASE_EVIDENCE');
    return {
      status: blocks.length ? 'HOLD' : 'INDEPENDENT_REVIEW',
      blocks,
      required: required.length,
      verified: required.length - missing.length,
      missing,
      originalsAuthenticated: false,
      H2: false,
      H3: false,
    };
  }
  return { required, matchFinalRun, review };
}
