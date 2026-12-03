-- Evidence only. Run with the repository's protected Production Readonly Audit.
-- Frozen scope from the two authenticated warehouse accounts on 2026-12-03.
-- A match, incomplete coverage, changed identity or external accounting evidence gap is a hold.
\set egg_cleanup_case '[{"batch_no":"EGG-20261008-00001","company_code":"COMP-LAO-AGRI","warehouse_code":"LPH_MS_EGG_FARM","expected_qty":0,"expected_available":0,"expected_status":"AVAILABLE","egg_date":"2026-10-08","expected_inbound_id":null},{"batch_no":"EGG-20261008-00002","company_code":"COMP-LAO-AGRI","warehouse_code":"LPH_MS_EGG_FARM","expected_qty":0,"expected_available":0,"expected_status":"AVAILABLE","egg_date":"2026-10-08","expected_inbound_id":null},{"batch_no":"EGG-20261008-00003","company_code":"COMP-LAO-AGRI","warehouse_code":"LPH_MS_EGG_FARM","expected_qty":0,"expected_available":0,"expected_status":"AVAILABLE","egg_date":"2026-10-08","expected_inbound_id":null},{"batch_no":"EGG-20261008-00004","company_code":"COMP-LAO-AGRI","warehouse_code":"LPH_MS_EGG_FARM","expected_qty":0,"expected_available":0,"expected_status":"AVAILABLE","egg_date":"2026-10-08","expected_inbound_id":null},{"batch_no":"EGG-20261008-00005","company_code":"COMP-LAO-AGRI","warehouse_code":"LPH_MS_EGG_FARM","expected_qty":5,"expected_available":0,"expected_status":"EXPIRED","egg_date":"2026-10-08","expected_inbound_id":11},{"batch_no":"EGG-20261008-00006","company_code":"COMP-LAO-AGRI","warehouse_code":"LPH_MS_EGG_FARM","expected_qty":5,"expected_available":0,"expected_status":"EXPIRED","egg_date":"2026-10-08","expected_inbound_id":12},{"batch_no":"EGG-20261008-00007","company_code":"COMP-LAO-AGRI","warehouse_code":"LPH_MS_EGG_FARM","expected_qty":5,"expected_available":0,"expected_status":"EXPIRED","egg_date":"2026-10-08","expected_inbound_id":13},{"batch_no":"EGG-20261008-00008","company_code":"COMP-LAO-AGRI","warehouse_code":"LPH_MS_EGG_FARM","expected_qty":5,"expected_available":0,"expected_status":"EXPIRED","egg_date":"2026-10-08","expected_inbound_id":14},{"batch_no":"EGG-20261008-00009","company_code":"COMP-LAO-AGRI","warehouse_code":"LPH_MS_EGG_FARM","expected_qty":10,"expected_available":0,"expected_status":"EXPIRED","egg_date":"2026-10-08","expected_inbound_id":15},{"batch_no":"EGG-20261009-00001","company_code":"COMP-LAO-AGRI","warehouse_code":"LPH_MS_EGG_FARM","expected_qty":10,"expected_available":0,"expected_status":"EXPIRED","egg_date":"2026-10-09","expected_inbound_id":24},{"batch_no":"EGG-20261026-00001","company_code":"COMP-LAO-AGRI","warehouse_code":"LPH_MS_EGG_FARM","expected_qty":200,"expected_available":0,"expected_status":"EXPIRED","egg_date":"2026-10-26","expected_inbound_id":395},{"batch_no":"EGG-20261029-00001","company_code":"COMP-LAO-AGRI","warehouse_code":"LPH_MS_EGG_FARM","expected_qty":100,"expected_available":0,"expected_status":"EXPIRED","egg_date":"2026-10-29","expected_inbound_id":404},{"batch_no":"EGG-20261029-00002","company_code":"COMP-LAO-AGRI","warehouse_code":"LPH_MS_EGG_FARM","expected_qty":100,"expected_available":0,"expected_status":"EXPIRED","egg_date":"2026-10-29","expected_inbound_id":405},{"batch_no":"EGG-20261104-00001","company_code":"COMP-LAO-XINGCHI","warehouse_code":"LPH_DP_EGG_FARM","expected_qty":50,"expected_available":50,"expected_status":"AVAILABLE","egg_date":"2026-11-04","expected_inbound_id":423},{"batch_no":"EGG-20261104-00002","company_code":"COMP-LAO-XINGCHI","warehouse_code":"LPH_DP_EGG_FARM","expected_qty":50,"expected_available":50,"expected_status":"AVAILABLE","egg_date":"2026-11-04","expected_inbound_id":424},{"batch_no":"EGG-20261105-00001","company_code":"COMP-LAO-AGRI","warehouse_code":"LPH_MS_EGG_FARM","expected_qty":50,"expected_available":50,"expected_status":"AVAILABLE","egg_date":"2026-11-05","expected_inbound_id":419},{"batch_no":"EGG-20261105-00002","company_code":"COMP-LAO-AGRI","warehouse_code":"LPH_MS_EGG_FARM","expected_qty":0,"expected_available":0,"expected_status":"AVAILABLE","egg_date":"2026-11-05","expected_inbound_id":420},{"batch_no":"EGG-20261107-00001","company_code":"COMP-LAO-AGRI","warehouse_code":"LPH_MS_EGG_FARM","expected_qty":15,"expected_available":15,"expected_status":"AVAILABLE","egg_date":"2026-11-07","expected_inbound_id":425},{"batch_no":"EGG-20261107-00002","company_code":"COMP-LAO-AGRI","warehouse_code":"LPH_MS_EGG_FARM","expected_qty":15,"expected_available":15,"expected_status":"AVAILABLE","egg_date":"2026-11-07","expected_inbound_id":426},{"batch_no":"EGG-20261110-00001","company_code":"COMP-LAO-AGRI","warehouse_code":"LPH_MS_EGG_FARM","expected_qty":10,"expected_available":10,"expected_status":"AVAILABLE","egg_date":"2026-11-10","expected_inbound_id":479},{"batch_no":"EGG-20261110-00002","company_code":"COMP-LAO-AGRI","warehouse_code":"LPH_MS_EGG_FARM","expected_qty":10,"expected_available":10,"expected_status":"AVAILABLE","egg_date":"2026-11-10","expected_inbound_id":480},{"batch_no":"EGG-20261110-00003","company_code":"COMP-LAO-AGRI","warehouse_code":"LPH_MS_EGG_FARM","expected_qty":20,"expected_available":20,"expected_status":"AVAILABLE","egg_date":"2026-11-10","expected_inbound_id":481},{"batch_no":"EGG-20261110-00004","company_code":"COMP-LAO-AGRI","warehouse_code":"LPH_MS_EGG_FARM","expected_qty":30,"expected_available":30,"expected_status":"AVAILABLE","egg_date":"2026-11-10","expected_inbound_id":482},{"batch_no":"EGG-20261110-00005","company_code":"COMP-LAO-AGRI","warehouse_code":"LPH_MS_EGG_FARM","expected_qty":40,"expected_available":40,"expected_status":"AVAILABLE","egg_date":"2026-11-10","expected_inbound_id":483},{"batch_no":"EGG-20261110-00006","company_code":"COMP-LAO-AGRI","warehouse_code":"LPH_MS_EGG_FARM","expected_qty":50,"expected_available":50,"expected_status":"AVAILABLE","egg_date":"2026-11-10","expected_inbound_id":484}]'

