import { BadRequestException, ConflictException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';

export const flockFxCompany = 'COMP-LAO-AGRI';
export const flockFxCurrency = 'LAK';
export const flockFxBase = 'CNY';
export const authorizedFlockFxTestReference = 'ISSUE-677-SYNTHETIC-2026-12-05';
export const flockFxPilotStart = '2026-12-04';
export const flockFxPilotEnd = '2026-12-31';

export function isFlockFxPilotDate(day: string) {
  return day >= flockFxPilotStart && day <= flockFxPilotEnd;
}

export function isFlockFxTestQuote(quote: { source_reference?: string } | null | undefined) {
  return quote?.source_reference?.replace(/\s+/g, '').toUpperCase() === authorizedFlockFxTestReference;
}

export function requireFlockFxPilotDate(day: string) {
  if (!isFlockFxPilotDate(day)) throw new ConflictException('本试点仅开放孟赛 2026 年 12 月日报价');
  if (day > flockFxToday()) throw new ConflictException('不能批准未来日期的孟赛报价');
}

export function canUseFlockFx(company: string, currency: string, base: string) {
  return company === flockFxCompany && isFlockFxCurrencyPair(currency, base);
}

export function isFlockFxCurrencyPair(currency: string, base: string) {
  return currency === flockFxCurrency && base === flockFxBase;
}

// Once cut over, even a company on HOLD uses production-only quotes for existing receivables.
export async function usesFlockProductionFx(db: EntityManager, company: string) {
  return usesFlockRuntimeControls(db, company, flockFxCurrency);
}

export async function usesFlockRuntimeControls(db: EntityManager, company: string, currency: string) {
  const [schema] = await db.query("SELECT to_regclass('fin_flock_ar_currency_runtime_events') IS NOT NULL AS ready");
  if (!schema?.ready) return false;
  const [row] = await db.query(`SELECT EXISTS (SELECT 1 FROM fin_flock_ar_currency_runtime_events
    WHERE company_code=$1 AND currency_code=$2 AND action='ACTIVATED' AND effective_from<=$3) AS switched`,
  [company, currency, flockFxToday()]);
  return row?.switched === true;
}

export function normalizeFlockFxRate(input: string) {
  if (!/^\d{1,10}(?:\.\d{1,8})?$/.test(input) || !/[1-9]/.test(input)) {
    throw new BadRequestException('汇率须为正数，最多八位小数');
  }
  const [whole, fraction = ''] = input.split('.');
  return `${whole.replace(/^0+(?=\d)/, '')}.${fraction.padEnd(8, '0')}`;
}

export function requireFlockFxDate(input: string) {
  const date = new Date(input);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input) || !Number.isFinite(date.valueOf())
    || date.toISOString().slice(0, 10) !== input) {
    throw new BadRequestException('日期须为有效的 YYYY-MM-DD');
  }
  return input;
}

export function flockFxToday() {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Vientiane', dateStyle: 'short' }).format(new Date());
}

type FlockFxQuote = {
  id: string;
  company_code: string;
  rate: string;
  rate_date: string;
  revision: number;
  source_reference: string;
  control_purpose: string;
  approved_by: string;
  approved_at: string;
  request_key: string;
};

export async function hasFlockManualFxSchema(db: EntityManager) {
  const [schema] = await db.query("SELECT to_regclass('fin_flock_ar_fx_day_decisions') IS NOT NULL AS ready");
  return schema?.ready === true;
}

export async function readFlockFxDayDecision(db: EntityManager, company: string, day: string) {
  const [decision] = await db.query(`SELECT version,action FROM fin_flock_ar_fx_day_decisions
    WHERE company_code=$1 AND rate_date=$2::date ORDER BY version DESC LIMIT 1`,
  [company, day]) as Array<{ version: number; action: 'APPLY' | 'STOP' }>;
  return decision;
}

export async function findFlockFxQuote(
  db: EntityManager, company: string, day: string, productionOnly = false, includeFuture = false,
) {
  if (productionOnly && !includeFuture && day > flockFxToday()) return undefined;
  if (await hasFlockManualFxSchema(db)) {
    if (productionOnly) {
      const [quote] = await db.query(`SELECT id::text,company_code,rate::text,rate_date::text,revision,
          source_reference,control_purpose,approved_by,approved_at::text,request_key
        FROM fin_flock_ar_fx_production_daily_quotes
        WHERE company_code=$1 AND rate_date=$2::date`, [company, day]) as FlockFxQuote[];
      return quote;
    }
    if ((await readFlockFxDayDecision(db, company, day))?.action === 'STOP') return undefined;
  }
  const [quote] = await db.query(`
    SELECT id::text,company_code,rate::text,rate_date::text,revision,source_reference,approved_by,approved_at::text,
      COALESCE(to_jsonb(q)->>'control_purpose', 'LEGACY_UNVERIFIED') AS control_purpose,
      COALESCE(to_jsonb(q)->>'request_key','') AS request_key
    FROM fin_flock_ar_fx_quotes q WHERE company_code=$1 AND rate_date=$2
      AND COALESCE(to_jsonb(q)->>'control_purpose', 'LEGACY_UNVERIFIED')=$3
    ORDER BY revision DESC LIMIT 1
  `, [company, day, productionOnly ? 'PRODUCTION' : 'LEGACY_UNVERIFIED']) as FlockFxQuote[];
  if (productionOnly && isFlockFxTestQuote(quote)) return undefined;
  return quote;
}

