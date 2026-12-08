-- Post-deploy evidence for the approval workbench before any runtime cutover.
SELECT COUNT(*) = 1 AS policy_migration_recorded
FROM migrations
WHERE name = 'FlockArCurrencyPolicies1796731200000';

SELECT EXISTS (
  SELECT 1 FROM pg_catalog.pg_trigger
  WHERE tgrelid = 'fin_flock_ar_currency_policy_events'::regclass
    AND tgname = 'protect_flock_ar_currency_policy_event'
    AND tgenabled <> 'D'
) AS policy_history_guard_enabled,
COUNT(*) AS policy_event_count
FROM fin_flock_ar_currency_policy_events;

WITH expected(ar_no, currency_code, amount_original, amount_base, exchange_rate) AS (
  VALUES
    ('AR-FLOCK-5d27ffbb-768c-487f-aabc-56c713ead9a3', 'CNY', 5000.00, 5000.00, 1.00000000),
    ('AR-FLOCK-1030bdd4-a88c-4ba0-b764-302b20d30be8', 'LAK', 500000.00, 178.92, 0.00035783),
    ('AR-FLOCK-f2b114d2-fd83-43c5-aaa9-9f2efe5c71be', 'LAK', 20000.00, 5.90, 0.00029500)
)
SELECT e.ar_no, i.id IS NOT NULL AS invoice_present,
       i.collection_status, i.received_amount_original, i.balance_amount_original,
       COALESCE(i.company_code='COMP-LAO-AGRI' AND i.currency_code=e.currency_code
         AND i.amount_original=e.amount_original AND i.amount_base=e.amount_base
         AND i.base_currency='CNY' AND i.exchange_rate=e.exchange_rate, false) AS original_snapshot_matches
FROM expected e
LEFT JOIN fin_ar_invoices i USING (ar_no)
ORDER BY e.ar_no;
