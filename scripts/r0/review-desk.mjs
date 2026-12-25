// Local, agent-operated review register. Server configuration supplies the site,
// candidate, audience and media. Requests never supply a role or a filesystem path.
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, linkSync, unlinkSync, openSync, closeSync, writeFileSync, fsyncSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { review, verify } from './backup-review.mjs';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const check = (ok, status) => {
  if (!ok) throw Object.assign(new Error('review refused'), { status });
};

function publish(path, body) {
  const temp = path + '.' + randomUUID();
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try { writeFileSync(fd, body); fsyncSync(fd); } finally { closeSync(fd); }
    linkSync(temp, path); // one writer wins even when two agents read the same head
  } finally { unlinkSync(temp); }
}

export function history(dir) {
  const rows = [];
  let previous = '';
  for (let n = 1; existsSync(join(dir, n + '.json')); n++) {
    const entry = JSON.parse(readFileSync(join(dir, n + '.json'), 'utf8'));
    check(entry.event.seq === n && entry.event.previous === previous &&
      entry.digest === sha(JSON.stringify(entry.event)), 503);
    rows.push(entry.event);
    previous = entry.digest;
  }
  check(readdirSync(dir).filter(f => /^\d+\.json$/.test(f)).length === rows.length, 503);
  for (const event of rows.filter(e => e.evidence)) {
    check(/^[a-f0-9]{64}$/.test(event.evidence), 503);
    const path = join(dir, event.evidence + '.proof');
    check(existsSync(path) && sha(readFileSync(path)) === event.evidence, 503);
  }
  return { rows, previous };
}

async function diagnostics(origin, media) {
  let ready = false;
  try {
    const probe = await fetch(origin + '/api/r0/ready', { redirect: 'error', signal: AbortSignal.timeout(3000) });
    ready = probe.ok && (await probe.json()).ready === true;
  } catch {
    // A failed health request is itself an alarm. Still verify the local medium.
  }
  try {
    const r = await verify(media.dump, media.receipt, media.manifest, media.cluster);
    const { status } = review([{ id: 'latest', completed: r.completed, held: true, verified: true }],
      { now: Date.now(), maxAge: media.maxAge, retain: media.maxAge });
    return { ready, backup: status, completed: r.completed, alarm: !ready || status !== 'OK' };
  } catch {
    return { ready, backup: 'UNVERIFIED', alarm: true };
  }
}

export function reviewDesk({ dir, origin, candidate, reader, media, cases }) {
  check(/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) && /^sha256:[a-f0-9]{64}$/.test(candidate), 400);
  return async (session, action, input = {}) => {
    const response = await fetch(origin + '/api/r0/command', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { origin, 'content-type': 'application/json', 'x-r0-client': '1',
        cookie: session.cookie || '', 'x-r0-session': session.sid || '' },
      body: JSON.stringify({ action: 'view', key: randomUUID() }),
    }).catch(() => null);
    const actor = response?.ok ? (await response.json().catch(() => null))?.me : null;
    const principal = actor?.person && sha(actor.person);
    const admin = ['CONFIG', 'CONTROL'].includes(actor?.office);
    const report = admin && action === 'diagnostics' ? await diagnostics(origin, media) : null;
    const { rows, previous } = history(dir);
    const record = (status, detail = {}) => {
      const event = { seq: rows.length + 1, previous, at: new Date().toISOString(), candidate,
        actor: principal || null, action: ['open','retest','view','diagnostics'].includes(action) ? action : 'invalid',
        status, ...detail };
      publish(join(dir, event.seq + '.json'), JSON.stringify({ event, digest: sha(JSON.stringify(event)) }));
    };
    try {
      check(response && (response.status === 401 || response.status === 403 || actor), 503);
      check(principal && actor.id, 401);
      check(admin || actor.id === reader, 403);
      if (action === 'diagnostics') {
        check(admin, 403);
        record(200, report);
        return report;
      }
      const tickets = rows.filter(r => r.ticket && r.status === 200 && ['open','retest'].includes(r.action));
      const root = tickets.find(r => r.ticket === input.ticket);
      const last = tickets.filter(r => r.ticket === input.ticket).at(-1);
      if (action === 'view') {
        check(root, 404);
        const state = last.candidate !== candidate ? 'RETEST_REQUIRED' : last.state;
        record(200, { ticket: input.ticket, state });
        return { code: root.code, state, version: last.version, candidate, H2: false, H3: false };
      }
      check((action === 'open' && actor.office === 'CONFIG') ||
        (action === 'retest' && actor.office === 'CONTROL'), 403);
      check(input.candidate === candidate, 409);
      if (action === 'open') {
        check(cases.has(input.code) && ['DISPLAY','PERMISSION','ACCOUNTING','RECOVERY'].includes(input.issue), 400);
      } else {
        check(root && root.actor !== principal, 403);
        check(last.version === input.version && (last.candidate !== candidate || last.state !== 'VERIFIED'), 409);
        check(['VERIFIED','FAILED'].includes(input.result), 400);
      }
      check(Buffer.isBuffer(input.evidence) && input.evidence.length > 0 && input.evidence.length <= 2097152, 400);
      const digest = sha(input.evidence);
      check(!tickets.some(row => row.evidence === digest), 409);
      const file = join(dir, digest + '.proof');
      if (!existsSync(file)) publish(file, input.evidence);
      check(sha(readFileSync(file)) === digest, 503);
      const result = { ticket: root?.ticket || randomUUID(), code: root?.code || input.code,
        issue: root?.issue || input.issue, state: root ? input.result : 'OPEN',
        version: (last?.version || 0) + 1, evidence: digest };
      record(200, result);
      return result;
    } catch (err) {
      if (err.status) record(err.status);
      throw err;
    }
  };
}
