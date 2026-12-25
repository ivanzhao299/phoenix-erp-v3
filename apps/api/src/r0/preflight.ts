import { Item } from './core';
import { Action } from './catalog';
import { Doc, Operations, calendar, plus } from './operations-store';

type DailyRun = { warehouse: string; mode: string; day: string; digest: string; at_time: Date };
type Evidence = Pick<Doc, 'anchor' | 'author' | 'kind' | 'stage' | 'data'>;

function independent(d: Evidence, people: ReadonlyMap<string, string>) {
  const maker = people.get(d.author);
  const reviewer = d.data.reviewer && people.get(d.data.reviewer);
  return !!maker && !!reviewer && maker !== reviewer;
}
function reviewedOpening(scope: Evidence[], people: ReadonlyMap<string, string>) {
  const openings = scope.filter(d => d.kind === 'opening' && d.stage === 'POSTED');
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
  const scope = docs.filter(d => d.anchor === warehouse);
  const start = reviewedOpening(scope, signers);
  if (!start?.data.day) return 0;
  const openingDay = start.data.day;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(openingDay) || !Number.isFinite(Date.parse(openingDay)) ||
    plus(openingDay, 0) !== openingDay) return 0;
  return [-1, -2, -3].filter(offset => {
    const day = plus(today, offset);
    if (day <= openingDay) return false;
    const receipts = runs.filter(r => r.warehouse === warehouse && r.day === day);
    const seals = scope.filter(d => d.kind === 'close' && d.data.day === day && d.stage === 'SEALED');
    if (receipts.length !== 1 || seals.length !== 1 || !independent(seals[0], signers)) return false;
    const r = receipts[0];
    return r.mode === 'TIMER' && /^[0-9a-f]{64}$/.test(r.digest) && seals[0].data.digest === r.digest &&
      r.at_time instanceof Date && Number.isFinite(r.at_time.getTime()) &&
      inventoryDay(r.at_time) === plus(day, 1) &&
      inventoryDay(new Date(r.at_time.getTime() - 120000)) === day;
  }).length;
}

// The checklist may be shown only when every contributing house, SKU and position is visible.
export function preflight(
  x: Operations,
  w: Item,
  runs: DailyRun[],
  signers: ReadonlyMap<string, string>,
) {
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
  if (![...houses, ...positions, ...skus, ...rules].every(visible)) return;
  const people = (r: Item, k: Action) =>
    x.users
      .filter((u) => u.office === 'MEMBER' && c.can(u, 'read', r) && c.can(u, k, r))
      .map((u) => u.person);
  const separate = (groups: string[][], taken: string[] = []): boolean =>
    !groups.length ||
    groups[0].some((id) => !taken.includes(id) && separate(groups.slice(1), [...taken, id]));
  const active = houses.filter((h) =>
    x.docs.some((d) => d.kind === 'flock' && d.anchor === h.id && d.stage === 'ACTIVE'),
  );
  const scope = x.docs.filter((d) => d.anchor === w.id);
  const today = calendar(c, w, x.now).inventory;
  const realDays = admissionDays(w.id, today, scope, runs, time => calendar(c, w, time).inventory, signers);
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
        positions.some((loc) => {
          const actors = (key: Action) => people(w, key).filter((p) => people(loc, key).includes(p));
          return (
            separate([actors('inspect'), actors('release')]) &&
            active.every((h) =>
              separate([
                actors('dispatch').filter((p) => people(h, 'dispatch').includes(p)),
                actors('receive').filter((p) => actors('post').includes(p)),
                actors('sign'),
              ]),
            )
          );
        }),
    },
    {
      name: '无未结交接、检验或冲销',
      ok: !scope.some(
        (d) =>
          ['handover', 'inspection', 'reversal'].includes(d.kind) &&
          (['PENDING', 'SENT', 'RECEIVED', 'SIGNED', 'FROZEN'].includes(d.stage) ||
            d.data.lines?.some((l) => l.extra !== l.returned)),
      ),
    },
  ];
  return { warehouse: w.id, checks, ready: checks.every((r) => r.ok) };
}
