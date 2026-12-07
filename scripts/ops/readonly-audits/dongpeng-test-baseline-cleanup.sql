-- Production preflight for the reviewed Dongpeng 01–05 baseline correction.
-- Candidate rows are fixed. This report neither classifies other stock nor
-- authorizes a correction; downstream hits belong in the review manifest.
WITH targets AS (
  SELECT 'EGG-20261116-' || lpad(i::text, 5, '0') AS batch_no,
    CASE WHEN i < 17 THEN 'HOUSE_DP_01' ELSE 'HOUSE_DP_02' END AS house_code
  FROM generate_series(9, 24) i
), desired(house_code, variety_code) AS (
  VALUES ('HOUSE_DP_01', 'EGG_PINK'), ('HOUSE_DP_02', 'EGG_RED'),
    ('HOUSE_DP_03', 'EGG_RED'), ('HOUSE_DP_04', 'EGG_RED'), ('HOUSE_DP_05', 'EGG_PINK')
), batches AS (
  SELECT t.house_code AS expected_house, b.*
  FROM targets t JOIN inv_batches b USING (batch_no)
), ledger AS (
  SELECT l.* FROM targets t JOIN inv_ledger l ON btrim(l.batch_no) = t.batch_no
), source_keys AS (
  SELECT batch_no AS key FROM targets
  UNION SELECT source_no FROM batches WHERE nullif(btrim(source_no), '') IS NOT NULL
  UNION SELECT ref_no FROM ledger WHERE change_type = 'TEMP_PRODUCTION_INBOUND'
    AND nullif(btrim(ref_no), '') IS NOT NULL
), daily AS (
  SELECT d.* FROM brd_daily_logs d JOIN desired h ON d.house_code = h.house_code
), profiles AS (
  SELECT p.* FROM md_egg_source_profiles p JOIN desired h USING (house_code)
  WHERE p.company_code = 'COMP-LAO-XINGCHI'
), orders AS (
  SELECT c.id, c.house_code, c.contract_version, c.state, c.effective_date, c.target_class,
    c.payload->>'reason' AS reason, c.previous_profile_code, c.new_profile_code,
    (SELECT count(*) FROM md_egg_source_change_events e WHERE e.change_id = c.id) AS event_count
  FROM md_egg_source_changes c JOIN desired h USING (house_code)
  WHERE c.company_code = 'COMP-LAO-XINGCHI' AND c.contract_version = 2
), posting_footprint AS (
  SELECT 'inbound_item' AS kind, count(*) AS quantity FROM wms_inbound_items
    WHERE btrim(batch_no) IN (SELECT batch_no FROM targets)
  UNION ALL SELECT 'warehouse_outbound', count(*) FROM wms_outbound
    WHERE btrim(batch_no) IN (SELECT batch_no FROM targets)
  UNION ALL SELECT 'warehouse_outbound_line', count(*) FROM wms_outbound_items
    WHERE btrim(batch_no) IN (SELECT batch_no FROM targets)
  UNION ALL SELECT 'transfer', count(*) FROM wms_transfer
    WHERE btrim(batch_no) IN (SELECT batch_no FROM targets)
  UNION ALL SELECT 'transfer_line', count(*) FROM wms_transfer_items
    WHERE EXISTS (SELECT 1 FROM targets t WHERE t.batch_no IN (
      btrim(source_batch_no), btrim(target_batch_no), btrim(damaged_batch_no)))
  UNION ALL SELECT 'stocktake', count(*) FROM wms_stocktake
    WHERE EXISTS (SELECT 1 FROM targets t WHERE t.batch_no IN (btrim(batch_no), btrim(item)))
  UNION ALL SELECT 'sales_allocation', count(*) FROM sal_order_item_batch_allocations
    WHERE btrim(batch_no) IN (SELECT batch_no FROM targets)
  UNION ALL SELECT 'sales_item', count(*) FROM sal_order_items o
    WHERE EXISTS (SELECT 1 FROM unnest(string_to_array(o.allocated_batch_no, ',')) b
      WHERE btrim(b) IN (SELECT batch_no FROM targets))
  UNION ALL SELECT 'store_allocation', count(*) FROM store_sale_allocations
    WHERE btrim(batch_no) IN (SELECT batch_no FROM targets)
  UNION ALL SELECT 'store_sale', count(*) FROM sal_store_sale_items
    WHERE btrim(batch_no) IN (SELECT batch_no FROM targets)
  UNION ALL SELECT 'pos_sale', count(*) FROM pos_sale_items
    WHERE btrim(batch_no) IN (SELECT batch_no FROM targets)
  UNION ALL SELECT 'quality_inspection', count(*) FROM qa_product_inspections
    WHERE btrim(batch_no) IN (SELECT batch_no FROM targets)
  UNION ALL SELECT 'quality_nonconformance', count(*) FROM qa_non_conformance
    WHERE btrim(batch_no) IN (SELECT batch_no FROM targets)
  UNION ALL SELECT 'quality_disposition', count(*) FROM wms_defect_dispositions
    WHERE EXISTS (SELECT 1 FROM targets t WHERE t.batch_no IN (btrim(batch_no), btrim(target_batch_no)))
  UNION ALL SELECT 'packaging_source', count(*) FROM pkg_source_batches
    WHERE EXISTS (SELECT 1 FROM source_keys s WHERE s.key IN (btrim(batch_code), btrim(source_inbound_no)))
  UNION ALL SELECT 'formal_production_line', count(*) FROM production_inbound_lines
    WHERE btrim(batch_no) IN (SELECT batch_no FROM targets)
  UNION ALL SELECT 'formal_qualification', count(*) FROM production_batch_qualifications
    WHERE btrim(batch_no) IN (SELECT batch_no FROM targets)
  UNION ALL SELECT 'formal_root', count(*) FROM production_batch_roots
    WHERE EXISTS (SELECT 1 FROM targets t WHERE t.batch_no IN (btrim(batch_no), btrim(root_batch_no)))
  UNION ALL SELECT 'formal_derivation', count(*) FROM production_batch_derivation_parents
    WHERE EXISTS (SELECT 1 FROM targets t WHERE t.batch_no IN (btrim(batch_no), btrim(parent_batch_no)))
  UNION ALL SELECT 'conversion_consumption', count(*) FROM production_conversion_inventory_debits
    WHERE btrim(parent_batch_no) IN (SELECT batch_no FROM targets)
  UNION ALL SELECT 'flock_source_descendant', count(*) FROM inv_flock_source_links
    WHERE origin_batch_no IN (SELECT batch_no FROM targets) AND batch_no IS DISTINCT FROM origin_batch_no
  UNION ALL SELECT 'flock_source_receipt_for_daily', count(*) FROM brd_egg_source_receipts
    WHERE daily_log_id IN (103, 104)
  UNION ALL SELECT 'raw_collection_segment_for_daily', count(*) FROM production_raw_receipt_segments
    WHERE daily_log_id IN (103, 104)
  UNION ALL SELECT 'veterinary_review_for_daily', count(*) FROM brd_egg_vet_reviews
    WHERE daily_log_id IN (103, 104)
  UNION ALL SELECT 'flock_source_link_for_daily', count(*) FROM inv_flock_source_links
    WHERE daily_log_id IN (103, 104)
  UNION ALL SELECT 'recorded_temp_origin', count(*) FROM brd_egg_temp_origins
    WHERE batch_no IN (SELECT batch_no FROM targets)
  UNION ALL SELECT 'linked_finance_draft', count(*) FROM chanjet_voucher_drafts d
    WHERE btrim(d.source_biz_id) IN (SELECT key FROM source_keys UNION SELECT id::text FROM ledger)
      OR EXISTS (SELECT 1 FROM source_keys s WHERE position(s.key IN d.voucher_lines::text) > 0
        OR position(s.key IN d.raw_data::text) > 0)
), inventory_rows AS (
  SELECT b.batch_no, b.expected_house, b.company_code, b.warehouse_code, b.collection_batch_ref,
    b.egg_date::text, b.sku_code, b.grade_code_std, b.source_type, b.source_no, b.source_profile_code,
    b.qty, b.qty_available, b.status, b.unit, b.unit_cost,
    b.company_code = 'COMP-LAO-XINGCHI' AND b.warehouse_code = 'LPH_DP_EGG_FARM'
      AND b.collection_batch_ref = 'HOUSE-' || b.expected_house AND b.egg_date = DATE '2026-11-16'
      AND b.source_type = 'TEMP_PRODUCTION' AS matches_scope,
    (SELECT jsonb_agg(jsonb_build_object('id', l.id, 'kind', l.change_type, 'quantity', l.qty_change,
      'ref', l.ref_no, 'unit', l.unit, 'cost', l.cost_change) ORDER BY l.id)
      FROM ledger l WHERE btrim(l.batch_no) = b.batch_no) AS ledger
  FROM batches b
)
SELECT jsonb_build_object(
  'case', 'DONGPENG-TEST-BASELINE-20261207',
  'targetProfiles', (SELECT jsonb_agg(to_jsonb(h) ORDER BY house_code) FROM desired h),
  'profiles', (SELECT jsonb_agg(jsonb_build_object('code', profile_code, 'house', house_code,
    'variety', variety_code, 'from', effective_date::text, 'through', expire_date::text, 'state', status)
    ORDER BY house_code, effective_date, profile_code) FROM profiles),
  'v2', (SELECT jsonb_agg(to_jsonb(o) ORDER BY effective_date, id) FROM orders o),
  'daily', (SELECT jsonb_agg(jsonb_build_object('id', id, 'house', house_code, 'company', company_code,
    'farm', farm_code, 'site', site_code, 'flock', flock_no,
    'day', log_date::text, 'eggs', eggs_produced, 'occupancy', occupancy_id) ORDER BY id) FROM daily),
  'inventory', (SELECT jsonb_agg(to_jsonb(i) ORDER BY batch_no) FROM inventory_rows i),
  'missingBatchNos', (SELECT coalesce(jsonb_agg(t.batch_no ORDER BY t.batch_no), '[]'::jsonb)
    FROM targets t LEFT JOIN batches b USING (batch_no) WHERE b.batch_no IS NULL),
  'downstream', (SELECT jsonb_object_agg(kind, quantity) FROM posting_footprint),
  'recentMigrationLedger', (SELECT jsonb_agg(name ORDER BY timestamp DESC)
    FROM (SELECT name, timestamp FROM migrations ORDER BY timestamp DESC LIMIT 8) recent),
  'otherStockInFarmWarehouse', (SELECT coalesce(jsonb_agg(jsonb_build_object('batch', b.batch_no,
    'houseRef', b.collection_batch_ref, 'quantity', b.qty) ORDER BY b.batch_no), '[]'::jsonb)
    FROM inv_batches b WHERE b.company_code = 'COMP-LAO-XINGCHI' AND b.warehouse_code = 'LPH_DP_EGG_FARM'
      AND NOT EXISTS (SELECT 1 FROM targets t WHERE t.batch_no = b.batch_no))
) AS dongpeng_cleanup_preflight;
