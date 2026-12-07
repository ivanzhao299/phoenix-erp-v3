import type { EntityManager } from 'typeorm';
import { EGG_TEST_CASE } from './egg-test-case-manifest';

// Current business-write paths independently verified by the protected preflight.
const references = [
  ['sal_order_item_batch_allocations', 'batch_no', 'batch'],
  ['store_sale_allocations', 'batch_no', 'batch'],
  ['sal_order_items', 'allocated_batch_no', 'comma_list'],
  ['pos_sale_items', 'batch_no', 'batch'],
  ['sal_store_sale_items', 'batch_no', 'batch'],
  ['wms_inbound_items', 'batch_no', 'batch'],
  ['wms_outbound', 'batch_no', 'batch'],
  ['wms_outbound_items', 'batch_no', 'batch'],
  ['wms_transfer', 'batch_no', 'batch'],
  ['wms_stocktake', 'batch_no', 'batch'],
  ['wms_stocktake', 'item', 'batch'],
  ['wms_transfer_items', 'source_batch_no', 'batch'],
  ['wms_transfer_items', 'target_batch_no', 'batch'],
  ['wms_transfer_items', 'damaged_batch_no', 'batch'],
  ['wms_defect_dispositions', 'batch_no', 'batch'],
  ['wms_defect_dispositions', 'target_batch_no', 'batch'],
  ['production_batch_qualifications', 'batch_no', 'qualification'],
  ['production_batch_roots', 'batch_no', 'batch'],
  ['production_batch_roots', 'root_batch_no', 'batch'],
  ['production_batch_derivation_parents', 'batch_no', 'batch'],
  ['production_batch_derivation_parents', 'parent_batch_no', 'batch'],
  ['production_batch_raw_roots', 'batch_no', 'batch'],
  ['production_conversion_inventory_debits', 'parent_batch_no', 'batch'],
  ['production_conversion_inputs', 'parent_batch_no', 'batch'],
  ['production_conversion_outputs', 'batch_no', 'batch'],
  ['production_conversion_return_receipts', 'source_batch_no', 'batch'],
  ['production_conversion_return_receipts', 'batch_no', 'batch'],
  ['production_inbound_lines', 'batch_no', 'formal_receipt'],
  ['brd_egg_derived_origins', 'batch_no', 'batch'],
  ['brd_egg_derived_origins', 'parent_batch_no', 'batch'],
  ['inv_flock_source_links', 'origin_batch_no', 'descendant'],
  ['qa_non_conformance', 'batch_no', 'batch'],
  ['qa_product_inspections', 'batch_no', 'batch'],
  ['qa_inspections', 'items_json', 'json'],
  ['qa_inspections', 'fail_items_json', 'json'],
  ['qa_inspections', 'items_json', 'json_validity'],
  ['qa_inspections', 'fail_items_json', 'json_validity'],
  ['lbl_records', 'batch_no', 'batch'],
  ['pkg_tasks', 'batch_no', 'batch'],
  ['pkg_exceptions', 'batch_no', 'batch'],
  ['pkg_source_batches', 'batch_code', 'source'],
  ['pkg_source_batches', 'source_inbound_no', 'source'],
  ['brd_medication_records', 'inventory_batch_no', 'batch'],
  ['brd_medication_records', 'batch_no', 'batch'],
  ['brd_medication_issue_lines', 'inventory_batch_no', 'batch'],
  ['brd_vaccinations', 'inventory_batch_no', 'batch'],
  ['brd_vaccinations', 'batch_no', 'batch'],
  ['brd_vaccination_issue_lines', 'inventory_batch_no', 'batch'],
  ['wms_stock_balance', 'batch_no', 'batch'],
  ['wms_stock_ledger', 'batch_no', 'batch'],
  ['chanjet_voucher_drafts', 'source_biz_id', 'source'],
  ['chanjet_voucher_drafts', 'source_biz_id', 'numeric_ledger'],
  ['chanjet_voucher_drafts', 'voucher_lines', 'json_source'],
  ['chanjet_voucher_drafts', 'raw_data', 'json_source'],
  ['chanjet_writeback_outbox', 'draft_id', 'outbox'],
] as const;

const tables = [...new Set(references.map(([table]) => table))].sort();
const sqlIdentifier = (identifier: string) => `"${identifier}"`;