\set ON_ERROR_STOP on
SELECT current_setting('transaction_read_only')='on' AS audit_read_only
\gset
\if :audit_read_only
\else
  \echo EGG_TEST_BATCH_AUDIT_REFUSED expected_read_only_transaction
  SELECT 1 / 0;
\endif

WITH expected AS (
  SELECT * FROM jsonb_to_recordset(:'egg_cleanup_case'::jsonb) AS x(
    batch_no text,company_code text,warehouse_code text,expected_qty numeric,expected_available numeric,
    expected_status text,egg_date text,expected_inbound_id bigint)
), facts AS (
  SELECT x.*, b.batch_no AS found,b.qty,b.qty_available,b.status,b.unit,b.source_no,
         b.source_type,b.egg_date::text AS actual_egg_date,b.material_code,
         b.collection_batch_ref,b.source_profile_snapshot->0->>'houseCode' AS receipt_house,
         b.unit_cost
  FROM expected x
  LEFT JOIN public.inv_batches b USING(batch_no,company_code,warehouse_code)
), movements AS (
  SELECT f.batch_no,
    count(l.id) FILTER(WHERE l.change_type='TEMP_PRODUCTION_INBOUND') AS receipt_count,
    count(l.id) FILTER(WHERE l.id=f.expected_inbound_id AND l.change_type='TEMP_PRODUCTION_INBOUND' AND l.ref_no=f.source_no AND l.qty_change>0) AS pinned_receipt_count,
    count(l.id) FILTER(WHERE l.change_type NOT IN ('TEMP_PRODUCTION_INBOUND','TEMP_PRODUCTION_REVERSAL','EXPIRE_WRITEOFF')) AS other,
    coalesce(sum(l.qty_change) FILTER(WHERE l.change_type IN ('TEMP_PRODUCTION_INBOUND','TEMP_PRODUCTION_REVERSAL')),0) AS net_before_expiry,
    coalesce(-sum(l.qty_change) FILTER(WHERE l.change_type='EXPIRE_WRITEOFF'),0) AS expired_writeoff,
    count(l.id) FILTER(WHERE l.cost_change IS NOT NULL AND l.cost_change<>0) AS valued_movements
  FROM facts f LEFT JOIN public.inv_ledger l ON btrim(l.batch_no)=f.batch_no AND l.company_code=f.company_code AND l.warehouse_code=f.warehouse_code
  GROUP BY f.batch_no
)
SELECT f.batch_no,f.warehouse_code,f.qty,f.qty_available,f.status, f.unit IS NULL AS unit_missing,
 CASE WHEN f.found IS NOT NULL AND f.qty=f.expected_qty AND f.qty_available=f.expected_available
  AND f.status=f.expected_status AND f.unit IS NULL AND f.actual_egg_date=f.egg_date
  AND f.material_code IS NULL AND f.source_type='TEMP_PRODUCTION' AND m.receipt_count=1
  AND (f.expected_inbound_id IS NULL AND f.qty=0 OR m.pinned_receipt_count=1)
  AND (f.collection_batch_ref='HOUSE-'||CASE f.company_code WHEN 'COMP-LAO-AGRI' THEN 'CSJS-001' ELSE 'HOUSE_DP_06' END
    OR f.receipt_house=CASE f.company_code WHEN 'COMP-LAO-AGRI' THEN 'CSJS-001' ELSE 'HOUSE_DP_06' END)
  AND m.other=0 AND m.net_before_expiry=f.qty
  THEN 'MATCH' ELSE 'HOLD_IDENTITY_OR_MOVEMENT' END AS batch_check,
 m.receipt_count,m.other,m.expired_writeoff,m.valued_movements,
 f.unit_cost IS NOT NULL AND f.unit_cost<>0 AS has_nonzero_cost
