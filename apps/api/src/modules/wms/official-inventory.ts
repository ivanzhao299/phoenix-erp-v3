import { ConflictException } from '@nestjs/common';

export type InventoryQueryable = { query(sql: string, args?: unknown[]): Promise<any> };

/** Same database predicate for lists, FIFO, valuation, exports and direct-batch operations. */
export function officialInventoryPredicate(alias = 'b'): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(alias)) throw new Error('Invalid SQL batch alias');
  return `official_inventory_allows(${alias}.batch_no,${alias}.company_code,${alias}.warehouse_code,`
    + `${alias}.product_code,${alias}.sku_code,${alias}.material_code)`;
}

export function officialInventoryWritablePredicate(alias = 'b'): string {
  return officialInventoryPredicate(alias).replace('official_inventory_allows(', 'official_inventory_writable(');
}

/** Legacy zero is a placeholder unless the same company's qualification confirms it. */
export function officialInventoryCostKnownPredicate(alias = 'b'): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(alias)) throw new Error('Invalid SQL batch alias');
  return `(${alias}.unit_cost IS NOT NULL
    AND (${alias}.unit_cost > 0 AND ${alias}.unit_cost < 'Infinity'::numeric OR
      ${alias}.unit_cost = 0 AND EXISTS (
        SELECT 1 FROM production_batch_qualifications zero_q
        WHERE zero_q.batch_no=${alias}.batch_no AND zero_q.company_code=to_jsonb(${alias})->>'company_code'
          AND zero_q.disposition='QUALIFIED' AND zero_q.cost_status='CONFIRMED'))
    AND (COALESCE(to_jsonb(${alias})->>'source_type','') NOT IN ('TRANSFER','TRANSFER_DAMAGE') OR to_jsonb(${alias})->>'transfer_cost_currency' IS NOT NULL AND btrim(to_jsonb(${alias})->>'transfer_cost_currency')<>'')
    AND (COALESCE(to_jsonb(${alias})->>'source_type','') <> 'PACKAGING' OR EXISTS(
      SELECT 1 FROM production_batch_qualifications packaging_cost_q
      WHERE packaging_cost_q.batch_no=${alias}.batch_no AND packaging_cost_q.disposition='QUALIFIED'
        AND packaging_cost_q.cost_status='CONFIRMED'))
    AND NOT EXISTS(SELECT 1 FROM production_batch_qualifications cost_q JOIN production_cutover_scopes cost_scope ON cost_scope.id=cost_q.scope_id
    WHERE cost_q.batch_no=${alias}.batch_no AND cost_q.disposition='QUALIFIED' AND cost_q.cost_status='UNKNOWN'
      AND (official_inventory_qualification_controlled(cost_q.batch_no) OR cost_scope.state<>'DRAFT' OR to_jsonb(cost_q)->>'receipt_item_id' IS NOT NULL OR to_jsonb(cost_q)->>'opening_manifest_id' IS NOT NULL
        OR EXISTS(SELECT 1 FROM production_batch_roots cost_roots JOIN production_batch_qualifications cost_root ON cost_root.batch_no=cost_roots.root_batch_no
          JOIN production_cutover_scopes root_cost_scope ON root_cost_scope.id=cost_root.scope_id WHERE cost_roots.batch_no=cost_q.batch_no
            AND (root_cost_scope.state<>'DRAFT' OR to_jsonb(cost_root)->>'receipt_item_id' IS NOT NULL OR to_jsonb(cost_root)->>'opening_manifest_id' IS NOT NULL)))))`;
}

export function activeCurrency(column: string): string {
  if (!/^[a-z_]+(?:\.[a-z_]+)?$/.test(column)) throw new Error('Invalid currency column');
  return `(${column} ~ '^[A-Z]{3}$' AND EXISTS (SELECT 1 FROM sys_dict currency_dict
    WHERE currency_dict.dict_type='SYS_CURRENCY' AND currency_dict.dict_code=${column} AND currency_dict.status='ACTIVE'))`;
}

