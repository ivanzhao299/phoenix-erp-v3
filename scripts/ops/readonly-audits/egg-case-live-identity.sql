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
SELECT 'EGG_CASE_LIVE_IDENTITY' AS evidence, b.batch_no,
  b.qty = 0 AND b.qty_available = 0 AS zero_balance,
  nullif(btrim(b.source_no),'') IS NOT NULL AS has_source,
  b.source_type = 'TEMP_PRODUCTION' AS temp_source,
  b.unit IS NULL AND b.material_code IS NULL AND COALESCE(b.unit_cost,0) = 0 AS unit_and_cost,
  (b.collection_batch_ref IS NULL OR b.collection_batch_ref = 'HOUSE-' || t.house_code)
  AND (b.source_profile_snapshot->0->>'houseCode' IS NULL OR b.source_profile_snapshot->0->>'houseCode' = t.house_code)
  AND (b.collection_batch_ref = 'HOUSE-' || t.house_code OR b.source_profile_snapshot->0->>'houseCode' = t.house_code) AS house,
  official_inventory_allows(b.batch_no,b.company_code,b.warehouse_code,b.product_code,b.sku_code,b.material_code) AS allowed,
  vet_egg_batch_held(b.batch_no) AS held,
  NOT EXISTS (SELECT 1 FROM vet_egg_batch_sources(b.batch_no) s WHERE s.flock_no IS NOT NULL) AS unidentified_flock,
  l.inbound_count,l.reversal_count,l.other_count,l.net,l.exact_refs,l.scope_matches,l.costs_clean,l.inbound_ids,l.reversal_ids
FROM targets t
JOIN inv_batches b ON b.batch_no=t.batch_no
LEFT JOIN LATERAL (
  SELECT count(*) FILTER (WHERE change_type='TEMP_PRODUCTION_INBOUND') AS inbound_count,
    count(*) FILTER (WHERE change_type='TEMP_PRODUCTION_REVERSAL') AS reversal_count,
    count(*) FILTER (WHERE change_type NOT IN ('TEMP_PRODUCTION_INBOUND','TEMP_PRODUCTION_REVERSAL')) AS other_count,
    sum(qty_change) AS net,
    count(DISTINCT nullif(btrim(ref_no),'')) AS exact_refs,
    bool_and(i.company_code IS NOT DISTINCT FROM b.company_code AND i.warehouse_code IS NOT DISTINCT FROM b.warehouse_code) AS scope_matches,
    bool_and(COALESCE(cost_change,0)=0) AS costs_clean,
    array_agg(id ORDER BY id) FILTER (WHERE change_type='TEMP_PRODUCTION_INBOUND') AS inbound_ids,
    array_agg(id ORDER BY id) FILTER (WHERE change_type='TEMP_PRODUCTION_REVERSAL') AS reversal_ids
  FROM inv_ledger i WHERE i.batch_no=b.batch_no
) l ON true
ORDER BY b.batch_no;