FROM facts f JOIN movements m USING(batch_no) ORDER BY f.warehouse_code,f.batch_no;

SELECT array_agg(item->>'batch_no' ORDER BY item->>'batch_no')::text AS batches
FROM jsonb_array_elements(:'egg_cleanup_case'::jsonb) item
\gset egg_cleanup_

-- Fixed metadata-derived checks. Identifiers come only from this reviewed list and public catalog.
-- A missing active path is UNKNOWN, not a zero reference result.
WITH predicates(relation_name,column_name,mode) AS (
  VALUES
    ('sal_order_item_batch_allocations','batch_no','batch'),
    ('store_sale_allocations','batch_no','batch'),
    ('sal_order_items','allocated_batch_no','comma_list'),
    ('pos_sale_items','batch_no','batch'),
    ('sal_store_sale_items','batch_no','batch'),
    ('wms_inbound_items','batch_no','batch'),
    ('wms_outbound','batch_no','batch'),
    ('wms_outbound_items','batch_no','batch'),
    ('wms_transfer','batch_no','batch'),
    ('wms_stocktake','batch_no','batch'),
    ('wms_stocktake','item','batch'),
    ('wms_transfer_items','source_batch_no','batch'),
    ('wms_transfer_items','target_batch_no','batch'),
    ('wms_transfer_items','damaged_batch_no','batch'),
    ('wms_defect_dispositions','batch_no','batch'),
    ('wms_defect_dispositions','target_batch_no','batch'),
    ('production_batch_qualifications','batch_no','qualification'),
    ('production_batch_roots','batch_no','batch'),
    ('production_batch_roots','root_batch_no','batch'),
    ('production_batch_derivation_parents','batch_no','batch'),
    ('production_batch_derivation_parents','parent_batch_no','batch'),
    ('production_batch_raw_roots','batch_no','batch'),
    ('production_conversion_inventory_debits','parent_batch_no','batch'),
    ('production_conversion_inputs','parent_batch_no','batch'),
    ('production_conversion_outputs','batch_no','batch'),
    ('production_conversion_return_receipts','source_batch_no','batch'),
    ('production_conversion_return_receipts','batch_no','batch'),
    ('production_inbound_lines','batch_no','formal_receipt'),
    ('inv_flock_source_links','origin_batch_no','descendant'),
    ('qa_non_conformance','batch_no','batch'),
    ('qa_product_inspections','batch_no','batch'),
    ('qa_inspections','items_json','json'),
    ('qa_inspections','fail_items_json','json'),
    ('qa_inspections','items_json','json_validity'),
    ('qa_inspections','fail_items_json','json_validity'),
    ('lbl_records','batch_no','batch'),
    ('pkg_tasks','batch_no','batch'),
    ('pkg_exceptions','batch_no','batch'),
    ('pkg_source_batches','batch_code','source'),
    ('pkg_source_batches','source_inbound_no','source'),
    ('brd_medication_records','inventory_batch_no','batch'),
    ('brd_medication_records','batch_no','batch'),
    ('brd_medication_issue_lines','inventory_batch_no','batch'),
    ('brd_vaccinations','inventory_batch_no','batch'),
    ('brd_vaccinations','batch_no','batch'),
    ('brd_vaccination_issue_lines','inventory_batch_no','batch'),
    ('wms_stock_balance','batch_no','batch'),
    ('wms_stock_ledger','batch_no','batch'),
    ('chanjet_voucher_drafts','source_biz_id','source'),
    ('chanjet_voucher_drafts','source_biz_id','numeric_ledger'),
    ('chanjet_voucher_drafts','voucher_lines','json_source'),
    ('chanjet_voucher_drafts','raw_data','json_source'),
    ('chanjet_writeback_outbox','draft_id','outbox')
), verified AS (
  SELECT p.*, c.oid IS NOT NULL AND a.attnum IS NOT NULL AS present
  FROM predicates p
  LEFT JOIN pg_namespace n ON n.nspname='public'
  LEFT JOIN pg_class c ON c.relnamespace=n.oid AND c.relname=p.relation_name AND c.relkind IN ('r','p')
  LEFT JOIN pg_attribute a ON a.attrelid=c.oid AND a.attname=p.column_name AND a.attnum>0 AND NOT a.attisdropped
), scope AS (
  SELECT :'egg_cleanup_batches'::text[] AS batches
), sources AS (
  SELECT array_agg(DISTINCT token ORDER BY token) AS keys
  FROM (
    SELECT unnest(s.batches) AS token FROM scope s
    UNION SELECT b.source_no FROM public.inv_batches b,scope s WHERE b.batch_no=ANY(s.batches)
    UNION SELECT l.ref_no FROM public.inv_ledger l,scope s WHERE l.batch_no=ANY(s.batches) AND l.change_type='TEMP_PRODUCTION_INBOUND'
  ) keys WHERE nullif(btrim(token),'') IS NOT NULL
), numeric_sources AS (
  SELECT array_agg(l.id::text ORDER BY l.id) AS ids
  FROM public.inv_ledger l,scope s WHERE btrim(l.batch_no)=ANY(s.batches)
), queries AS (
  SELECT v.relation_name,v.column_name,v.mode,
    CASE WHEN NOT v.present THEN format('SELECT %L AS reference, NULL::bigint AS matches, %L AS check_status',v.relation_name||'.'||v.column_name||CASE WHEN v.mode IN ('json_validity','numeric_ledger') THEN ':'||v.mode ELSE '' END,'UNKNOWN_SCHEMA')
    ELSE format('SELECT %L AS reference, count(*) AS matches, CASE WHEN count(*)=0 THEN %L ELSE %L END AS check_status FROM public.%I AS r WHERE %s',
      v.relation_name||'.'||v.column_name||CASE WHEN v.mode IN ('json_validity','numeric_ledger') THEN ':'||v.mode ELSE '' END,
      'CLEAR',CASE v.mode
        WHEN 'qualification' THEN 'HOLD_QUALIFICATION'
        WHEN 'formal_receipt' THEN 'HOLD_FORMAL_RECEIPT'
        WHEN 'json_validity' THEN 'UNKNOWN_PAYLOAD'
        WHEN 'numeric_ledger' THEN 'HOLD_AMBIGUOUS_ID'
        ELSE 'HOLD_REFERENCE'
      END,v.relation_name,
      CASE v.mode
        WHEN 'qualification' THEN format('btrim(r.%I::text)=ANY(%L::text[])',v.column_name,s.batches)
        WHEN 'formal_receipt' THEN format('btrim(r.%I::text)=ANY(%L::text[])',v.column_name,s.batches)
        WHEN 'batch' THEN format('btrim(r.%I::text)=ANY(%L::text[])',v.column_name,s.batches)
        WHEN 'numeric_ledger' THEN format('btrim(r.%I::text)=ANY(%L::text[])',v.column_name,k.ids)
        WHEN 'source' THEN format('btrim(r.%I::text)=ANY(%L::text[])',v.column_name,z.keys)
        WHEN 'json' THEN format('EXISTS(SELECT 1 FROM unnest(%L::text[]) t WHERE position(t IN r.%I::text)>0 OR position(t IN (CASE WHEN jsonb_typeof(to_jsonb(r.%I))=%L AND pg_input_is_valid(r.%I::text,%L) THEN (r.%I::text)::jsonb END)::text)>0)',s.batches,v.column_name,v.column_name,'string',v.column_name,'jsonb',v.column_name)
        WHEN 'json_validity' THEN format('jsonb_typeof(to_jsonb(r.%I))=%L AND NOT pg_input_is_valid(r.%I::text,%L)',v.column_name,'string',v.column_name,'jsonb')
        WHEN 'json_source' THEN format('EXISTS(SELECT 1 FROM unnest(%L::text[]) t WHERE position(t IN r.%I::text)>0)',z.keys,v.column_name)
        WHEN 'comma_list' THEN format('EXISTS(SELECT 1 FROM unnest(string_to_array(r.%I,%L)) t WHERE btrim(t)=ANY(%L::text[]))',v.column_name,',',s.batches)
        WHEN 'descendant' THEN format('btrim(r.%I::text)=ANY(%L::text[]) AND r.batch_no IS DISTINCT FROM r.origin_batch_no',v.column_name,s.batches)
        WHEN 'outbox' THEN format('EXISTS(SELECT 1 FROM public.chanjet_voucher_drafts d WHERE d.id=r.draft_id AND EXISTS(SELECT 1 FROM unnest(%L::text[]) t WHERE position(t IN to_jsonb(d)::text)>0))',z.keys)
      END)
    END AS statement
  FROM verified v CROSS JOIN scope s CROSS JOIN sources z CROSS JOIN numeric_sources k
)
SELECT string_agg(statement,' UNION ALL ' ORDER BY relation_name,column_name,mode) AS statement
FROM queries
\gexec

