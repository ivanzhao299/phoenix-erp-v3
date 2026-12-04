-- Production-readonly evidence for the two farms around a completed Lao cutoff.
SELECT current_setting('transaction_read_only') = 'on' AS egg_uat_read_only \gset
\if :egg_uat_read_only
\else
  \echo EGG_DAILY_UAT_REFUSED expected_read_only_transaction
  SELECT 1 / 0;
\endif

WITH farms(company_code, farm_code) AS (
  VALUES ('COMP-LAO-AGRI', 'LPH_MENGSAI'), ('COMP-LAO-XINGCHI', 'FARM-DP')
), cutoff AS (
  SELECT '2026-12-03 20:00:00+07'::timestamptz AS cutoff_at
), physical AS (
  SELECT f.farm_code, e.warehouse_code, e.batch_no, e.transaction_ref, e.quantity, e.unit,
    e.recorded_at, c.committed_at, cutoff.cutoff_at,
    CASE WHEN c.committed_at < cutoff.cutoff_at THEN 'BEFORE' ELSE 'AFTER' END AS side
  FROM farms f JOIN public.egg_daily_events e USING (company_code)
  JOIN public.egg_daily_commits c ON c.transaction_ref = e.commit_ref
  LEFT JOIN public.egg_daily_farm_warehouses w USING (company_code, warehouse_code)
  CROSS JOIN cutoff
  WHERE COALESCE(e.farm_code, w.farm_code) = f.farm_code AND e.kind = 'PHYSICAL' AND e.quantity <> 0
    AND c.committed_at >= cutoff.cutoff_at - interval '24 hours'
    AND c.committed_at < cutoff.cutoff_at + interval '24 hours'
), nearest AS (
  SELECT DISTINCT ON (farm_code, side) * FROM physical
  ORDER BY farm_code, side, ABS(EXTRACT(EPOCH FROM committed_at - cutoff_at)), warehouse_code, batch_no, transaction_ref
)
SELECT 'EGG_DAILY_CUTOFF_SAMPLE' AS evidence, f.farm_code, s.side,
  CASE WHEN n.committed_at IS NULL THEN 'NO_COMMIT_SAMPLE' ELSE 'ACTUAL_COMMIT' END AS status,
  (n.committed_at AT TIME ZONE 'Asia/Vientiane' + interval '4 hours')::date AS business_date,
  ABS(EXTRACT(EPOCH FROM n.committed_at - n.cutoff_at)) < 60 AS within_one_minute,
  n.committed_at = n.cutoff_at AS exactly_at_cutoff,
  source.ref_no IS NOT NULL AS ledger_reference_present
