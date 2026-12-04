-- Compare the reported December 4 symptoms against both attribution balance rules.
-- Run through Production Readonly Audit. The screenshot account had company-wide visibility.
SELECT current_setting('transaction_read_only') = 'on' AS report_audit_read_only \gset
\if :report_audit_read_only
\else
  \echo EGG_DAILY_ATTRIBUTION_REFUSED expected_read_only_transaction
  SELECT 1 / 0;
\endif

WITH report_windows(company_code, farm_code, opened_at, as_of) AS (
  VALUES
    ('COMP-LAO-AGRI', 'LPH_MENGSAI', '2026-12-03 20:00:00+07'::timestamptz, '2026-12-04 11:04:38+07'::timestamptz),
    ('COMP-LAO-XINGCHI', 'FARM-DP', '2026-12-03 20:00:00+07'::timestamptz, '2026-12-04 11:04:58+07'::timestamptz)
), unresolved AS MATERIALIZED (
  SELECT e.id, e.company_code, e.warehouse_code, e.batch_no, e.unit,
    e.kind, e.quantity, e.transaction_ref, r.opened_at, r.as_of, r.farm_code AS report_farm,
    COALESCE(c.committed_at, e.recorded_at) AS event_at
  FROM report_windows r JOIN public.egg_daily_events e USING (company_code)
  LEFT JOIN public.egg_daily_farm_warehouses w USING (company_code, warehouse_code)
  LEFT JOIN public.egg_daily_commits c ON c.transaction_ref = e.commit_ref
  WHERE e.farm_code IS NULL AND w.farm_code IS NULL
    AND e.kind IN ('BASE', 'PHYSICAL') AND e.quantity <> 0
    AND COALESCE(c.committed_at, e.recorded_at) < r.as_of
), balances AS (
  SELECT company_code, report_farm, warehouse_code, batch_no, unit, as_of,
    COALESCE(SUM(quantity) FILTER (WHERE kind = 'BASE'), 0) AS base_qty,
    COALESCE(SUM(quantity) FILTER (WHERE kind = 'PHYSICAL' AND event_at < opened_at), 0) AS prior_physical,
    COALESCE(SUM(quantity) FILTER (WHERE kind = 'PHYSICAL' AND event_at >= opened_at), 0) AS today_physical,
    SUM(quantity) AS balance,
    COALESCE(SUM(quantity) FILTER (WHERE kind = 'PHYSICAL'), 0) AS old_physical_balance,
    BOOL_OR(kind = 'PHYSICAL' AND event_at >= opened_at) AS today_activity
  FROM unresolved
  GROUP BY company_code, report_farm, warehouse_code, batch_no, unit, as_of
), issues AS MATERIALIZED (
  SELECT *, old_physical_balance <> 0 OR today_activity AS current_alert,
    balance <> 0 OR today_activity AS proposed_alert
  FROM balances
  WHERE old_physical_balance <> 0 OR balance <> 0 OR today_activity
), metadata AS (
  SELECT i.*, b.qty AS current_batch_quantity, b.source_type, rb.receipt_house,
    m.domain AS warehouse_domain, m.site_code, m.type AS warehouse_type,
    site.candidates AS site_candidates, cutover.candidates AS cutover_candidates,
    intake.candidates AS intake_candidates, candidates.count AS candidate_count,
    p.event_at AS last_physical_at, l.reference AS last_reference
  FROM issues i
  LEFT JOIN public.inv_batches b ON b.batch_no = i.batch_no AND b.company_code = i.company_code
    AND b.warehouse_code = i.warehouse_code
  LEFT JOIN public.egg_daily_batches rb ON rb.batch_no = i.batch_no AND rb.company_code = i.company_code
  LEFT JOIN public.wms_warehouses m ON m.company_code = i.company_code AND m.warehouse_code = i.warehouse_code
  CROSS JOIN LATERAL (
    SELECT ARRAY(SELECT DISTINCT f.farm_code FROM public.brd_farms f
      WHERE m.domain = 'OPERATIONAL' AND NULLIF(m.site_code, '') IS NOT NULL
        AND f.company_code = i.company_code AND f.mapped_site_code = m.site_code ORDER BY f.farm_code) AS candidates
  ) site
  CROSS JOIN LATERAL (
    SELECT ARRAY(SELECT DISTINCT h.farm_code FROM public.production_cutover_scopes s
      JOIN public.brd_houses h USING (house_code)
      JOIN public.brd_farms f ON f.farm_code = h.farm_code AND f.company_code = i.company_code
      WHERE m.domain = 'OPERATIONAL' AND s.company_code = i.company_code
        AND s.warehouse_code = i.warehouse_code AND s.state <> 'DRAFT' ORDER BY h.farm_code) AS candidates
  ) cutover
  CROSS JOIN LATERAL (
    SELECT ARRAY(SELECT DISTINCT h.farm_code FROM public.inv_batches source
      JOIN public.brd_houses h ON source.collection_batch_ref = 'HOUSE-' || h.house_code
        OR source.source_profile_snapshot->0->>'houseCode' = h.house_code
      JOIN public.brd_farms f ON f.farm_code = h.farm_code AND f.company_code = i.company_code
      WHERE m.domain = 'OPERATIONAL' AND m.type = 'EGG_FARM'
        AND source.company_code = i.company_code AND source.warehouse_code = i.warehouse_code
        AND source.source_type = 'TEMP_PRODUCTION' AND EXISTS (SELECT 1 FROM public.inv_ledger ledger
          WHERE ledger.batch_no = source.batch_no AND ledger.company_code = source.company_code
            AND ledger.ref_no = source.source_no AND ledger.change_type = 'TEMP_PRODUCTION_INBOUND'
            AND ledger.qty_change > 0) ORDER BY h.farm_code) AS candidates
  ) intake
  CROSS JOIN LATERAL (
    SELECT COUNT(DISTINCT farm_code) AS count
    FROM unnest(site.candidates || cutover.candidates || intake.candidates) AS candidate(farm_code)
  ) candidates
  LEFT JOIN LATERAL (
    SELECT e.event_at, e.transaction_ref FROM unresolved e
    WHERE e.company_code = i.company_code AND e.warehouse_code = i.warehouse_code AND e.batch_no = i.batch_no
      AND e.unit IS NOT DISTINCT FROM i.unit AND e.kind = 'PHYSICAL'
    ORDER BY e.event_at DESC, e.id DESC LIMIT 1
  ) p ON true
  LEFT JOIN LATERAL (
    SELECT e.reference FROM public.egg_daily_events e
    WHERE e.company_code = i.company_code AND e.warehouse_code = i.warehouse_code AND e.batch_no = i.batch_no
      AND e.unit IS NOT DISTINCT FROM i.unit AND e.kind = 'LEDGER' AND e.transaction_ref = p.transaction_ref
      AND NULLIF(BTRIM(e.reference), '') IS NOT NULL
    ORDER BY e.id DESC LIMIT 1
  ) l ON true
), intake_sources AS (
  SELECT DISTINCT w.company_code, w.warehouse_code, h.farm_code, h.house_code,
    b.batch_no, b.qty, b.unit, d.batch_no IS NOT NULL AS has_case_debit
  FROM (SELECT DISTINCT company_code, warehouse_code FROM issues) i
  JOIN public.wms_warehouses w USING (company_code, warehouse_code)
  JOIN public.inv_batches b ON b.company_code = w.company_code AND b.warehouse_code = w.warehouse_code
    AND b.source_type = 'TEMP_PRODUCTION'
  JOIN public.brd_houses h ON b.collection_batch_ref = 'HOUSE-' || h.house_code
    OR b.source_profile_snapshot->0->>'houseCode' = h.house_code
  JOIN public.brd_farms f ON f.farm_code = h.farm_code AND f.company_code = w.company_code
  LEFT JOIN public.wms_egg_test_case_debits d ON d.batch_no = b.batch_no AND d.company_code = b.company_code
    AND d.warehouse_code = b.warehouse_code
  WHERE w.domain = 'OPERATIONAL' AND w.type = 'EGG_FARM'
    AND EXISTS (SELECT 1 FROM public.inv_ledger l WHERE l.batch_no = b.batch_no AND l.company_code = b.company_code
      AND l.ref_no = b.source_no AND l.change_type = 'TEMP_PRODUCTION_INBOUND' AND l.qty_change > 0)
), samples AS (
  SELECT m.*, ROW_NUMBER() OVER (PARTITION BY m.company_code, m.current_alert, m.proposed_alert
    ORDER BY m.batch_no, m.unit) AS sample_number FROM metadata m
), result AS (
  SELECT 1 AS section, r.company_code, '' AS warehouse_code, '' AS batch_no, '' AS unit,
    'EGG_DAILY_ATTRIBUTION_SUMMARY' AS evidence, jsonb_build_object(
      'farm', r.farm_code, 'asOfExclusive', r.as_of,
      'currentAlertGroups', COUNT(*) FILTER (WHERE i.current_alert),
      'proposedAlertGroups', COUNT(*) FILTER (WHERE i.proposed_alert),
      'clearedGroups', COUNT(*) FILTER (WHERE i.current_alert AND NOT i.proposed_alert),
      'newGroups', COUNT(*) FILTER (WHERE NOT i.current_alert AND i.proposed_alert),
      'clearedCaseGroups', COUNT(*) FILTER (WHERE i.current_alert AND NOT i.proposed_alert AND i.last_reference = 'EGG-UAT-20261203-25'),
      'remainingBalanceGroups', COUNT(*) FILTER (WHERE i.proposed_alert AND i.balance <> 0),
      'activeOnReportDay', COUNT(*) FILTER (WHERE i.today_activity),
      'warehouseCount', COUNT(DISTINCT i.warehouse_code)
    ) AS detail
  FROM report_windows r LEFT JOIN metadata i USING (company_code)
  GROUP BY r.company_code, r.farm_code, r.as_of
  UNION ALL
  SELECT 2, s.company_code, s.warehouse_code, '' AS batch_no, COALESCE(s.unit, ''),
    'EGG_DAILY_ATTRIBUTION_INTAKE_SOURCE', jsonb_build_object(
      'candidateFarm', s.farm_code, 'houses', ARRAY_AGG(DISTINCT s.house_code ORDER BY s.house_code),
      'matchedIntakes', COUNT(DISTINCT s.batch_no), 'positiveBatches', COUNT(DISTINCT s.batch_no) FILTER(WHERE s.qty > 0),
      'zeroBatches', COUNT(DISTINCT s.batch_no) FILTER(WHERE s.qty = 0),
      'matchedCaseDebits', COUNT(DISTINCT s.batch_no) FILTER(WHERE s.has_case_debit))
  FROM intake_sources s GROUP BY s.company_code, s.warehouse_code, s.farm_code, s.unit
  UNION ALL
  SELECT 3, m.company_code, m.warehouse_code, m.batch_no, COALESCE(m.unit, ''),
    'EGG_DAILY_ATTRIBUTION_SAMPLE', to_jsonb(m) - ARRAY['company_code','warehouse_code','batch_no','unit','sample_number']
  FROM samples m WHERE m.sample_number <= 2
)
SELECT evidence, company_code, warehouse_code, batch_no, unit, detail
FROM result ORDER BY section, company_code, warehouse_code, batch_no, unit LIMIT 24;
