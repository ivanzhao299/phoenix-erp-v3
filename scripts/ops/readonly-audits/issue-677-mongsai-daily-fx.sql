-- Compare the newly reported delivery with the previously accepted LAK delivery.
WITH requested_delivery(delivery_id) AS (
  VALUES ('f2b114d2-fd83-43c5-aaa9-9f2efe5c71be'), ('1030bdd4-a88c-4ba0-b764-302b20d30be8')
)
SELECT target.delivery_id, d.status AS delivery_status, d.business_date,
       s.company_code, s.customer_code, s.receipt_reference, s.currency_code, s.amount,
       period.state AS period_state, period.version AS period_version,
       daily_quote.rate_date AS daily_quote_date, daily_quote.revision AS daily_quote_revision,
       CASE
         WHEN s.document_id IS NULL THEN 'DELIVERY_OR_SETTLEMENT_MISSING'
         WHEN invoice.id IS NOT NULL THEN 'EXISTING'
         WHEN other_invoice.id IS NOT NULL THEN 'REVIEW_REQUIRED'
         WHEN period.state IS DISTINCT FROM 'OPEN' THEN 'FX_PERIOD_UNAVAILABLE'
         WHEN daily_quote.source_reference IS NULL THEN 'FX_QUOTE_MISSING'
         WHEN upper(btrim(daily_quote.source_reference)) = 'ISSUE-677-SYNTHETIC-2026-12-05' THEN 'FX_QUOTE_TEST_ONLY'
         WHEN greatest(s.amount, round(s.amount * daily_quote.rate, 2)) * 100 > 9007199254740991 THEN 'FX_AMOUNT_OUT_OF_RANGE'
         WHEN round(s.amount * daily_quote.rate, 2) = 0 THEN 'FX_AMOUNT_ROUNDS_TO_ZERO'
         ELSE 'DATE_AND_QUOTE_PRESENT'
       END AS finance_evidence,
       invoice.ar_no, invoice.collection_status, invoice.received_amount_original, invoice.balance_amount_original,
       invoice.amount_base, invoice.base_currency, pinned_quote.rate_date AS invoice_quote_date,
       pinned_quote.rate AS invoice_quote_rate
FROM requested_delivery target
LEFT JOIN brd_flock_documents d ON d.id = target.delivery_id AND d.company_code = 'COMP-LAO-AGRI'
  AND d.kind = 'SELL_HELD' AND d.status = 'POSTED'
LEFT JOIN brd_flock_sales_settlements s ON s.document_id = d.id AND s.company_code = d.company_code
LEFT JOIN fin_ar_invoices invoice ON invoice.ar_no = 'AR-FLOCK-' || d.id
  AND invoice.source_no = d.id AND invoice.company_code = d.company_code AND invoice.customer_code = s.customer_code
  AND invoice.currency_code = s.currency_code AND invoice.amount_original = s.amount AND invoice.status <> 'CANCELLED'
LEFT JOIN fin_flock_ar_fx_quotes pinned_quote ON pinned_quote.id = invoice.flock_fx_quote_id
LEFT JOIN LATERAL (
  SELECT i.id FROM fin_ar_invoices i
  WHERE i.ar_no = 'AR-FLOCK-' || d.id
     OR (i.company_code = d.company_code AND i.status <> 'CANCELLED'
        AND (i.source_no = d.id OR i.source_no = NULLIF(s.receipt_reference, '')
             OR i.invoice_no = NULLIF(s.receipt_reference, '')))
  LIMIT 1
) other_invoice ON true
LEFT JOIN LATERAL (
  SELECT q.rate_date, q.rate, q.revision, q.source_reference
  FROM fin_flock_ar_fx_quotes q
  WHERE q.company_code = s.company_code AND q.rate_date = d.business_date
  ORDER BY q.revision DESC LIMIT 1
) daily_quote ON true
LEFT JOIN LATERAL (
  SELECT p.state, p.version FROM fin_flock_ar_fx_periods p
  WHERE p.company_code = s.company_code AND p.period_month = date_trunc('month', d.business_date)::date
  ORDER BY p.version DESC LIMIT 1
) period ON true
ORDER BY target.delivery_id;
