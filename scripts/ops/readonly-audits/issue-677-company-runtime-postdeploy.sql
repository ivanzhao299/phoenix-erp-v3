-- Company rollout evidence using the shared Laos business date.
SELECT COUNT(*) = 2 AS runtime_migrations_recorded
FROM migrations
WHERE name IN ('FlockArCompanyFxControls1796731300000','FlockArRuntimeActivations1796731400000');

WITH finance_day AS (
  SELECT (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Vientiane')::date AS day
), currencies(currency_code) AS (VALUES ('CNY'),('LAK'))
SELECT company.org_code AS company_code, currency.currency_code, today.day AS finance_date,
       COALESCE(runtime.action, 'LEGACY') AS runtime_state,
       runtime.effective_from AS runtime_effective_date,
       EXISTS (SELECT 1 FROM fin_cash_accounts account
         WHERE account.company_code=company.org_code AND account.currency_code=currency.currency_code
           AND account.status='ACTIVE') AS active_currency_account,
       COALESCE(period.state='OPEN', false) AS production_period_open,
       CASE WHEN currency.currency_code='LAK' THEN quote.revision IS NOT NULL END AS production_daily_quote_exists,
       CASE WHEN currency.currency_code='LAK' THEN quote.revision END AS daily_quote_revision
FROM sys_organizations company
CROSS JOIN currencies currency
CROSS JOIN finance_day today
LEFT JOIN LATERAL (
  SELECT e.action,e.effective_from FROM fin_flock_ar_currency_runtime_events e
  WHERE e.company_code=company.org_code AND e.currency_code=currency.currency_code AND e.effective_from<=today.day
  ORDER BY e.effective_from DESC,e.event_version DESC LIMIT 1
) runtime ON true
LEFT JOIN LATERAL (
  SELECT p.state FROM fin_flock_ar_fx_periods p
  WHERE p.company_code=company.org_code AND p.period_month=date_trunc('month',today.day)::date
    AND p.control_purpose='PRODUCTION'
  ORDER BY p.version DESC LIMIT 1
) period ON true
LEFT JOIN LATERAL (
  SELECT q.revision FROM fin_flock_ar_fx_quotes q
  WHERE currency.currency_code='LAK' AND q.company_code=company.org_code AND q.rate_date=today.day
    AND q.control_purpose='PRODUCTION'
  ORDER BY q.revision DESC LIMIT 1
) quote ON true
WHERE company.org_type='COMPANY' AND company.status='ACTIVE'
ORDER BY company.org_code, currency.currency_code;
