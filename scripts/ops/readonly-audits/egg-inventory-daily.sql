SELECT current_setting('track_commit_timestamp') AS track_commit_timestamp,
       current_setting('server_version') AS server_version,
       to_regclass('public.egg_daily_events') IS NOT NULL AS report_schema_present,
       coalesce((SELECT reltuples::bigint FROM pg_class WHERE oid=to_regclass('public.wms_close_capture')), 0) AS estimated_capture_events,
       coalesce((SELECT reltuples::bigint FROM pg_class WHERE oid=to_regclass('public.inv_batches')), 0) AS estimated_inventory_batches;