SELECT b.batch_no,b.warehouse_code,b.status,b.qty_available,
       coalesce(sum(a.reserved_qty-a.outbound_qty-a.released_qty) FILTER (WHERE a.reserved_qty>a.outbound_qty+a.released_qty),0) AS open_reservations,
       public.vet_egg_batch_held(b.batch_no) AS held
FROM public.inv_batches b LEFT JOIN public.sal_order_item_batch_allocations a USING(batch_no)
WHERE b.batch_no=ANY(:'egg_cleanup_batches'::text[])
GROUP BY b.batch_no,b.warehouse_code,b.status,b.qty_available ORDER BY b.warehouse_code,b.batch_no;

-- Report only the identifiers and workflow facts required to resolve an outbound hit.
SELECT 'OUTBOUND_REFERENCE' AS finding, o.batch_no,o.outbound_no,o.warehouse_code,o.status,o.type,
       o.qty,
       (SELECT count(*) FROM public.wms_outbound_items i WHERE i.outbound_no=o.outbound_no) AS item_count,
       (SELECT count(*) FROM public.inv_ledger l WHERE l.ref_no=o.outbound_no) AS posted_ledger_count
FROM public.wms_outbound o
WHERE btrim(o.batch_no)=ANY(:'egg_cleanup_batches'::text[])
ORDER BY o.batch_no,o.outbound_no;

