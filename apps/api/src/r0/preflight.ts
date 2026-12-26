import { hash, Item } from './core';
import { Action, links } from './catalog';
import { Doc, Operations, calendar, plus } from './operations-store';

export type DailyRun = { warehouse: string; mode: string; day: string; digest: string; at_time: Date };
type Evidence = Pick<Doc, 'anchor' | 'author' | 'kind' | 'stage' | 'data'>;

function independent(d: Evidence, people: ReadonlyMap<string, string>) {
  const maker = people.get(d.author);
  const reviewer = d.data.reviewer && people.get(d.data.reviewer);
  return !!maker && !!reviewer && maker !== reviewer;
}
function reviewedOpening(scope: Evidence[], people: ReadonlyMap<string, string>) {
  const openings = scope.filter((d) => d.kind === 'opening' && d.stage === 'POSTED');
  const d = openings[0];
  return openings.length === 1 && independent(d, people) ? d : undefined;
}

// Mirrors the observer's day boundaries without assuming midnight or a fixed timezone.
// Opening day is partial, even when its own seal and timer are valid.
export function admissionDays(
  warehouse: string,
  today: string,
  docs: Evidence[],
  runs: DailyRun[],
  inventoryDay: (date: Date) => string,
  signers: ReadonlyMap<string, string>,
) {
  const scope = docs.filter((d) => d.anchor === warehouse);
  const start = reviewedOpening(scope, signers);
  if (!start?.data.day) return 0;
  const openingDay = start.data.day;
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(openingDay) ||
    !Number.isFinite(Date.parse(openingDay)) ||
    plus(openingDay, 0) !== openingDay
  )
    return 0;
  return [-1, -2, -3].filter((offset) => {
    const day = plus(today, offset);
    if (day <= openingDay) return false;
    const receipts = runs.filter((r) => r.warehouse === warehouse && r.day === day);
    const seals = scope.filter((d) => d.kind === 'close' && d.data.day === day && d.stage === 'SEALED');
    if (receipts.length !== 1 || seals.length !== 1 || !independent(seals[0], signers)) return false;
    const r = receipts[0];
    return (
      r.mode === 'TIMER' &&
      /^[0-9a-f]{64}$/.test(r.digest) &&
      seals[0].data.digest === r.digest &&
      r.at_time instanceof Date &&
      Number.isFinite(r.at_time.getTime()) &&
      inventoryDay(r.at_time) === plus(day, 1) &&
      inventoryDay(new Date(r.at_time.getTime() - 120000)) === day
    );
  }).length;
}