FROM farms f CROSS JOIN (VALUES ('BEFORE'), ('AFTER')) AS s(side)
LEFT JOIN nearest n USING (farm_code, side)
LEFT JOIN LATERAL (
  SELECT l.reference AS ref_no FROM public.egg_daily_events l
  WHERE l.company_code = f.company_code AND l.warehouse_code = n.warehouse_code
    AND l.batch_no = n.batch_no AND l.transaction_ref = n.transaction_ref AND l.kind = 'LEDGER'
    AND NULLIF(l.reference, '') IS NOT NULL
  ORDER BY l.id LIMIT 1
) source ON true
ORDER BY f.farm_code, s.side DESC;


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
    d.batch_no IS NOT NULL AS case_debit,
    d.recorded_at < '2026-12-03 20:00:00+07'::timestamptz AS debit_before_cutoff,
    (SELECT COUNT(*) FROM public.inv_ledger x
      WHERE x.batch_no=b.batch_no AND x.company_code=b.company_code AND x.warehouse_code=b.warehouse_code
        AND x.change_type='TEST_INVENTORY_CORRECTION') AS case_lines,
    EXISTS (SELECT 1 FROM public.inv_ledger x
      WHERE x.batch_no=b.batch_no AND x.company_code=b.company_code AND x.warehouse_code=b.warehouse_code
        AND x.change_type='TEST_INVENTORY_CORRECTION' AND x.business_type='TEST_INVENTORY_CORRECTION'
        AND x.ref_no='EGG-UAT-20261203-25' AND x.qty_change=-d.prior_qty AND x.cost_change IS NULL
        AND x.unit IS NULL AND x.operator=d.actor_username) AS matching_case_line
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
  SELECT e.*, posts.captured_groups, posts.nonzero_groups, posts.open_boundary_movements, posts.unresolved_commit_movements
  FROM evidence e
  LEFT JOIN LATERAL (
    SELECT COUNT(*) AS captured_groups, COUNT(*) FILTER (WHERE balance <> 0) AS nonzero_groups,
      COALESCE(SUM(late_activity),0) AS open_boundary_movements,
      COALESCE(SUM(unresolved_activity),0) AS unresolved_commit_movements
    FROM (
      SELECT SUM(ev.quantity) AS balance, COUNT(*) FILTER (WHERE ev.kind = 'PHYSICAL' AND ev.quantity <> 0
        AND COALESCE(c.committed_at, ev.recorded_at) >= '2026-12-03 20:00:00+07'::timestamptz) AS late_activity,
        COUNT(*) FILTER (WHERE ev.kind='PHYSICAL' AND ev.quantity<>0
          AND ev.commit_ref IS NOT NULL AND c.committed_at IS NULL) AS unresolved_activity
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
  COUNT(*) FILTER (WHERE b.open_boundary_movements > 0) AS activity_after_case_boundary,
  COUNT(*) FILTER (WHERE b.unresolved_commit_movements > 0) AS unresolved_commit_batches,
  COUNT(*) FILTER (WHERE p.case_debit AND b.debit_before_cutoff AND b.case_lines=1 AND b.matching_case_line) AS verified_debit_ledgers,
  COUNT(*) FILTER (WHERE NOT p.case_debit AND b.case_lines=0) AS verified_previously_zero
FROM expected p FULL JOIN balances b USING (batch_no, inbound_id)
\gset release_csjs_
\echo CSJS_RELEASE_SCOPE expected_receipts=:release_csjs_actual_receipts stock_zero=:release_csjs_stock_zero verified_debits=:release_csjs_verified_debit_ledgers previously_zero=:release_csjs_verified_previously_zero
SELECT :release_csjs_actual_receipts = 19 AND :release_csjs_unexpected_receipts = 0
  AND :release_csjs_missing_receipts = 0 AND :release_csjs_stock_zero = 19
  AND :release_csjs_verified_debit_ledgers = 18 AND :release_csjs_verified_previously_zero = 1
  AND :release_csjs_disposition_mismatches = 0 AND :release_csjs_nonzero_capture = 0
  AND :release_csjs_activity_after_case_boundary = 0 AND :release_csjs_unresolved_commit_batches = 0
  AS exact_case_scope_ok \gset
\if :exact_case_scope_ok
  \echo PASS CSJS_RELEASE_SCOPE_EXACT_AND_ZERO
\else
  \echo FAIL CSJS_RELEASE_SCOPE_MISMATCH
  SELECT 1/0;
\endif

WITH scope(company_code, site) AS (
  VALUES ('COMP-LAO-AGRI','mengsai'),('COMP-LAO-XINGCHI','dongpeng')
), evidence AS (
  SELECT s.site,e.id,l.id AS ledger_id,
    l.batch_no IS NOT DISTINCT FROM e.batch_no
      AND l.qty_change IS NOT DISTINCT FROM e.quantity
      AND COALESCE(l.ref_no,'')=e.reference AS matches
  FROM scope s
  JOIN public.egg_daily_events e USING(company_code)
  LEFT JOIN public.egg_daily_commits c ON c.transaction_ref=e.commit_ref
  JOIN public.wms_close_capture w ON w.id=e.capture_id AND w.event_kind='LEDGER'
  LEFT JOIN public.inv_ledger l ON l.id=w.ledger_id
  WHERE e.kind='LEDGER' AND e.unit='枚'
    AND COALESCE(c.committed_at,e.recorded_at)< '2026-12-04T20:00:00+07:00'::timestamptz
)
SELECT COUNT(id) FILTER (WHERE site='mengsai') AS mengsai_lines,
  COUNT(id) FILTER (WHERE site='dongpeng') AS dongpeng_lines,
  COUNT(id) FILTER (WHERE site='mengsai' AND (ledger_id IS NULL OR NOT matches)) AS mengsai_mismatches,
  COUNT(id) FILTER (WHERE site='dongpeng' AND (ledger_id IS NULL OR NOT matches)) AS dongpeng_mismatches
FROM evidence
\gset
\echo EGG_DAILY_LEDGER_LINK site=mengsai audited_ledger_lines=:mengsai_lines ledger_link_mismatches=:mengsai_mismatches
\echo EGG_DAILY_LEDGER_LINK site=dongpeng audited_ledger_lines=:dongpeng_lines ledger_link_mismatches=:dongpeng_mismatches
SELECT :mengsai_mismatches = 0 AND :dongpeng_mismatches = 0 AS ledger_links_ok \gset
\if :ledger_links_ok
  \echo PASS EGG_DAILY_LEDGER_LINKS_MATCH
\else
  \echo FAIL EGG_DAILY_LEDGER_LINKS_MISMATCH
  SELECT 1/0;
\endif

-- Dongpeng's two retained legacy receipts have no linked whole-egg movement in the report sample.
-- Check the original ledger and immutable correction in the exact authorized inventory scope.
WITH expected(batch_no, receipt_id) AS (
  VALUES ('EGG-20261104-00001',423),('EGG-20261104-00002',424)
), observed AS (
  SELECT p.batch_no, b.qty=0 AND b.qty_available=0 AS zero,
    l.id IS NOT NULL AS original_receipt,
    d.batch_no IS NOT NULL AND EXISTS (
      SELECT 1 FROM public.inv_ledger x
      WHERE x.batch_no=b.batch_no AND x.company_code=b.company_code AND x.warehouse_code=b.warehouse_code
        AND x.change_type='TEST_INVENTORY_CORRECTION' AND x.business_type='TEST_INVENTORY_CORRECTION'
        AND x.ref_no='EGG-UAT-20261203-25' AND x.qty_change=-d.prior_qty AND x.cost_change IS NULL
        AND x.unit IS NULL AND x.operator=d.actor_username
    ) AS correction_receipt,
    (SELECT count(*) FROM public.inv_ledger x
       WHERE x.batch_no=b.batch_no AND x.company_code=b.company_code AND x.warehouse_code=b.warehouse_code
         AND x.change_type='TEST_INVENTORY_CORRECTION')=1 AS unique_correction
  FROM expected p
  LEFT JOIN public.inv_batches b ON b.batch_no=p.batch_no AND b.company_code='COMP-LAO-XINGCHI'
    AND b.warehouse_code='LPH_DP_EGG_FARM' AND b.source_type='TEMP_PRODUCTION'
  LEFT JOIN public.inv_ledger l ON l.id=p.receipt_id AND l.batch_no=b.batch_no AND l.company_code=b.company_code
    AND l.ref_no=b.source_no AND l.change_type='TEMP_PRODUCTION_INBOUND' AND l.qty_change>0
  LEFT JOIN public.wms_egg_test_case_debits d ON d.batch_no=b.batch_no AND d.company_code=b.company_code
    AND d.warehouse_code=b.warehouse_code
)
SELECT count(*) FILTER (WHERE zero) AS dongpeng_legacy_stock_zero,
  count(*) FILTER (WHERE original_receipt) AS dongpeng_legacy_original,
  count(*) FILTER (WHERE correction_receipt AND unique_correction) AS dongpeng_legacy_corrections
FROM observed
\gset
\echo EGG_DAILY_DONGPENG_LEGACY stock_zero=:dongpeng_legacy_stock_zero original_receipts=:dongpeng_legacy_original verified_corrections=:dongpeng_legacy_corrections
SELECT :dongpeng_legacy_stock_zero=2 AND :dongpeng_legacy_original=2 AND :dongpeng_legacy_corrections=2 AS dongpeng_legacy_ok \gset
\if :dongpeng_legacy_ok
  \echo PASS EGG_DAILY_DONGPENG_LEGACY_LEDGER_MATCH
\else
  \echo FAIL EGG_DAILY_DONGPENG_LEGACY_LEDGER_MISMATCH
  SELECT 1/0;
\endif