export async function isFlockFxSchemaReady(db: EntityManager) {
  const [schema] = await db.query("SELECT to_regclass('fin_flock_ar_fx_periods') IS NOT NULL AS ready");
  return schema.ready === true;
}

export async function requireFlockFxSchema(db: EntityManager) {
  if (!await isFlockFxSchemaReady(db)) throw new ConflictException('孟赛 LAK 试点尚未启用');
}

// Serializes changes to the latest approved quote with creation/confirmation using the same day.
export async function lockFlockFxQuote(db: EntityManager, company: string, day: string) {
  await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`flock-ar-fx:${company}:${day}`]);
}

export async function readFlockFxPeriod(db: EntityManager, company: string, day: string, writing = false, productionOnly = false) {
  const month = day.slice(0, 7) + '-01';
  if (writing) await lockFlockFxPeriodChange(db, company, month);
  const [period] = await db.query(`
    SELECT version,state,source_reference FROM fin_flock_ar_fx_periods p WHERE company_code=$1 AND period_month=$2
      AND COALESCE(to_jsonb(p)->>'control_purpose', 'LEGACY_UNVERIFIED')=$3
    ORDER BY version DESC LIMIT 1
  `, [company, month, productionOnly ? 'PRODUCTION' : 'LEGACY_UNVERIFIED']) as
      Array<{ version: number; state: 'OPEN' | 'CLOSED'; source_reference: string }>;
  return period;
}

export async function findFlockFxPeriod(db: EntityManager, company: string, day: string, writing = false, productionOnly = false) {
  const period = await readFlockFxPeriod(db, company, day, writing, productionOnly);
  return period?.state === 'OPEN' ? period : undefined;
}

export async function lockFlockFxPeriodChange(db: EntityManager, company: string, month: string) {
  await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`flock-ar-fx-period:${company}:${month}`]);
}

export async function lockFlockFxPeriod(db: EntityManager, company: string, invoiceDay: string, postingDay: string,
  productionOnly = false) {
  requireFlockFxDate(postingDay);
  if (postingDay < invoiceDay || postingDay > flockFxToday() || postingDay.slice(0, 7) !== invoiceDay.slice(0, 7)) {
    throw new ConflictException('本试点仅在同一开放期间核销或冲销外币应收，跨期请交财务核对');
  }
  return requireOpenFlockFxPeriod(db, company, postingDay, productionOnly);
}

export async function requireOpenFlockFxPeriod(db: EntityManager, company: string, day: string, productionOnly = false) {
  const period = await findFlockFxPeriod(db, company, day, true, productionOnly);
  if (!period) throw new ConflictException('外币应收记账期间未开放');
  return period;
}

export async function flockFxPostingAmounts(db: EntityManager, receiptAmount: string, rate: string,
  outstanding: string, carrying: string) {
  const [amounts] = await db.query(`
    WITH measured AS (
      SELECT round($1::numeric * $2::numeric, 2) AS cash_base,
        CASE WHEN $1::numeric=$3::numeric THEN $4::numeric
          ELSE round($4::numeric * $1::numeric / $3::numeric, 2) END AS ar_release_base
    )
    SELECT cash_base::text, ar_release_base::text, (cash_base-ar_release_base)::text AS fx_difference
    FROM measured
  `, [receiptAmount, rate, outstanding, carrying]) as Array<{ cash_base: string; ar_release_base: string; fx_difference: string }>;
  return amounts;
}

// Call while holding the receivable row lock. A later event may already have
// allocated the remaining carrying amount, including the final rounding cent.
export async function assertFlockFxEventOrder(db: EntityManager, invoiceId: string, postingDay: string) {
  const [later] = await db.query(`SELECT 1 FROM fin_flock_ar_fx_events
    WHERE invoice_id=$1 AND posting_date>$2 LIMIT 1`, [invoiceId, postingDay]);
  if (later) throw new ConflictException('该应收已有更晚日期的核销或冲销，请交财务核对入账顺序');
}
