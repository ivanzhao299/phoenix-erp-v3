import { trialEnabled } from './trial-registry';
import { employed } from './core';
import { Catalog } from './catalog';
import { Actor, Db, ensure, field, hash, Item, normalize, notify, uuid } from './core';
import { instant, Operations, units } from './operations-store';
import { meta } from './trade-store';
type Sample = { sample: Date; reading: string; event_key: string; quality: string; revision: number };
type Alert = { id: string; type: string; at: string; recovered: string; count: number };
const stream = (s: Item) =>
  hash(JSON.stringify([s.company, ...[s.data.vendor, s.data.device, s.data.channel].map(normalize)]));
export function signals(s: Item, rows: Sample[], now: number) {
  const v = s.data,
    every = +v.period * 60000,
    gap = +v.stale * 60000;
  const alarms: Alert[] = [];
  const active = new Map<string, Alert>();
  let side = '',
    start = '',
    streak = 0,
    rest = 0,
    last = Date.parse(v.since),
    latest: Sample | undefined;
  const fire = (type: string, at: string, recovered = '') => {
    const id = hash(JSON.stringify([s.id, type, at]));
    const alarm = { id, type, at, recovered, count: 1 };
    alarms.push(alarm);
    return alarm;
  };
  const stop = Math.min(now, Date.parse(v.untilAt));
  for (const row of rows) {
    const time = row.sample.getTime();
    if (time > stop || time < Date.parse(v.since)) continue;
    if (row.quality !== 'VALID') {
      streak = 0;
      rest = 0;
      continue;
    }
    if (time - last >= gap) fire('缺报', new Date(last + gap).toISOString(), row.sample.toISOString());
    if (time - last > every * 1.5) {
      streak = 0;
      rest = 0;
    }
    // Match the existing 1.5-period gap tolerance on the early side as well.
    // Bursts cannot count as consecutive trigger or recovery intervals.
    if (latest && time - last < every * 0.5) {
      if (+row.reading >= +v.upper - +v.band || +row.reading <= +v.lower + +v.band) rest = 0;
      continue;
    }
    last = time;
    latest = row;
    const value = Number(row.reading),
      level = value > +v.upper ? '过高' : value < +v.lower ? '过低' : '';
    // An opposite excursion is not recovery. Track both until sustained normal values.
    if (active.size) {
      rest = value < +v.upper - +v.band && value > +v.lower + +v.band ? rest + 1 : 0;
      if (rest >= +v.clear) {
        for (const alarm of active.values()) alarm.recovered = row.sample.toISOString();
        active.clear();
        rest = 0;
      }
    }
    if (!level || level !== side) streak = 0;
    side = level;
    if (!level) continue;
    const current = active.get(level);
    if (current) {
      current.count++;
      continue;
    }
    if (!streak) start = row.sample.toISOString();
    if (++streak >= +v.trigger) {
      const alarm = fire(level, start);
      alarm.count = streak;
      active.set(level, alarm);
    }
  }
  const ended = now >= Date.parse(v.untilAt);
  const offline = stop - last >= gap;
  if (offline) fire('缺报', new Date(last + gap).toISOString());
  return {
    alarms,
    last: latest?.sample.toISOString() || null,
    value: latest?.reading ?? null,
    offline,
    state: ended
      ? '已解绑'
      : now < Date.parse(v.since)
        ? '未启用'
        : offline
          ? '过期'
          : active.size
            ? '告警'
            : streak
              ? '疑似'
              : latest
                ? '正常'
                : '待采集',
  };
}
const observe = async (db: Db, s: Item, now: number) => {
  const rows: Sample[] = await db.query(
    'SELECT event_key,sample,reading,quality,revision FROM r3_latest WHERE binding=$1 ORDER BY sample,event_key',
    [s.id],
  );
  const view = signals(s, rows, now);
  // Keep historical closures immutable. A later correction or a late arriving sample
  // that invalidates the recorded recovery needs a fresh acknowledgement and review.
  const closed: { id: string; alarm: string; recovered: string }[] = await db.query(
    `SELECT id, data->'trade'->>'alarm' AS alarm, data->'trade'->>'recovered' AS recovered
     FROM r1_documents WHERE kind='t.handle' AND stage='CLOSED' AND data->'trade'->>'sensor'=$1
     ORDER BY changed_at,id`,
    [s.id],
  );
  const byId = new Map(closed.map((row) => [row.alarm, row]));
  for (const alarm of view.alarms) {
    let previous = byId.get(alarm.id);
    while (previous && previous.recovered !== alarm.recovered) {
      alarm.id = hash(JSON.stringify([alarm.id, previous.id]));
      previous = byId.get(alarm.id);
    }
  }
  return {
    ...view,
    sampleTimes: rows.filter((r) => r.quality === 'VALID').map((r) => +r.sample),
    invalid: rows.filter((r) => r.quality !== 'VALID').map((r) => ({ at: r.sample, quality: r.quality })),
    count: rows.filter((r) => r.quality === 'VALID').length,
  };
};
function allowed(c: Catalog, a: Actor, s: Item, role: 'monitor' | 'alarmReview' | 'telemetry') {
  const house = c.index.get(s.data.house);
  return !!house && c.can(a, 'read', s) && c.can(a, 'read', house) && c.can(a, role, house);
}
async function reminders(db: Db, c: Catalog, s: Item, alarms: Alert[], now: number) {
  if (!alarms.length || Date.parse(s.data.mute) > now || now >= Date.parse(s.data.untilAt)) return;
  const users: Actor[] = await db.query(
    `SELECT id,person,office FROM r0_users u WHERE office='MEMBER' AND status='ACTIVE' AND ${employed}`,
  );
  const handled = await db.query(
    "SELECT data->'trade'->>'alarm' AS id,stage FROM r1_documents WHERE kind='t.handle' AND anchor=$1",
    [s.data.house],
  );
  for (const r of alarms) {
    if (r.recovered || handled.some((h: { id: string }) => h.id === r.id)) continue;
    const overdue = now - Date.parse(r.at) >= Number(s.data.escalate) * 60000;
    for (const user of users) {
      if (allowed(c, user, s, 'monitor'))
        await notify(db, user.id, 'alert-' + r.id, '有待确认的环境异常，请按当前权限查看');
      if (overdue && allowed(c, user, s, 'alarmReview'))
        await notify(db, user.id, 'escalate-' + r.id, '环境预警超时未确认，请复核');
    }
  }
}
export async function monitorTick(db: Db, c: Catalog) {
  if (!(await trialEnabled(db, '36'))) return;
  const now: Date = (await db.query('SELECT clock_timestamp() AS t'))[0].t;
  for (const s of c.items.filter((r) => r.kind === 'sensor' && c.active(r))) {
    await reminders(db, c, s, (await observe(db, s, +now)).alarms, +now);
  }
}
export async function monitorBoard(x: Operations, on: boolean) {
  const { a, c, b, db } = x,
    company = uuid(b.company);
  const cards = [];
  const cutoff = on
    ? +x.now
    : +(
        await db.query(
          `SELECT max(happened) AS stopped FROM r0_events WHERE actor='install' AND
      ((verb='trial-disable' AND target IN ('36','all')) OR verb='trial-fence') AND outcome='OK'`,
        )
      )[0].stopped;
  ensure(cutoff > 0 && cutoff <= +x.now, '监测停用时间无法核实', 403);
  for (const s of c.items.filter((p) => p.kind === 'sensor' && p.company === company)) {
    const canCollect = on && c.active(s) && allowed(c, a, s, 'telemetry');
    const [lease] = canCollect
      ? await db.query(
          `SELECT d.id,d.version,d.stage,d.code,d.kind FROM r1_documents d
       JOIN r3_lease l ON l.id=d.id WHERE l.binding=$1 AND l.owner_id=$2 AND l.until_at>clock_timestamp()
       AND d.stage='OPEN' AND l.id=(SELECT id FROM r3_lease WHERE binding=$1 ORDER BY issued DESC,id DESC LIMIT 1)
       AND l.issued > coalesce((SELECT max(happened) FROM r0_events WHERE actor='install'
         AND verb IN ('trial-enable','trial-disable') AND target IN ('36','all')), '-infinity'::timestamptz)`,
          [s.id, a.id],
        )
      : [];
    const permissions = {
      canCollect,
      lease,
      canHandle: on && allowed(c, a, s, 'monitor'),
      canClose: on && allowed(c, a, s, 'alarmReview'),
    };
    if (!(['monitor', 'alarmReview'] as const).some((r) => allowed(c, a, s, r))) {
      if (canCollect)
        cards.push({
          id: s.id,
          ...permissions,
          house: s.data.house,
          state: '仅采集',
          muted: false,
          alarms: [],
          hourly: [],
          invalid: [],
          value: null,
          last: null,
        });
      continue;
    }
    const { sampleTimes, ...view } = await observe(db, s, cutoff);
    if (!on && !view.count && !view.invalid.length) continue;
    const hourly = await db.query(
      'SELECT hour,binding_version,samples,minimum,maximum,average FROM r3_hourly WHERE binding=$1 ORDER BY hour DESC LIMIT 168',
      [s.id],
    );
    // Complete UTC hours without a valid event must remain visible. Exclude future slots.
    const begin = Date.parse(s.data.since),
      finish = Math.min(cutoff, Date.parse(s.data.untilAt)),
      step = Number(s.data.period) * 60000;
    // Attribute each valid reading to one interval anchored at the binding start.
    // A late or duplicate event may change the raw statistics, never the number of covered slots.
    const occupied = new Map<number, Set<number>>();
    for (const time of sampleTimes) {
      if (time < begin || time >= finish) continue;
      const slot = Math.floor((time - begin) / step);
      const hour = Math.floor((begin + slot * step) / 3600000) * 3600000;
      const seen = occupied.get(hour) ?? new Set<number>();
      seen.add(slot);
      occupied.set(hour, seen);
    }
    const timeline = [];
    for (
      let start = Math.floor((finish - 1) / 3600000) * 3600000;
      start + 3600000 > begin && timeline.length < 168;
      start -= 3600000
    ) {
      const r = hourly.find((v: { hour: Date }) => +v.hour === start);
      const expected =
        Math.ceil((Math.min(finish, start + 3600000) - begin) / step) -
        Math.max(0, Math.ceil((start - begin) / step));
      const samples = r?.samples ?? 0,
        covered = occupied.get(start)?.size ?? 0;
      timeline.push({
        hour: new Date(start),
        minimum: null,
        maximum: null,
        average: null,
        ...r,
        samples,
        expected,
        covered,
        missing: Math.max(0, expected - covered),
      });
    }
    const alarms = view.alarms.map((r) => {
      const acts = x.docs.filter(
        (d) => d.kind === 't.handle' && meta(d).sensor === s.id && meta(d).alarm === r.id,
      );
      return {
        ...r,
        stage: acts.some((d) => d.stage === 'CLOSED')
          ? 'CLOSED'
          : acts.some((d) => d.stage === 'HANDLED')
            ? 'HANDLED'
            : acts.length
              ? 'ACK'
              : 'OPEN',
        notes: acts.map((d) => ({ code: d.code, proof: d.data.proof, at: d.changed_at })),
      };
    });
    cards.push({
      id: s.id,
      house: s.data.house,
      ...view,
      alarms,
      ...permissions,
      history: !on,
      muted: Date.parse(s.data.mute) > cutoff,
      hourly: timeline,
    });
  }
  ensure(on || cards.length, '未启用或没有获授权的历史读数', 403);
  return { cards, enabled: on };
}
export async function monitor(x: Operations) {
  const { b, a, c, db } = x,
    task = field(b.task, '环境操作');
  ensure(await trialEnabled(db, '36'), '监测未启用', 403);
  const sensor = x.item(b.sensor, 'sensor'),
    house = x.item(sensor.data.house, 'house', sensor.company);
  ensure(!b.company || b.company === sensor.company, '设备不在当前公司', 403);
  const role =
    task === 'ack' || task === 'handle' ? 'monitor' : task === 'closeAlert' ? 'alarmReview' : 'telemetry';
  ensure(allowed(c, a, sensor, role), '无场舍或设备授权', 403);
  const base = { module: '36', sensor: sensor.id };
  if (task === 'lease') {
    const lease = await x.create('t.sensorBatch', 'OPEN', house, { trade: base });
    await db.query(
      "INSERT INTO r3_lease(id,binding,owner_id,until_at) VALUES($1,$2,$3,clock_timestamp()+interval '60 seconds')",
      [lease.id, sensor.id, a.id],
    );
    return lease;
  }
  if (task === 'ingest') {
    const d = x.current('t.sensorBatch', 'OPEN');
    ensure(d.author === a.id && meta(d).sensor === sensor.id, '采集任务归属错误', 403);
    const active = async () =>
      ensure(
        (
          await db.query(
            `SELECT 1 FROM r3_lease WHERE id=$1 AND owner_id=$2 AND binding=$3 AND until_at>clock_timestamp()
    AND issued > coalesce((SELECT max(happened) FROM r0_events WHERE actor='install'
      AND verb IN ('trial-enable','trial-disable') AND target IN ('36','all')), '-infinity'::timestamptz)
    AND id=(SELECT id FROM r3_lease WHERE binding=$3 ORDER BY issued DESC,id DESC LIMIT 1)`,
            [d.id, a.id, sensor.id],
          )
        ).length,
        '采集租约已失效',
      );
    await active();
    const source = b.source as Record<string, unknown> | undefined;
    ensure(
      source && ['vendor', 'device', 'channel'].every((k) => source[k] === sensor.data[k]),
      '采集来源必须与设备及通道一致',
      403,
    );
    const rows = b.samples;
    ensure(Array.isArray(rows) && rows.length > 0 && rows.length <= 288, '每批限 1 至 288 条样本', 400);
    const key = stream(sensor);
    let added = 0,
      invalid = 0;
    const changed = new Set<Item>();
    for (const row of rows) {
      ensure(row && typeof row === 'object', '样本格式非法', 400);
      const id = field(row.event, '设备原事件'),
        at = instant(row.at),
        time = Date.parse(at),
        raw = field(row.value, '原值'),
        unit = field(row.unit, '单位');
      ensure(/^-?\d{1,10}(\.\d{1,6})?$/.test(raw), '采样值必须是十进制数', 400);
      const rev = units(row.revision ?? 1);
      const target = c.items.find(
        (i) =>
          i.kind === 'sensor' &&
          stream(i) === key &&
          Date.parse(i.data.since) <= time &&
          Date.parse(i.data.untilAt) > time,
      );
      const owner = target || sensor;
      ensure(allowed(c, a, owner, 'telemetry') && c.active(owner), '历史绑定未授权或未启用', 403);
      const rule = owner.data;
      const fault = row.fault === true;
      const payload = { at, raw, unit, fault, conversion: 'identity-v1' };
      const quality = !target
        ? 'UNBOUND'
        : time > +x.now || (+x.now - time > 86400000 && rev === 1)
          ? 'CLOCK'
          : unit !== rule.measure
            ? 'UNIT'
            : fault
              ? 'FAULT'
              : +raw < +rule.floor || +raw > +rule.ceiling
                ? 'RANGE'
                : 'VALID';
      const [prior] = await db.query(
        'SELECT event_key,revision,payload,binding FROM r3_latest WHERE stream=$1 AND event_key=$2',
        [key, id],
      );
      if (prior) {
        ensure(prior.binding === owner.id, '修订不得改变绑定');
        if (rev === prior.revision) {
          ensure(
            Object.entries(payload).every(([k, val]) => prior.payload[k] === val),
            '相同事件内容冲突',
          );
          continue;
        }
      }
      ensure(rev === (prior?.revision || 0) + 1, '样本修订号不连续');
      if (rev > 1) {
        x.right(x.item(owner.data.house, 'house', owner.company), 'alarmReview');
        field(b.proof, '修订依据');
      }
      await db.query(
        `INSERT INTO r3_readings(stream,event_key,revision,binding,binding_version,sample,batch,payload,reading,quality)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [key, id, rev, owner.id, owner.version, at, d.id, payload, raw, quality],
      );
      changed.add(owner);
      added++;
      if (quality !== 'VALID') invalid++;
    }
    for (const owner of changed)
      await reminders(db, c, owner, (await observe(db, owner, +x.now)).alarms, +x.now);
    await active();
    return x.change(d, 'POSTED', {
      proof: field(b.proof, '采集或修订依据'),
      trade: {
        ...base,
        added: String(added),
        duplicates: String(rows.length - added),
        invalid: String(invalid),
      },
    });
  }
  const id = field(b.alarm, '预警'),
    proof = field(b.proof, '处置记录');
  const target = (await observe(db, sensor, +x.now)).alarms.find((r) => r.id === id);
  ensure(target, '读数已修订，请刷新');
  const actions = x.docs.filter((d) => d.kind === 't.handle' && meta(d).alarm === id);
  const handle = actions.find((d) => d.stage === 'HANDLED');
  if (task === 'ack') ensure(!actions.length, '预警已确认');
  else if (task === 'handle') ensure(!handle && actions.some((d) => d.stage === 'ACK'), '请先确认预警');
  else {
    ensure(
      task === 'closeAlert' && handle && target.recovered && !actions.some((d) => d.stage === 'CLOSED'),
      '需先处置并恢复，禁止重复关单',
    );
    x.independent(a.id, handle.author);
  }
  return x.create('t.handle', task === 'ack' ? 'ACK' : task === 'handle' ? 'HANDLED' : 'CLOSED', house, {
    trade: { ...base, alarm: id, recovered: target.recovered },
    proof,
  });
}