SELECT b.batch_no,b.warehouse_code,public.vet_egg_batch_held(b.batch_no) AS held,
       count(*) FILTER (WHERE s.flock_no IS NULL OR s.production_date IS NULL) AS unresolved_sources,
       count(*) FILTER (WHERE s.flock_no IS NOT NULL AND s.production_date IS NOT NULL
         AND public.vet_egg_day_held(s.flock_no,s.production_date)) AS known_held_sources
FROM public.inv_batches b JOIN LATERAL public.vet_egg_batch_sources(b.batch_no) s ON true
WHERE b.batch_no=ANY(:'egg_cleanup_batches'::text[])
GROUP BY b.batch_no,b.warehouse_code ORDER BY b.warehouse_code,b.batch_no;

SELECT 'SPECIAL_CLEANUP_PHYSICAL_HOLD' AS finding,
       count(*) FILTER (WHERE public.vet_egg_batch_held(b.batch_no)) AS held_batches,
       count(*) FILTER (WHERE b.qty>0 AND public.vet_egg_batch_held(b.batch_no)) AS held_with_balance
FROM public.inv_batches b WHERE b.batch_no=ANY(:'egg_cleanup_batches'::text[]);

-- Inspect the exact pending-sale reference without exporting the recipient or raw log bodies.
WITH target AS (
  SELECT o.outbound_no,o.batch_no,o.status,o.type,o.qty,to_jsonb(o) AS fact
  FROM public.wms_outbound o
  WHERE o.outbound_no='WO-86968808'
), markers AS (
  SELECT t.*,
    concat_ws(' ',t.fact->>'remark',t.fact->>'comments',t.fact->>'note',t.fact->>'purpose_code') AS purpose,
    nullif(btrim(t.fact->>'order_no'),'') AS order_no,
    nullif(btrim(t.fact->>'ref_no'),'') AS ref_no
  FROM target t
), logs AS (
  SELECT a.action,to_jsonb(a) AS fact
  FROM public.sys_audit_log a CROSS JOIN markers t
  WHERE a.entity_id=t.outbound_no
     OR (a.entity_id=t.fact->>'id' AND upper(a.entity_type) IN ('WMS_OUTBOUND','OUTBOUND'))
     OR position(t.outbound_no IN coalesce(to_jsonb(a)->>'after_value',''))>0
     OR position(t.outbound_no IN coalesce(to_jsonb(a)->>'before_value',''))>0
)
SELECT 'EXACT_OUTBOUND_EVIDENCE' AS finding,m.outbound_no,m.batch_no,m.status,m.type,m.qty,
       m.fact->>'created_at' AS created_at,
       nullif(btrim(m.purpose),'') IS NOT NULL AS has_purpose,
       m.purpose ~* '(^|[^a-z])(UAT|TEST|MOCK|FIXTURE|SANDBOX)([^a-z]|$)|测试|压测|演练' AS purpose_test_marker,
       coalesce(m.fact->>'is_test','false')='true' AS explicit_test_flag,
       coalesce(m.fact->>'operator','') ~* '^(uat|test|pilot)(_|-|[0-9]|$)' AS operator_test_prefix,
       nullif(btrim(m.fact->>'destination_customer_code'),'') IS NOT NULL AS has_customer,
       m.order_no IS NOT NULL AS has_sales_order,
       m.ref_no IS NOT NULL AS has_reference,
       EXISTS (SELECT 1 FROM unnest(ARRAY['source_system','source_order_id','source_order_no','external_document_no']) k
        WHERE nullif(btrim(m.fact->>k),'') IS NOT NULL) AS has_external_source,
       concat_ws(' ',m.fact->>'source_system',m.fact->>'source_order_no',m.fact->>'external_document_no')
         ~* '(^|[^a-z])(UAT|TEST|MOCK|FIXTURE|SANDBOX)([^a-z]|$)|测试|压测|演练' AS external_source_test_marker,
       (SELECT count(*) FROM logs) AS audit_rows,
       (SELECT count(*) FROM logs WHERE fact::text ~* '(^|[^a-z])(UAT|TEST|MOCK|FIXTURE|SANDBOX)([^a-z]|$)|测试|压测|演练') AS audit_test_markers,
       (SELECT count(*) FROM public.inv_ledger l WHERE l.ref_no=m.outbound_no) AS posted_inventory_rows,
       (SELECT count(*) FROM public.chanjet_voucher_drafts d
        WHERE position(m.outbound_no IN to_jsonb(d)::text)>0
           OR m.order_no IS NOT NULL AND position(m.order_no IN to_jsonb(d)::text)>0
           OR m.ref_no IS NOT NULL AND position(m.ref_no IN to_jsonb(d)::text)>0) AS local_financial_rows
