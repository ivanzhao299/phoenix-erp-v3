// Separate, read-only witness for the four-day synthetic HTTP observation.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
const calendarDay = (day, offset) => new Date(Date.parse(day) + offset * 86400000).toISOString().slice(0, 10);
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
function must(ok, message) {
  if (!ok) throw new Error(message);
}
export function assess(snapshot, events, running) {
  const { day, warehouse, stock, ledger, missing, enabled, negative, days, localTime, openings } = snapshot;
  must(
    openings === 1 && enabled === 0 && !missing && !negative && stock === ledger && stock >= 1000,
    'LEDGER_OR_SCOPE',
  );
  const open = events.filter((e) => e.event === 'OPEN');
  must(
    open.length === 1 && open[0].day === day && open[0].warehouse === warehouse && open[0].quantity === 0,
    'OPENING',
  );
  must(!events.some((e) => e.event === 'HOLD'), 'RUNNER_HOLD');
  const finished = events.some((e) => e.event === 'OBSERVATION_FINISHED');
  must(running || finished, 'RUNNER_DOWN');
  const delta = (Date.parse(localTime.slice(0, 10)) - Date.parse(day)) / 86400000;
  const minutes = Number(localTime.slice(11, 13)) * 60 + Number(localTime.slice(14, 16));
  must(delta >= 0 && days.length <= 4 && days.length <= delta, 'CALENDAR');
  const seals = events.filter((e) => e.event === 'SEALED');
  const ready = events.map((e) => e.event);
  const begin = ready.indexOf('RESTART_BEGIN'),
    end = ready.indexOf('RESTART_END');
  const before = events
    .slice(0, begin)
    .filter((e) => e.event === 'READY')
    .at(-1);
  const during = events.slice(begin, end).filter((e) => e.event === 'READY');
  const priorSeal = events.findIndex((e) => e.event === 'SEALED' && e.day === calendarDay(day, 1));
  const laterSeal = events.findIndex((e) => e.event === 'SEALED' && e.day === calendarDay(day, 2));
  const second = Date.parse(calendarDay(day, 2) + 'T00:00:00+07:00');
  const times = [events[begin]?.at, during[0]?.at, events[end]?.at].map((v) => Date.parse(v));
  const restarted =
    priorSeal >= 0 &&
    begin > priorSeal &&
    end > begin &&
    (laterSeal < 0 || end < laterSeal) &&
    ready.lastIndexOf('RESTART_BEGIN') === begin &&
    ready.lastIndexOf('RESTART_END') === end &&
    during.length === 1 &&
    Number.isInteger(before?.pid) &&
    Number.isInteger(during[0].pid) &&
    during[0].pid !== before.pid &&
    times[0] >= second + 540 * 60000 &&
    times[2] < second + 1100 * 60000 &&
    times[0] <= times[1] &&
    times[1] <= times[2];
  if (end >= 0) must(restarted, 'INVALID_RESTART');
  let complete = 0;
  for (const [i, row] of days.entries()) {
    const date = calendarDay(day, i);
    must(
      row.warehouse === warehouse && row.day === date && row.mode === 'TIMER' && row.timely === true,
      'TIMER',
    );
    if (row.seals === 0 && i === delta - 1 && minutes < 6 && !finished) continue;
    const matches = seals.filter((e) => e.day === date);
    must(
      row.seals === 1 &&
        row.agrees === true &&
        /^[a-f0-9]{64}$/.test(row.digest) &&
        matches.length === 1 &&
        matches[0].digest === row.digest &&
        matches[0].complete === i > 0,
      'SEAL',
    );
    must(
      row.closing === [1000, 1100, 1400, 1450][i] &&
        matches[0].quantity === row.closing &&
        row.bridge === (i === 3 ? 50 : 0) &&
        Number(matches[0].bridge) === row.bridge &&
        row.balanced === true &&
        row.timer_window === (i === 3),
      'BALANCE',
    );
    if (i > 0) complete++;
  }
  must(days.length >= Math.min(4, delta - (minutes < 3 ? 1 : 0)), 'MISSING_DAY');
  const due = Math.min(3, delta - (minutes < 550 ? 1 : 0));
  if (due >= 0 && (minutes < 540 || minutes >= 550 || delta > 3))
    must(stock === [1000, 1100, 1400, 1450][due], 'MISSED_QUANTITY');
  if (due >= 2) must(restarted, 'MISSING_RESTART');
  if (finished || delta > 4 || (delta === 4 && minutes >= 6))
    must(complete === 3 && finished && restarted && stock === 1450, 'INCOMPLETE');
  return {
    status: finished ? 'SYNTHETIC_COMPLETE' : 'OBSERVING',
    localTime,
    warehouse,
    day,
    stock,
    ledger,
    missing,
    complete,
    restarted,
    days,
    physical: 'UNVERIFIED',
    H2: false,
  };
}
function inspect(tag, image, observerHash, sqlHash) {
  must(
    /^[a-f0-9]{16}$/.test(tag) &&
      /^sha256:[a-f0-9]{64}$/.test(image) &&
      !process.env.DOCKER_HOST &&
      !process.env.DOCKER_CONTEXT,
    'TARGET',
  );
  const docker = (args, input) =>
    execFileSync('docker', args, {
      encoding: 'utf8',
      input,
      timeout: 15000,
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
  must(
    docker(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']).startsWith('unix:///'),
    'NONLOCAL',
  );
  const name = 'r0-window-' + tag;
  const net = docker([
    'network',
    'inspect',
    '-f',
    '{{.Internal}} {{.Id}} {{index .Labels "phoenix.window"}}',
    name,
  ]).split(' ');
  must(net[0] === 'true' && net[2] === tag, 'NETWORK');
  const checks = {};
  for (const part of ['app', 'db']) {
    const fields = [
      'index .Config.Labels "phoenix.window"',
      '.State.Status',
      '.State.StartedAt',
      '.RestartCount',
      '.Image',
      'len .HostConfig.PortBindings',
      'len .NetworkSettings.Networks',
      '.HostConfig.NetworkMode',
      '.State.ExitCode',
    ];
    const [label, state, started, count, id, ports, nets, network, exit] = docker([
      'inspect',
      '-f',
      fields.map((f) => '{{' + f + '}}').join(' '),
      name + '-' + part,
    ]).split(' ');
    must(
      label === tag &&
        network === net[1] &&
        nets === '1' &&
        ports === '0' &&
        (part === 'app'
          ? id === image && (state === 'running' || (state === 'exited' && exit === '0'))
          : state === 'running'),
      'CONTAINER',
    );
    checks[part] = { state, started, count, id };
  }
  const sql = readFileSync(new URL('inventory-days.sql', import.meta.url), 'utf8');
  must(
    digest(sql) === sqlHash && digest(readFileSync('tmp/r0/' + name + '/observer.mjs')) === observerHash,
    'SOURCE',
  );
  const query = `BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
  SET LOCAL statement_timeout='5s';
  WITH proof AS (${sql.trim().replace(/;$/, '')}), results AS (
    SELECT p.*, ((p.at_time AT TIME ZONE 'Asia/Vientiane') >= p.day+1 AND
      (p.at_time AT TIME ZONE 'Asia/Vientiane') < p.day+1+interval '2 minutes') timely,
      (r.result#>>'{summary,closing}')::int AS closing, (r.result#>>'{summary,other_day}')::int AS bridge,
      (r.result#>'{summary,pending}'='[]'::jsonb AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(r.result#>'{summary,rows}') a
        WHERE (a->>'receipted')::boolean IS NOT TRUE OR (a->>'closing')::int<0
        OR (a->>'opening')::int+(a->>'incoming')::int-(a->>'outgoing')::int<>(a->>'closing')::int)
        AND (r.result#>>'{summary,closing}')::int=(SELECT sum(qty) FROM inv_ledger WHERE inventory<=p.day)) balanced
      FROM proof p JOIN r1_runs r USING(warehouse,day)
  ) SELECT json_build_object(
    'localTime',clock_timestamp() AT TIME ZONE 'Asia/Vientiane',
    'openings',count(*),'day',min(data->>'day'),'warehouse',min(anchor::text),
    'enabled',(SELECT count(*) FROM r3_trial WHERE enabled),
    'stock',(SELECT sum(qty) FROM inv_batches),'ledger',(SELECT sum(qty) FROM inv_ledger),
    'negative',(SELECT count(*) FROM inv_batches WHERE qty<0),
    'missing',(SELECT count(*) FROM inv_ledger e WHERE NOT EXISTS(SELECT 1 FROM r0_receipts r WHERE r.uid=e.actor AND r.idem=e.intent)),
    'days',coalesce((SELECT json_agg(results ORDER BY day) FROM results),'[]'::json))
    FROM r1_documents WHERE kind='opening' AND stage='POSTED'; COMMIT;`;
  const snapshot = JSON.parse(
    docker(
      [
        'exec',
        '-i',
        name + '-db',
        'psql',
        '-XqAt',
        '-v',
        'ON_ERROR_STOP=1',
        '-U',
        'postgres',
        '-d',
        'phoenix_r0_window',
      ],
      query,
    ),
  );
  const events = docker(['logs', name + '-app'])
    .split('\n')
    .filter((line) => line.startsWith('{"at"'))
    .map((line) => JSON.parse(line));
  if (checks.app.state === 'running' && !events.some((e) => e.event === 'OBSERVATION_FINISHED')) {
    must(
      docker([
        'exec',
        name + '-app',
        '/usr/local/bin/node',
        '-e',
        "fetch('http://127.0.0.1:3100/api/r0/ready',{signal:AbortSignal.timeout(3000)}).then(r=>console.log(r.status))",
      ]) === '200',
      'API_NOT_READY',
    );
  }
  return { tag, checks, ...assess(snapshot, events, checks.app.state === 'running') };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    console.log(JSON.stringify(inspect(...process.argv.slice(2))));
  } catch (error) {
    const reason = String(error.message);
    console.log(
      JSON.stringify({
        status: 'HOLD',
        at: new Date().toISOString(),
        reason: /^[A-Z_]+$/.test(reason) ? reason : 'READ_FAILED',
        H2: false,
      }),
    );
    process.exitCode = 1;
  }
}