// The checklist may be shown only when every contributing house, SKU and position is visible.
export function preflight(x: Operations, w: Item, runs: DailyRun[], signers: ReadonlyMap<string, string>) {
  const { c, a } = x,
    at = x.now.getTime();
  if (!c.can(a, 'close', w) || !c.can(a, 'read', w)) return;
  const visible = (r: Item) => c.can(a, 'read', r);
  const records = c.items.filter((r) => r.company === w.company && c.active(r, at));
  const houses = records.filter(
    (r) => r.kind === 'house' && c.index.get(r.data.farm)?.data.station === w.data.station,
  );
  const positions = records.filter(
    (r) => r.kind === 'location' && c.contains(r, w.id) && c.index.get(r.data.zone)?.data.purpose === '待检',
  );
  const skus = records.filter(
    (r) =>
      r.kind === 'sku' &&
      r.data.use === '原料蛋' &&
      houses.some((h) => c.index.get(r.data.source)?.data.house === h.id),
  );
  const rules = records.filter((r) => r.kind === 'standard' && skus.some((s) => s.id === r.data.sku));
  const criteria = records.filter(
    (r) => r.kind === 'criterion' && rules.some((s) => s.id === r.data.standard),
  );
  if (![...houses, ...positions, ...skus, ...rules, ...criteria].every(visible)) return;
  // One account must hold all grants used by a single operation. Independence then uses people.
  const people = (rows: Item[], keys: Action[], reads: Item[], fileAt?: Item) =>
    x.users
      .filter(
        (u) =>
          u.office === 'MEMBER' &&
          rows.every((r) => c.can(u, 'read', r) && keys.every((k) => c.can(u, k, r))) &&
          reads.every((r) => c.can(u, 'read', r)) &&
          (!fileAt || c.can(u, 'attachment', fileAt)),
      )
      .map((u) => u.person);
  const separate = (groups: string[][], taken: string[] = []): boolean =>
    !groups.length ||
    groups[0].some((id) => !taken.includes(id) && separate(groups.slice(1), [...taken, id]));
  const active = houses.filter((h) =>
    x.docs.some((d) => d.kind === 'flock' && d.anchor === h.id && d.stage === 'ACTIVE'),
  );
  const scope = x.docs.filter((d) => d.anchor === w.id);
  const today = calendar(c, w, x.now).inventory;
  const realDays = admissionDays(w.id, today, scope, runs, (time) => calendar(c, w, time).inventory, signers);
  const checks = [
    { name: '最近三个完整库存日定时与封存一致（' + realDays + '/3）', ok: realDays === 3 },
    {
      name: '独立核准开仓',
      ok: !!reviewedOpening(scope, signers),
    },
    { name: '在养群和安全依据', ok: !!active.length && active.every((h) => c.safeHouses.has(h.id)) },
    { name: '原料仓与待检位', ok: w.data.purpose === '原料' && !!positions.length },
    {
      name: '舍群、来源和质检映射',
      ok:
        !!active.length &&
        active.every((h) =>
          skus.some(
            (s) => c.index.get(s.data.source)?.data.house === h.id && rules.some((r) => r.data.sku === s.id),
          ),
        ),
    },
    {
      name: '交接与质检分权',
      ok:
        !!active.length &&
        positions.some((loc) =>
          active.every((h) => {
            const source = skus.filter((s) => c.index.get(s.data.source)?.data.house === h.id);
            return (
              source.length > 0 &&
              source.every((sku) => {
                const rule = rules.find((r) => r.data.sku === sku.id);
                if (!rule) return false;
                const line = [sku, rule];
                const inspection = [...line, ...criteria.filter((r) => r.data.standard === rule.id)];
                return (
                  separate([
                    people([w, loc, h], ['dispatch'], line),
                    people([w, loc], ['receive', 'post'], line),
                    people([w, loc], ['sign'], line),
                  ]) &&
                  separate([
                    people([w, loc], ['inspect'], inspection, loc),
                    people([w, loc], ['release'], inspection),
                  ])
                );
              })
            );
          }),
        ),
    },
    {
      name: '无未结交接、检验或冲销',
      ok: !scope.some(
        (d) =>
          ['handover', 'inspection', 'ncr', 'reversal'].includes(d.kind) &&
          (['PENDING', 'SENT', 'RECEIVED', 'SIGNED', 'FROZEN', 'NCR_ASSIGNED', 'NCR_REVIEW'].includes(
            d.stage,
          ) ||
            d.data.lines?.some((l) => l.extra !== l.returned)),
      ),
    },
  ];
  // Bind the decision to source versions even when a replacement still passes all seven checks.
  const anchors = new Set([w.id, ...houses.map((h) => h.id)]);
  const related = [w, ...houses, ...positions, ...skus, ...rules, ...criteria];
  const grants = c.items.filter(
    (g) =>
      g.kind === 'grant' &&
      g.company === w.company &&
      (g.data.scope === '*' || related.some((r) => c.contains(r, g.data.scope))),
  );
  const members = new Set(grants.map((g) => g.data.member));
  const inputs = new Map<string, Item>();
  const include = (r?: Item) => {
    if (!r || inputs.has(r.id)) return;
    inputs.set(r.id, r);
    for (const id of links(r)) include(c.index.get(id));
  };
  for (const r of [...related, ...grants]) include(r);
  const docs = x.docs.filter(
    (d) =>
      anchors.has(d.anchor) &&
      ['opening', 'close', 'flock', 'handover', 'inspection', 'ncr', 'reversal'].includes(d.kind),
  );
  const rows = <T extends { id: string }>(items: T[]) =>
    items.slice().sort((l, r) => l.id.localeCompare(r.id));
  const evidence = JSON.stringify({
    schema: 1,
    warehouse: w.id,
    calendar: calendar(c, w, x.now),
    checks,
    references: rows([...inputs.values()]).map((r) => [r.id, r.version, r.state, c.active(r, at)]),
    actors: rows(x.users.filter((u) => members.has(u.id))).map((u) => [
      hash(u.id),
      hash(u.person),
      u.version,
    ]),
    documents: rows(docs).map((d) => [d.id, d.version, d.stage, d.data.digest]),
    timers: runs
      .filter((r) => r.warehouse === w.id)
      .sort((l, r) => l.day.localeCompare(r.day))
      .map((r) => [r.day, r.mode, r.at_time, r.digest]),
  });
  return {
    warehouse: w.id,
    day: today,
    evidence,
    digest: hash(evidence),
    checks,
    ready: checks.every((r) => r.ok),
  };
}