FROM markers m;

-- ERP is the default source value. Check whether this row has a linked source document.
WITH source_keys AS (
  SELECT o.outbound_no, to_jsonb(o) AS fact
  FROM public.wms_outbound o WHERE o.outbound_no='WO-86968808'
), source_refs AS (
  SELECT k.*,
    ARRAY(SELECT DISTINCT btrim(k.fact->>f)
      FROM unnest(ARRAY['id','source_order_id','source_order_no','external_document_id',
        'external_document_no','order_no','ref_no']) AS f
      WHERE nullif(btrim(k.fact->>f),'') IS NOT NULL) AS refs
  FROM source_keys k
)
SELECT 'EXACT_OUTBOUND_SOURCE_LINKS' AS finding,s.outbound_no,
       CASE WHEN s.fact->>'source_system' IN ('ERP','CHANJET') THEN s.fact->>'source_system'
            WHEN nullif(btrim(s.fact->>'source_system'),'') IS NULL THEN 'EMPTY'
            ELSE 'OTHER' END AS source_system,
       nullif(btrim(s.fact->>'source_order_id'),'') IS NOT NULL AS has_source_order_id,
       nullif(btrim(s.fact->>'source_order_no'),'') IS NOT NULL AS has_source_order_no,
       nullif(btrim(s.fact->>'external_document_id'),'') IS NOT NULL AS has_external_document_id,
       nullif(btrim(s.fact->>'external_document_no'),'') IS NOT NULL AS has_external_document_no,
       s.fact->>'sync_status'='ERP_ONLY' AS erp_only_sync_status,
       (SELECT count(*) FROM public.inv_ledger l WHERE l.ref_no=ANY(s.refs)) AS alternate_inventory_refs,
       (SELECT count(*) FROM public.chanjet_voucher_drafts d
        WHERE EXISTS (SELECT 1 FROM unnest(s.refs) r
          WHERE length(r)>=8 AND position(r IN to_jsonb(d)::text)>0)) AS alternate_local_financial_refs
