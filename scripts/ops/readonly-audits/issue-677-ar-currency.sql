-- Account currency comes from the historical cash movement, not current account master data.
SELECT r.company_code,
       COUNT(*) AS confirmed_allocations,
       COUNT(*) FILTER (WHERE r.currency_code IS DISTINCT FROM i.currency_code
                         OR a.currency_code IS DISTINCT FROM i.currency_code) AS allocation_currency_mismatches,
       COUNT(*) FILTER (WHERE r.company_code IS DISTINCT FROM i.company_code) AS allocation_company_mismatches,
       COUNT(*) FILTER (WHERE NULLIF(btrim(r.customer_code), '') IS NOT NULL
                         AND NULLIF(btrim(i.customer_code), '') IS NOT NULL
                         AND r.customer_code IS DISTINCT FROM i.customer_code) AS allocation_customer_mismatches,
       COUNT(*) FILTER (WHERE NULLIF(btrim(r.customer_code), '') IS NULL
                         OR NULLIF(btrim(i.customer_code), '') IS NULL) AS allocations_without_customer_code
FROM fin_ar_receipt_allocations a
JOIN fin_ar_receipts r ON r.id = a.receipt_id AND r.status = 'CONFIRMED'
JOIN fin_ar_invoices i ON i.id = a.ar_invoice_id
GROUP BY r.company_code
ORDER BY r.company_code;

SELECT r.company_code,
       COUNT(*) AS confirmed_receipt_cash_movements,
       COUNT(*) FILTER (WHERE t.currency_code IS DISTINCT FROM r.currency_code) AS account_currency_mismatches
FROM fin_cash_transactions t
JOIN fin_ar_receipts r ON r.id = t.source_id AND r.status = 'CONFIRMED'
WHERE t.source_type = 'AR_RECEIPT' AND t.direction = 'IN'
GROUP BY r.company_code
ORDER BY r.company_code;

-- The authorized production original for issue #677. Use the invoice's own quote snapshot.
SELECT d.id AS delivery_id, s.receipt_reference, s.currency_code AS delivery_currency,
       s.amount AS delivery_amount, i.ar_no, i.status AS invoice_status, i.collection_status, i.currency_code AS invoice_currency,
       i.received_amount_original, i.balance_amount_original, i.amount_base, i.base_currency,
       q.rate_date, q.rate, q.revision AS quote_revision, p.state AS period_state, p.version AS period_version
FROM brd_flock_documents d
JOIN brd_flock_sales_settlements s ON s.document_id = d.id AND s.company_code = d.company_code
LEFT JOIN fin_ar_invoices i ON i.source_no = d.id AND i.company_code = d.company_code
  AND i.customer_code = s.customer_code AND i.currency_code = s.currency_code AND i.amount_original = s.amount
  AND i.ar_no = 'AR-FLOCK-' || d.id AND i.status <> 'CANCELLED'
LEFT JOIN fin_flock_ar_fx_quotes q ON q.id = i.flock_fx_quote_id
LEFT JOIN LATERAL (
  SELECT state, version FROM fin_flock_ar_fx_periods
  WHERE company_code = d.company_code AND period_month = date_trunc('month', d.business_date)::date
  ORDER BY version DESC LIMIT 1
) p ON true
WHERE d.id = '1030bdd4-a88c-4ba0-b764-302b20d30be8' AND d.company_code = 'COMP-LAO-AGRI'
  AND d.kind = 'SELL_HELD' AND d.status = 'POSTED';
