import { Catalog } from './catalog';
import { Db, ensure, field, hash, Item } from './core';
import { Operations, calendar, plus, wholeInventory } from './operations-store';

async function totals(db: Db, w: Item, day: string) {
  const rows = await db.query(
    `SELECT l.id AS lot,l.origin->>'unit' AS unit,l.sku,l.origin->>'name' AS name,e.location,e.status,
 coalesce(sum(e.qty) FILTER(WHERE e.inventory<$2),0)::text AS opening,
 coalesce(sum(e.qty) FILTER(WHERE e.inventory=$2 AND e.qty>0),0)::text AS incoming,
 coalesce(sum(-e.qty) FILTER(WHERE e.inventory=$2 AND e.qty<0),0)::text AS outgoing,
 sum(e.qty)::text AS closing,max(e.seq)::text AS last,
 bool_and(s.doc IS NOT NULL AND r.uid IS NOT NULL) AS receipted
 FROM inv_ledger e JOIN r1_lots l ON e.lot=l.id
 LEFT JOIN r1_steps s ON s.doc=e.doc AND s.version=e.version
 LEFT JOIN r0_receipts r ON r.uid=e.actor AND r.idem=e.intent
 WHERE l.warehouse=$1 AND e.inventory<=$2
 GROUP BY l.id,e.location,e.status ORDER BY l.id,e.location,e.status`,
    [w.id, day],
  );
  const [bridge] = await db.query(
    `SELECT coalesce(sum(e.qty) FILTER(WHERE l.production<e.inventory AND e.doc=l.doc AND e.qty>0 AND EXISTS(SELECT 1 FROM r1_documents h WHERE h.id=e.doc AND h.kind='handover')),0)::text AS other_day,
 coalesce(sum(e.qty),0)::text AS net FROM inv_ledger e JOIN r1_lots l ON e.lot=l.id
 WHERE l.warehouse=$1 AND e.inventory=$2 AND l.origin->>'unit'='枚'`,
    [w.id, day],
  );
  let closing = 0;
  const byUnit: Record<string, number> = {};
  for (const row of rows) {
    ensure(
      row.receipted &&
        BigInt(row.closing) >= 0n &&
        BigInt(row.opening) + BigInt(row.incoming) - BigInt(row.outgoing) === BigInt(row.closing),
      '缺少回执、负量或日结不平',
    );
    byUnit[row.unit] = (byUnit[row.unit] || 0) + Number(row.closing);
    if (row.unit === '枚') closing += Number(row.closing);
  }
  const pending = await db.query(
    `SELECT d.code,d.stage,d.author,
   coalesce(sum((l->>'extra')::int-(l->>'returned')::int),0)::text AS custody
   FROM r1_documents d LEFT JOIN LATERAL jsonb_array_elements(d.data->'lines') l ON true
   WHERE d.anchor=$1 AND ((d.kind='handover' AND d.stage NOT IN ('REJECTED','REVERSED'))
     OR (d.kind='inspection' AND d.stage='PENDING'))
   GROUP BY d.id HAVING d.stage<>'POSTED' OR sum((l->>'extra')::int-(l->>'returned')::int)>0 ORDER BY d.code`,
    [w.id],
  );
  const [missing] = await db.query(
    `SELECT 1 FROM r1_lots l LEFT JOIN r1_documents d ON l.doc=d.id
   LEFT JOIN r1_documents r ON r.id::text=l.origin->>'report' AND r.kind='report' AND r.stage='CONFIRMED'
   WHERE l.warehouse=$1 AND (d.id IS NULL OR d.stage NOT IN ('POSTED','REVERSED') OR (d.kind='handover' AND r.id IS NULL)
    OR NOT EXISTS(SELECT 1 FROM inv_ledger e WHERE e.lot=l.id AND e.doc=l.doc AND e.qty=l.qty)) LIMIT 1`,
    [w.id],
  );
  ensure(!missing, '来源单或入库流水缺失');
  const summary = { day, warehouse: w.code, rows, closing, byUnit, pending, ...bridge };
  return { day, summary, digest: hash(JSON.stringify(summary)) };
}
export async function daily(x: Operations) {
  const seal = x.b.op === 'seal',
    d = seal ? x.current('close', 'PENDING') : null;
  const w = x.item(d?.anchor || x.b.warehouse, 'warehouse');
  x.right(w, 'close');
  ensure(wholeInventory(x.c, x.a, w), '日结需要全仓品目和库位权限', 403);
  const positions = x.c.items.filter((p) => p.kind === 'location' && x.c.contains(p, w.id));
  for (const p of positions) x.right(p, 'close');
  const day = field(d?.data.day || x.b.day, '库存日');
  const opened = x.docs.find((t) => t.anchor === w.id && t.kind === 'opening' && t.stage === 'POSTED');
  ensure(opened && day < calendar(x.c, w, x.now).inventory, '需要已核准期初及完整库存日');
  const previous = x.docs
    .filter((t) => t.kind === 'close' && t.anchor === w.id && t.stage === 'SEALED')
    .map((t) => t.data.day!)
    .sort()
    .pop();
  ensure(day === (previous ? plus(previous, 1) : opened.data.day), '请按库存日连续封存');
  const data = await totals(x.db, w, day);
  if (!d) return x.create('close', 'PENDING', w, data);
  x.independent(x.a.id, d.author);
  x.right(w, 'close', x.user(d.author));
  ensure(wholeInventory(x.c, x.user(d.author), w), '经办人品目或库位授权已变更', 403);
  for (const p of positions) x.right(p, 'close', x.user(d.author));
  ensure(data.digest === d.data.digest, '预览已变化，请重新生成');
  return x.change(d, 'SEALED', { reviewer: x.a.id, proof: field(x.b.reason, '封存依据') });
}
export function runMode(trigger: 'STARTUP' | 'INTERVAL', onTime: boolean, simulated: boolean) {
  if (simulated) return 'SIMULATION';
  return trigger === 'INTERVAL' && onTime ? 'TIMER' : 'CATCHUP';
}
export async function scheduled(
  db: Db,
  c: Catalog,
  simulation?: Date,
  trigger: 'STARTUP' | 'INTERVAL' = 'STARTUP',
) {
  const time: Date = simulation ?? (await db.query('SELECT clock_timestamp() AS t'))[0].t;
  const opened = await db.query(
    "SELECT anchor,data->>'day' AS start FROM r1_documents WHERE kind='opening' AND stage='POSTED'",
  );
  for (const row of opened) {
    const w = c.index.get(row.anchor);
    if (!w || !c.active(w)) continue;
    const now = calendar(c, w, time),
      yesterday = plus(now.inventory, -1);
    const [prev] = await db.query('SELECT max(day)::text AS last FROM r1_runs WHERE warehouse=$1', [w.id]);
    let day = prev.last ? plus(prev.last, 1) : row.start;
    for (let i = 0; i < 31 && day <= yesterday; i++, day = plus(day, 1)) {
      const onTime =
        day === yesterday && calendar(c, w, new Date(time.getTime() - 120000)).inventory === yesterday;
      await db.query(
        // now() is the transaction start, before the advisory lock and totals. Sample once at insertion.
        `WITH tick AS MATERIALIZED (SELECT clock_timestamp() AS instant)
         INSERT INTO r1_runs(warehouse,day,result,mode,at_time)
         SELECT $1,$2::date,$3,CASE WHEN $4::text='TIMER' AND NOT (
           (instant AT TIME ZONE $5::text) >= $2::date + 1 AND
           (instant AT TIME ZONE $5::text) < $2::date + 1 + interval '2 minutes'
         ) THEN 'CATCHUP' ELSE $4::text END,instant FROM tick ON CONFLICT DO NOTHING`,
        [w.id, day, await totals(db, w, day), runMode(trigger, onTime, !!simulation), now.timezone],
      );
    }
  }
}
