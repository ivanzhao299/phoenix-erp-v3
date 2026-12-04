-- Evidence for the approved zero-stock CSJS-001 attribution-only cleanup.
SELECT current_setting('transaction_read_only') = 'on' AS attribution_audit_read_only \gset
\if :attribution_audit_read_only
\else
  \echo EGG_DAILY_CSJS_AUDIT_REFUSED expected_read_only_transaction
  SELECT 1 / 0;
\endif

WITH expected(batch_no, inbound_id, case_debit) AS (
  VALUES ('EGG-20261008-00005',11,true),('EGG-20261008-00006',12,true),
    ('EGG-20261008-00007',13,true),('EGG-20261008-00008',14,true),('EGG-20261008-00009',15,true),
    ('EGG-20261009-00001',24,true),('EGG-20261026-00001',395,true),
    ('EGG-20261029-00001',404,true),('EGG-20261029-00002',405,true),
    ('EGG-20261105-00001',419,true),('EGG-20261105-00002',420,false),
    ('EGG-20261107-00001',425,true),('EGG-20261107-00002',426,true),
    ('EGG-20261110-00001',479,true),('EGG-20261110-00002',480,true),('EGG-20261110-00003',481,true),
    ('EGG-20261110-00004',482,true),('EGG-20261110-00005',483,true),('EGG-20261110-00006',484,true)
), evidence AS MATERIALIZED (
  SELECT b.batch_no, b.qty, b.qty_available, r.id AS inbound_id,
    d.batch_no IS NOT NULL AS case_debit
  FROM public.inv_batches b
  JOIN public.brd_houses h ON h.house_code = 'CSJS-001' AND h.farm_code = 'FARM-CS'
    AND (b.collection_batch_ref = 'HOUSE-' || h.house_code
      OR b.source_profile_snapshot->0->>'houseCode' = h.house_code)
  JOIN public.brd_farms f ON f.farm_code = h.farm_code AND f.company_code = b.company_code
  JOIN public.wms_warehouses w ON w.company_code = b.company_code AND w.warehouse_code = b.warehouse_code
    AND w.domain = 'OPERATIONAL' AND w.type = 'EGG_FARM'
  JOIN public.inv_ledger r ON r.batch_no = b.batch_no AND r.company_code = b.company_code
    AND r.ref_no = b.source_no AND r.change_type = 'TEMP_PRODUCTION_INBOUND' AND r.qty_change > 0
  LEFT JOIN public.wms_egg_test_case_debits d ON d.batch_no = b.batch_no AND d.company_code = b.company_code
    AND d.warehouse_code = b.warehouse_code
  WHERE b.company_code = 'COMP-LAO-AGRI' AND b.warehouse_code = 'LPH_MS_EGG_FARM'
    AND b.source_type = 'TEMP_PRODUCTION'
), balances AS (
  SELECT e.*, posts.captured_groups, posts.nonzero_groups, posts.open_boundary_movements
  FROM evidence e
  LEFT JOIN LATERAL (
    SELECT COUNT(*) AS captured_groups, COUNT(*) FILTER (WHERE balance <> 0) AS nonzero_groups,
      COALESCE(SUM(late_activity),0) AS open_boundary_movements
    FROM (
      SELECT SUM(ev.quantity) AS balance, COUNT(*) FILTER (WHERE ev.kind = 'PHYSICAL' AND ev.quantity <> 0
        AND COALESCE(c.committed_at, ev.recorded_at) >= '2026-12-03 20:00:00+07'::timestamptz) AS late_activity
      FROM public.egg_daily_events ev
      LEFT JOIN public.egg_daily_commits c ON c.transaction_ref = ev.commit_ref
      WHERE ev.company_code = 'COMP-LAO-AGRI' AND ev.warehouse_code = 'LPH_MS_EGG_FARM'
        AND ev.batch_no = e.batch_no AND ev.kind IN ('BASE', 'PHYSICAL')
      GROUP BY ev.unit
    ) units
  ) posts ON true
)
SELECT 'EGG_DAILY_CSJS_SCOPE' AS evidence,
  COUNT(*) FILTER (WHERE b.batch_no IS NOT NULL) AS actual_receipts,
  COUNT(*) FILTER (WHERE p.batch_no IS NULL) AS unexpected_receipts,
  COUNT(*) FILTER (WHERE b.batch_no IS NULL) AS missing_receipts,
  COUNT(*) FILTER (WHERE b.qty = 0 AND b.qty_available = 0) AS stock_zero,
  COUNT(*) FILTER (WHERE b.case_debit) AS case_debits,
  COUNT(*) FILTER (WHERE b.case_debit IS DISTINCT FROM p.case_debit) AS disposition_mismatches,
  COUNT(*) FILTER (WHERE b.captured_groups = 0) AS no_capture_evidence,
  COUNT(*) FILTER (WHERE b.nonzero_groups > 0) AS nonzero_capture,
  COUNT(*) FILTER (WHERE b.open_boundary_movements > 0) AS activity_after_case_boundary
FROM expected p FULL JOIN balances b USING (batch_no, inbound_id);
