-- Read-only acceptance for the first 30-day LAK rate the operator authorized.
WITH finance_day AS (
  SELECT (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Vientiane')::date AS day
), company(company_code) AS (
  VALUES ('COMP-LAO-AGRI'), ('COMP-LAO-XINGCHI'), ('COMP-LAO-FOOD')
), currency(currency_code) AS (
  VALUES ('CNY'), ('LAK')
)
SELECT company.company_code, currency.currency_code, finance_day.day AS finance_date,
       COALESCE(runtime.action, 'LEGACY') AS runtime_state,
       runtime.effective_from AS runtime_effective_date,
       EXISTS (SELECT 1 FROM fin_cash_accounts account
         WHERE account.company_code=company.company_code AND account.currency_code=currency.currency_code
           AND account.status='ACTIVE') AS active_currency_account,
       COALESCE(period.state='OPEN', false) AS production_period_open,
       CASE WHEN currency.currency_code='LAK' THEN today_quote.id IS NOT NULL END AS production_quote_today,
       CASE WHEN currency.currency_code='LAK' THEN first_lak.day END AS first_lak_activation,
       CASE WHEN currency.currency_code='LAK' AND first_lak.day IS NOT NULL
            THEN first_lak.day+29 END AS first_rate_last_date,
       CASE WHEN currency.currency_code='LAK' AND first_lak.day IS NOT NULL
            THEN coverage.approved_days END AS covered_days_at_approved_rate,
       CASE WHEN currency.currency_code='LAK' AND first_lak.day IS NOT NULL
            THEN coverage.open_days END AS covered_days_in_open_periods
FROM company CROSS JOIN currency CROSS JOIN finance_day
LEFT JOIN LATERAL (
  SELECT event.action,event.effective_from
  FROM fin_flock_ar_currency_runtime_events event
  WHERE event.company_code=company.company_code AND event.currency_code=currency.currency_code
    AND event.effective_from<=finance_day.day
  ORDER BY event.effective_from DESC,event.event_version DESC LIMIT 1
) runtime ON true
LEFT JOIN LATERAL (
  SELECT p.state FROM fin_flock_ar_fx_periods p
  WHERE p.company_code=company.company_code AND p.period_month=date_trunc('month',finance_day.day)::date
    AND p.control_purpose='PRODUCTION'
  ORDER BY p.version DESC LIMIT 1
) period ON true
LEFT JOIN fin_flock_ar_fx_production_daily_quotes today_quote
  ON currency.currency_code='LAK' AND today_quote.company_code=company.company_code
  AND today_quote.rate_date=finance_day.day
LEFT JOIN LATERAL (
  SELECT MIN(event.effective_from) AS day FROM fin_flock_ar_currency_runtime_events event
  WHERE currency.currency_code='LAK' AND event.company_code=company.company_code
    AND event.currency_code='LAK' AND event.action='ACTIVATED' AND event.effective_from<=finance_day.day
) first_lak ON true
LEFT JOIN LATERAL (
  SELECT COUNT(*) FILTER (WHERE quote.approval_event_id IS NOT NULL AND quote.rate=0.00030) AS approved_days,
         COUNT(*) FILTER (WHERE quote.approval_event_id IS NOT NULL AND quote.rate=0.00030
                          AND active_period.state='OPEN') AS open_days
  FROM fin_flock_ar_fx_production_daily_quotes quote
  LEFT JOIN LATERAL (
    SELECT p.state FROM fin_flock_ar_fx_periods p
    WHERE p.company_code=quote.company_code AND p.period_month=date_trunc('month',quote.rate_date)::date
      AND p.control_purpose='PRODUCTION'
    ORDER BY p.version DESC LIMIT 1
  ) active_period ON true
  WHERE quote.company_code=company.company_code AND quote.rate_date BETWEEN first_lak.day AND first_lak.day+29
) coverage ON true
ORDER BY company.company_code,currency.currency_code;
