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
