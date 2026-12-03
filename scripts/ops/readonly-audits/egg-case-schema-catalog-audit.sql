\set ON_ERROR_STOP on
SELECT current_setting('transaction_read_only')='on' AS read_only
\gset
\if :read_only
\else
SELECT 1/0;
\endif

SELECT 'CASE_SCHEMA_VERSION',current_setting('server_version');
SELECT 'CASE_SCHEMA_LEDGER',name,timestamp FROM public.migrations WHERE timestamp=1796302800000;
SELECT 'CASE_SCHEMA_TABLE',jsonb_build_object(
  'columns',(SELECT jsonb_agg(jsonb_build_array(a.attname,format_type(a.atttypid,a.atttypmod),a.attnotnull,
    pg_get_expr(d.adbin,d.adrelid)) ORDER BY a.attnum) FROM pg_attribute a LEFT JOIN pg_attrdef d
    ON d.adrelid=a.attrelid AND d.adnum=a.attnum WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped),
  'constraints',(SELECT jsonb_agg(jsonb_build_array(conname,contype,pg_get_constraintdef(oid)) ORDER BY conname)
    FROM pg_constraint WHERE conrelid=c.oid))
FROM pg_class c WHERE c.oid=to_regclass('public.wms_egg_test_case_debits');
SELECT 'CASE_SCHEMA_BUSINESS_WRITES',count(*) FROM public.inv_ledger
WHERE ref_no='EGG-UAT-20261203-25' OR change_type='TEST_INVENTORY_CORRECTION';
