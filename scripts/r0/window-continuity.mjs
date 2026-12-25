// Add restart evidence without modifying the pinned observer, SQL or its timer.
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
const sha = value => createHash('sha256').update(value).digest('hex');
const read = name => readFileSync(new URL('../../' + name, import.meta.url));
const lifecycle = ['READY', 'RESTART_BEGIN', 'READY', 'RESTART_END'];
export function baseline() {
  const evidence = read('docs/closure/round6-evidence.json');
  if (sha(evidence) !== '20dc9b9787a3b52b7ab58a7c7cc1a7319627025b39fe4f596eb76b4c80d5ea76') throw Error('BASELINE');
  const ids = read('docs/closure/window-containers.json');
  if (sha(ids) !== 'd97b1f1b03b172b77e9ded87df9bfb0fd91893711ae1a21b793eedb8fbb1a87e') throw Error('CONTAINERS');
  const snapshot = JSON.parse(evidence).observation;
  const hashes = JSON.parse(ids);
  if (hashes.tag !== snapshot.tag) throw Error('CONTAINER_TAG');
  for (const part of ['app', 'db']) snapshot.checks[part].containerSha256 = hashes[part];
  return snapshot;
}

export function continuous(w, start) {
  if (!w || !start || w.tag !== start.tag || w.day !== start.day || w.warehouse !== start.warehouse) return false;
  for (const part of ['app', 'db']) {
    const a = start.checks?.[part], b = w.checks?.[part];
    if (!a?.id || !b || !/^[a-f0-9]{64}$/.test(a.containerSha256) ||
      b.containerSha256 !== a.containerSha256 || a.id !== b.id || a.count !== '0' || b.count !== '0' ||
      b.started !== a.started || !Number.isFinite(Date.parse(b.started)) ||
      !(b.state === 'running' || (part === 'app' && w.status === 'SYNTHETIC_COMPLETE' && b.state === 'exited'))) return false;
  }
  const events = w.lifecycle;
  if (!Array.isArray(events) || events.length !== (w.restarted ? 4 : 1) ||
    !events.every((r, i) => r?.event === lifecycle[i] && typeof r.at === 'string' && r.at.endsWith('Z') &&
      Number.isFinite(Date.parse(r.at)) && Date.parse(r.at) >= Date.parse(start.checks.app.started) &&
      (!i || Date.parse(r.at) >= Date.parse(events[i - 1].at)) &&
      (r.event !== 'READY' || (Number.isSafeInteger(r.pid) && r.pid > 0)))) return false;
  const first = Date.parse(start.day + 'T00:00:00+07:00');
  if (Date.parse(events[0].at) >= first + 86400000) return false;
  if (!w.restarted) return w.status === 'OBSERVING';
  const day2 = first + 2 * 86400000;
  return events[0].pid !== events[2].pid &&
    Date.parse(events[1].at) >= day2 + 540 * 60000 &&
    Date.parse(events[3].at) < day2 + 1100 * 60000;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const start = baseline();
    const p = JSON.parse(read('docs/closure/t18-basis.json'));
    if (p.tag !== start.tag || p.image !== start.checks.app.id ||
      sha(read('scripts/r0/window-check.mjs')) !== p.witnessSha256 ||
      sha(read('scripts/r0/window.mjs')) !== p.runnerSha256 ||
      sha(read('scripts/r0/inventory-days.sql')) !== p.sqlSha256) throw Error('PIN');
    const run = (cmd, args) => execFileSync(cmd, args,
      { encoding: 'utf8', timeout: 25000, stdio: ['ignore','pipe','pipe'] });
    const snapshot = JSON.parse(run(process.execPath,
      ['scripts/r0/window-check.mjs', p.tag, p.image, p.runnerSha256, p.sqlSha256]));
    for (const part of ['app', 'db']) {
      const id = run('docker', ['inspect', '--format', '{{.Id}}', 'r0-window-' + p.tag + '-' + part]);
      if (!/^[a-f0-9]{64}\n$/.test(id)) throw Error('CONTAINER_ID');
      snapshot.checks[part].containerSha256 = sha(id);
    }
    snapshot.lifecycle = run('docker', ['logs', 'r0-window-' + p.tag + '-app']).split('\n')
      .filter(line => line.startsWith('{"at"')).map(line => JSON.parse(line))
      .filter(row => lifecycle.includes(row.event)).map(({ event, at, pid }) => ({ event, at, pid }));
    if (!continuous(snapshot, start)) throw Error('CONTINUITY');
    console.log(JSON.stringify(snapshot));
  } catch {
    console.log(JSON.stringify({ status: 'HOLD', reason: 'WINDOW_OR_RESTART_NOT_VERIFIED', H2: false }));
    process.exitCode = 1;
  }
}
