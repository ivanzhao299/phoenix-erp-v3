-- Read-only observations for company/currency rollout review.
-- The rollout uses the existing Mongsai CNY functional currency and the shared
-- Laos finance time zone. These settings are the rollout baseline; the query
-- observes existing records and leaves company approval and GL readiness open.
WITH observation AS (
  SELECT (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Vientiane')::date AS finance_date
),
active_companies AS (
  SELECT o.org_code AS company_code,
         o.org_name
  FROM sys_organizations o
  WHERE o.org_type = 'COMPANY' AND o.status = 'ACTIVE'
),
rollout_currencies(currency_code) AS (
  VALUES ('CNY'), ('LAK')
)
SELECT c.company_code,
       c.org_name,
       currency.currency_code AS observed_currency,
       observation.finance_date,
       EXISTS (SELECT 1 FROM sys_dict d WHERE d.dict_type = 'SYS_CURRENCY'
         AND d.dict_code = currency.currency_code AND d.status = 'ACTIVE') AS currency_dictionary_active,
       accounts.active_cash_account_count,
       current_period.state AS latest_finance_month_period_state,
       current_period.version AS latest_finance_month_period_version,
       CASE WHEN currency.currency_code = 'LAK' THEN quote.id IS NOT NULL END AS legacy_lak_cny_quote_record_exists,
       quote.revision AS legacy_lak_cny_quote_revision,
       'NOT_ESTABLISHED_BY_THIS_QUERY' AS currency_approval_status,
       'CNY' AS rollout_functional_currency,
       'Asia/Vientiane' AS rollout_finance_time_zone
FROM active_companies c
CROSS JOIN rollout_currencies currency
CROSS JOIN observation
LEFT JOIN LATERAL (
  SELECT COUNT(*) AS active_cash_account_count
  FROM fin_cash_accounts account
  WHERE account.company_code = c.company_code
    AND account.currency_code = currency.currency_code
    AND account.status = 'ACTIVE'
) accounts ON true
LEFT JOIN LATERAL (
  SELECT p.state, p.version
  FROM fin_flock_ar_fx_periods p
  WHERE p.company_code = c.company_code
    AND p.period_month = date_trunc('month', observation.finance_date)::date
  ORDER BY p.version DESC
  LIMIT 1
) current_period ON true
LEFT JOIN LATERAL (
  SELECT q.id, q.revision
  FROM fin_flock_ar_fx_quotes q
  WHERE currency.currency_code = 'LAK'
    AND q.company_code = c.company_code
    AND q.rate_date = observation.finance_date
  ORDER BY q.revision DESC
  LIMIT 1
) quote ON true
ORDER BY c.company_code, currency.currency_code;

-- Observed dedicated receivables. Counts and balances are not approvals or
-- proof that company-level ledger totals are reconciled.
SELECT i.company_code,
       i.currency_code AS transaction_currency,
       i.base_currency AS recorded_base_currency,
       COUNT(*) AS observed_invoice_count,
       COUNT(*) FILTER (WHERE i.balance_amount_original > 0) AS observed_unsettled_count,
       COALESCE(SUM(i.balance_amount_original) FILTER (WHERE i.balance_amount_original > 0), 0)
         AS observed_unsettled_original_total,
       COUNT(*) FILTER (WHERE i.flock_fx_quote_id IS NULL) AS invoice_count_without_flock_quote_reference,
       COUNT(*) FILTER (WHERE i.flock_fx_quote_id IS NOT NULL) AS invoice_count_with_flock_quote_reference,
       'GL_VOUCHER_LINK_NOT_EXPOSED_BY_FLOCK_FX_EVENT_SCHEMA' AS general_ledger_voucher_observation
FROM fin_ar_invoices i
WHERE i.ar_no LIKE 'AR-FLOCK-%' AND i.status <> 'CANCELLED'
GROUP BY i.company_code, i.currency_code, i.base_currency
ORDER BY i.company_code, i.currency_code, i.base_currency;

-- Known issue #677 deliveries. Quote source text and bank references are not
-- emitted. Both historical records require finance confirmation of test/live
-- purpose, accounting treatment, and general-ledger voucher reconciliation.
WITH known_delivery(delivery_id, known_cutover_hold) AS (
  VALUES
    ('1030bdd4-a88c-4ba0-b764-302b20d30be8', 'CONFIRM_HISTORICAL_SYNTHETIC_QUOTE_AND_LEDGER_TREATMENT'),
    ('f2b114d2-fd83-43c5-aaa9-9f2efe5c71be', 'CONFIRM_DAILY_QUOTE_TEST_PURPOSE_AND_LEDGER_TREATMENT')
)
SELECT target.delivery_id,
       d.status AS delivery_status,
       d.business_date,
       s.company_code,
       s.currency_code AS delivery_currency,
       s.amount AS delivery_amount_original,
       COALESCE(NULLIF(btrim(s.receipt_reference), '') IS NOT NULL, false) AS receipt_reference_present,
       invoice.ar_no,
       invoice.collection_status,
       invoice.received_amount_original,
       invoice.balance_amount_original,
       invoice.amount_base AS recorded_base_amount,
       invoice.base_currency AS recorded_base_currency,
       pinned_quote.rate_date AS recorded_quote_date,
       pinned_quote.rate AS recorded_quote_rate,
       pinned_quote.revision AS recorded_quote_revision,
       CASE
         WHEN pinned_quote.id IS NULL AND invoice.id IS NOT NULL THEN 'QUOTE_REFERENCE_MISSING_REVIEW_REQUIRED'
         WHEN upper(btrim(pinned_quote.source_reference)) = 'ISSUE-677-SYNTHETIC-2026-12-05'
           THEN 'HISTORICAL_SYNTHETIC_TEST_QUOTE_REVIEW_REQUIRED'
         WHEN pinned_quote.id IS NOT NULL THEN 'RECORDED_QUOTE_PURPOSE_REQUIRES_FINANCE_CONFIRMATION'
         ELSE 'NO_LINKED_RECEIVABLE_OR_QUOTE'
       END AS recorded_quote_purpose_observation,
       receipt_facts.confirmed_receipt_count AS observed_confirmed_receipt_count,
       receipt_facts.confirmed_allocation_count AS observed_confirmed_allocation_count,
       fx_facts.event_count AS observed_fx_event_count,
       target.known_cutover_hold,
       'NOT_EXPOSED_BY_FLOCK_FX_EVENT_SCHEMA' AS general_ledger_voucher_link_observation
FROM known_delivery target
LEFT JOIN brd_flock_documents d
  ON d.id = target.delivery_id AND d.company_code = 'COMP-LAO-AGRI'
  AND d.kind = 'SELL_HELD' AND d.status = 'POSTED'
LEFT JOIN brd_flock_sales_settlements s
  ON s.document_id = d.id AND s.company_code = d.company_code
LEFT JOIN fin_ar_invoices invoice
  ON invoice.ar_no = 'AR-FLOCK-' || d.id
  AND invoice.source_no = d.id
  AND invoice.company_code = d.company_code
  AND invoice.customer_code = s.customer_code
  AND invoice.currency_code = s.currency_code
  AND invoice.amount_original = s.amount
  AND invoice.source_type = 'MANUAL'
  AND invoice.status <> 'CANCELLED'
LEFT JOIN fin_flock_ar_fx_quotes pinned_quote ON pinned_quote.id = invoice.flock_fx_quote_id
LEFT JOIN LATERAL (
  SELECT COUNT(DISTINCT r.id) AS confirmed_receipt_count,
         COUNT(*) AS confirmed_allocation_count
  FROM fin_ar_receipt_allocations a
  JOIN fin_ar_receipts r ON r.id = a.receipt_id AND r.receipt_no = a.receipt_no
    AND r.status = 'CONFIRMED' AND r.company_code = invoice.company_code
    AND r.customer_code = invoice.customer_code AND r.currency_code = invoice.currency_code
  WHERE a.ar_invoice_id = invoice.id AND a.ar_no = invoice.ar_no AND a.currency_code = invoice.currency_code
) receipt_facts ON true
LEFT JOIN LATERAL (
  SELECT COUNT(*) AS event_count
  FROM fin_flock_ar_fx_events event
  WHERE event.invoice_id = invoice.id
) fx_facts ON true
ORDER BY target.delivery_id;