/** Serialize references against inserts and updates for the short case transaction. */
export async function lockEggTestCaseReferences(manager: EntityManager, additionalTables: readonly string[] = []): Promise<void> {
  const names = [...tables, 'inv_batches', 'inv_ledger', 'sys_audit_log',
    'brd_egg_temp_origins', 'brd_daily_logs', 'brd_flock_occupancies',
    'brd_medication_records', 'inv_flock_source_links', ...additionalTables].filter((name, index, all) => all.indexOf(name) === index);
  if (names.some(name => !/^[a-z][a-z0-9_]*$/.test(name))) throw new Error('EGG_TEST_CASE_REFERENCE_TABLE');
  await manager.query(`LOCK TABLE ${names.sort().map(sqlIdentifier).join(', ')} IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
}

/** Match the active paths covered by production preflight. Missing schema stops apply. */
export async function assertEggTestCaseReferencesClear(manager: EntityManager, scope: {
  batchNos: readonly string[];
  correctionReference: string;
  reviewedOutbound?: string;
} = {
  batchNos: EGG_TEST_CASE.batches.map(batch => batch.batchNo),
  correctionReference: EGG_TEST_CASE.reference,
  reviewedOutbound: EGG_TEST_CASE.outboundNo,
}): Promise<void> {
  const { batchNos, correctionReference, reviewedOutbound } = scope;
  const columns = await manager.query(
    `SELECT c.relname AS relation, a.attname AS column FROM pg_class c
      JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
      WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','p') AND c.relname=ANY($1)`, [tables],
  ) as Array<{ relation: string; column: string }>;
  const present = new Set(columns.map(row => `${row.relation}.${row.column}`));
  const sources = await manager.query(
    `SELECT ARRAY(SELECT DISTINCT key FROM (
      SELECT unnest($1::text[]) AS key
      UNION SELECT source_no FROM inv_batches WHERE batch_no=ANY($1)
      UNION SELECT ref_no FROM inv_ledger WHERE btrim(batch_no)=ANY($1) AND change_type='TEMP_PRODUCTION_INBOUND'
    ) keys WHERE nullif(btrim(key),'') IS NOT NULL) AS keys,
    ARRAY(SELECT id::text FROM inv_ledger WHERE btrim(batch_no)=ANY($1) AND ref_no IS DISTINCT FROM $2) AS ids`,
    [batchNos, correctionReference],
  ) as Array<{ keys: string[]; ids: string[] }>;

  for (const [table, column, mode] of references) {
    const path = `${table}.${column}`;
    if (!present.has(path)) throw new Error(`EGG_TEST_CASE_REFERENCE_SCHEMA:${path}`);
    const value = `r.${sqlIdentifier(column)}`;
    const keys = sources[0].keys;
    let args: unknown[] = [batchNos];
    let where = `btrim(${value}::text)=ANY($1::text[])`;
    switch (mode) {
      case 'source':
        args = [keys];
        break;
      case 'numeric_ledger':
        args = [sources[0].ids];
        break;
      case 'comma_list':
        where = `EXISTS (SELECT 1 FROM unnest(string_to_array(${value},',')) t WHERE btrim(t)=ANY($1::text[]))`;
        break;
      case 'descendant':
        where += ' AND r.batch_no IS DISTINCT FROM r.origin_batch_no';
        break;
      case 'json':
        where = `EXISTS (SELECT 1 FROM unnest($1::text[]) t WHERE position(t IN ${value}::text)>0
          OR position(t IN (CASE WHEN jsonb_typeof(to_jsonb(${value}))='string' AND pg_input_is_valid(${value}::text,'jsonb')
            THEN (${value}::text)::jsonb END)::text)>0)`;
        break;
      case 'json_validity':
        args = [];
        where = `jsonb_typeof(to_jsonb(${value}))='string' AND NOT pg_input_is_valid(${value}::text,'jsonb')`;
        break;
      case 'json_source':
        args = [keys];
        where = `EXISTS (SELECT 1 FROM unnest($1::text[]) t WHERE position(t IN ${value}::text)>0)`;
        break;
      case 'outbox':
        args = [keys];
        where = `EXISTS (SELECT 1 FROM chanjet_voucher_drafts d JOIN unnest($1::text[]) t ON position(t IN to_jsonb(d)::text)>0
          WHERE d.id=r.draft_id)`;
        break;
      default:
        if (table==='wms_outbound' && reviewedOutbound) {
          args.push(reviewedOutbound);
          where += ' AND r.outbound_no IS DISTINCT FROM $2';
        }
    }
    const [row] = await manager.query(
      `SELECT EXISTS(SELECT 1 FROM ${sqlIdentifier(table)} r WHERE ${where}) AS blocked`, args,
    ) as Array<{ blocked: boolean }>;
    if (row.blocked) throw new Error(`EGG_TEST_CASE_REFERENCE_FOUND:${path}`);
  }
}