FROM source_refs s;

-- Count actual source evidence by quality of linkage, without publishing flock identities.
WITH targets AS (
  SELECT b.batch_no,b.company_code,b.warehouse_code,b.egg_date,
         CASE WHEN b.company_code='COMP-LAO-AGRI' THEN 'CSJS-001' ELSE 'HOUSE_DP_06' END AS house_code
  FROM public.inv_batches b WHERE b.batch_no=ANY(:'egg_cleanup_batches'::text[])
), source_counts AS (
  SELECT t.*,
    (SELECT count(*) FROM public.brd_egg_temp_origins s WHERE s.batch_no=t.batch_no) AS temp_origin_receipts,
    (SELECT count(*) FROM public.inv_flock_source_links l WHERE l.batch_no=t.batch_no) AS flock_links,
    (SELECT count(*) FROM public.brd_daily_logs d
      WHERE d.company_code=t.company_code AND d.house_code=t.house_code AND d.log_date=t.egg_date) AS source_day_reports,
    (SELECT count(*) FROM public.brd_daily_logs d
      WHERE d.company_code=t.company_code AND d.house_code=t.house_code AND d.log_date=t.egg_date AND d.flock_no IS NOT NULL) AS reports_with_flock,
    (SELECT count(*) FROM public.brd_flock_occupancies o
      WHERE o.company_code=t.company_code AND o.house_code=t.house_code AND o.began_on<=t.egg_date
        AND (o.ended_on IS NULL OR o.ended_on>t.egg_date)) AS matching_occupancies
  FROM targets t
)
SELECT warehouse_code, house_code, count(*) AS batches,
       count(*) FILTER(WHERE temp_origin_receipts>0) AS has_posted_origin,
       count(*) FILTER(WHERE flock_links>0) AS has_flock_link,
       count(*) FILTER(WHERE source_day_reports>0) AS has_day_report,
       count(*) FILTER(WHERE reports_with_flock>0) AS has_report_flock,
       count(*) FILTER(WHERE matching_occupancies=1) AS has_unique_occupancy
FROM source_counts GROUP BY warehouse_code,house_code ORDER BY warehouse_code;