// Resolve the currency from a matching confirmed receipt, PO line and positive posting only.
export function inventoryPriceEvidence(alias: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(alias)) throw new Error('Invalid SQL batch alias');
  return `LEFT JOIN LATERAL (
    SELECT CASE WHEN count(*)=1 THEN min(NULLIF(btrim(po.currency_code),'')) END AS currency
      FROM prc2_receipts receipt JOIN prc2_receipt_items ri ON ri.receipt_id=receipt.id
      JOIN prc2_order_items pi ON pi.id=ri.po_item_id AND pi.po_id=receipt.po_id
      JOIN prc2_purchase_orders po ON po.id=receipt.po_id
      WHERE ${alias}.source_type='PURCHASE' AND receipt.receipt_no=to_jsonb(${alias})->>'source_no' AND receipt.status='CONFIRMED'
        AND ${activeCurrency('po.currency_code')} AND pi.item_code=ri.item_code AND (NULLIF(pi.unit,'') IS NULL OR pi.unit=ri.unit)
        AND btrim(${alias}.company_code) NOT IN ('','ALL')
        AND receipt.company_code=${alias}.company_code AND po.company_code=${alias}.company_code
        AND receipt.warehouse_code=${alias}.warehouse_code
        AND ri.item_code=COALESCE(${alias}.sku_code,${alias}.material_code,${alias}.product_code) AND ri.unit=${alias}.unit
        AND ri.actual_qty>0 AND pi.unit_price=${alias}.unit_cost
        AND (SELECT count(*)=1 AND bool_and((proof.ref_no=receipt.receipt_no
          AND proof.company_code=${alias}.company_code AND proof.warehouse_code=${alias}.warehouse_code
          AND proof.qty_change=ri.actual_qty) IS TRUE)
          FROM inv_ledger proof WHERE proof.batch_no=${alias}.batch_no AND proof.change_type='PURCHASE_INBOUND')
  ) valuation_proof ON true`;
}

export function inventoryCurrency(alias: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(alias)) throw new Error('Invalid SQL batch alias');
  return `CASE WHEN ${alias}.source_type='PURCHASE' THEN valuation_proof.currency
    WHEN ${alias}.source_type IN ('TRANSFER','TRANSFER_DAMAGE') THEN
      (SELECT min(d.dict_code) FROM sys_dict d WHERE d.dict_type='SYS_CURRENCY' AND d.status='ACTIVE'
        AND d.dict_code ~ '^[A-Z]{3}$' AND d.dict_code=to_jsonb(${alias})->>'transfer_cost_currency')
    END`;
}

// Ordinary WMS entry preserves the price, but carries no independently verified currency.
export function inventoryValueKnown(alias: string): string {
  return `(${officialInventoryCostKnownPredicate(alias)}
    AND (${alias}.unit_cost=0 OR (${inventoryCurrency(alias)}) IS NOT NULL))`;
}

export function inventoryValuationKey(alias: string): string {
  return `CASE WHEN ${alias}.unit_cost>0 AND (${inventoryCurrency(alias)}) IS NOT NULL
    THEN jsonb_build_array('currency',${inventoryCurrency(alias)})::text END`;
}

/** Never present incomplete qualified inventory as a fully valued zero-cost total. */
export function officialInventoryCostAggregate(alias='inv_batches'):string {
  const known=inventoryValueKnown(alias);
  return `CASE WHEN COUNT(*) FILTER(WHERE ${alias}.qty>0 AND NOT ${known})>0 OR COUNT(DISTINCT ${inventoryValuationKey(alias)})
      FILTER (WHERE ${alias}.qty>0 AND ${alias}.unit_cost>0)>1 THEN NULL
    ELSE COALESCE(SUM(${alias}.qty*${alias}.unit_cost),0) END::text AS value,
    MIN(${inventoryValuationKey(alias)}) FILTER (WHERE ${alias}.qty>0 AND ${alias}.unit_cost>0) AS valuation_key,
    COUNT(*) FILTER(WHERE ${alias}.qty>0 AND NOT ${known})::int AS cost_pending_batches,
    COALESCE(SUM(${alias}.qty) FILTER(WHERE ${alias}.qty>0 AND NOT ${known}),0)::text AS cost_pending_quantity`;
}

/** Caller retains its normal company/warehouse authorization and transaction/lock order. */
export async function assertOfficialInventoryBatches(db: InventoryQueryable, batchNos: string[], operation = true): Promise<void> {
  const nos = [...new Set(batchNos.filter(Boolean))].sort();
  if (!nos.length) return;
  if (operation) await db.query('SELECT batch_no FROM inv_batches WHERE batch_no=ANY($1::text[]) ORDER BY batch_no FOR SHARE',[nos]);
  const rejected = await db.query(`SELECT b.batch_no FROM inv_batches b
    WHERE b.batch_no=ANY($1::text[]) AND NOT (${operation ? officialInventoryWritablePredicate('b') : officialInventoryPredicate('b')}) LIMIT 1`, [nos]);
  if (rejected.length) throw new ConflictException({ code: 'OFFICIAL_INVENTORY_SOURCE_REJECTED',
    message: '测试期或来源待核实的批次不能参与正式业务，请查询历史资料或联系交接负责人', batchNo: rejected[0].batch_no });
}

/** Keep missing-batch historical ledger facts; hide only a batch with a rejected qualification. */
export function officialLedgerPredicate(alias = 'inv_ledger'): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(alias)) throw new Error('Invalid SQL ledger alias');
  return `NOT EXISTS(SELECT 1 FROM inv_batches official_batch WHERE official_batch.batch_no=${alias}.batch_no AND NOT (${officialInventoryPredicate('official_batch')}))`;
}
