WITH targets(batch_no, house_code) AS (
  VALUES ('EGG-20261008-00001','CSJS-001'),('EGG-20261008-00002','CSJS-001'),('EGG-20261008-00003','CSJS-001'),
    ('EGG-20261008-00004','CSJS-001'),('EGG-20261008-00005','CSJS-001'),('EGG-20261008-00006','CSJS-001'),
    ('EGG-20261008-00007','CSJS-001'),('EGG-20261008-00008','CSJS-001'),('EGG-20261008-00009','CSJS-001'),
    ('EGG-20261009-00001','CSJS-001'),('EGG-20261026-00001','CSJS-001'),('EGG-20261029-00001','CSJS-001'),
    ('EGG-20261029-00002','CSJS-001'),('EGG-20261104-00001','HOUSE_DP_06'),('EGG-20261104-00002','HOUSE_DP_06'),
    ('EGG-20261105-00001','CSJS-001'),('EGG-20261105-00002','CSJS-001'),('EGG-20261107-00001','CSJS-001'),
    ('EGG-20261107-00002','CSJS-001'),('EGG-20261110-00001','CSJS-001'),('EGG-20261110-00002','CSJS-001'),
    ('EGG-20261110-00003','CSJS-001'),('EGG-20261110-00004','CSJS-001'),('EGG-20261110-00005','CSJS-001'),
    ('EGG-20261110-00006','CSJS-001')
)
SELECT 'EGG_CASE_LEDGER_SCOPE' AS evidence,b.batch_no,l.id,l.change_type,l.qty_change,
  l.company_code IS NOT DISTINCT FROM b.company_code AS same_company,
  l.warehouse_code IS NOT DISTINCT FROM b.warehouse_code AS same_warehouse,
  COALESCE(l.cost_change,0)=0 AS cost_zero,
  l.unit IS NULL AS historical_unit_missing,
  nullif(btrim(l.ref_no),'') IS NOT NULL AS ref_present,
  l.ref_no IS NOT DISTINCT FROM b.source_no AS ref_equals_source,
  md5(to_jsonb(l)::text) AS fact_digest
FROM targets t
JOIN inv_batches b ON b.batch_no=t.batch_no
JOIN inv_ledger l ON btrim(l.batch_no)=b.batch_no
ORDER BY b.batch_no,l.id;
