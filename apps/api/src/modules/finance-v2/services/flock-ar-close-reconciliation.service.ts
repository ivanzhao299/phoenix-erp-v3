import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

const BUSINESS_TIME_ZONE = 'Asia/Vientiane';
const BASE_CURRENCY = 'CNY';

interface DataScopeContext {
  isGlobal?: boolean;
  allowedCompanyCodes?: string[];
}

type ReadinessBlocker =
  | 'AR_CLOSE_SNAPSHOT_NOT_VERIFIED'
  | 'CASH_CLOSE_NOT_RECONCILED'
  | 'GL_VOUCHER_LINKAGE_UNAVAILABLE';

export interface FlockArCloseEvidenceCounts {
  invoiceCount: number;
  receiptRecordCount: number;
  receiptsWithInboundCashEvidenceCount: number;
  receiptRecordsWithoutInboundCashEvidenceCount: number;
  allocationCount: number;
  cashTransactionCount: number;
  arReceiptCashTransactionCount: number;
  flockFxEventCount: number;
  arLedgerSnapshotCount: number;
}

export interface FlockArCloseIntegrityCounts {
  postedReceiptsMissingAllocationCount: number;
  postedReceiptAllocationMismatchCount: number;
  postedReceiptAllocationBrokenLinkCount: number;
  postedReceiptCashTransactionOutsideMonthCount: number;
  postedReceiptCashTransactionMismatchCount: number;
  flockFxReceiptsMissingEventCount: number;
  flockFxEventsWithBrokenLinkCount: number;
  orphanArReceiptCashTransactionCount: number;
}

interface CountRow {
  invoiceCount?: string | number;
  receiptRecordCount?: string | number;
  receiptsWithInboundCashEvidenceCount?: string | number;
  receiptRecordsWithoutInboundCashEvidenceCount?: string | number;
  allocationCount?: string | number;
  cashTransactionCount?: string | number;
  arReceiptCashTransactionCount?: string | number;
  flockFxEventCount?: string | number;
  arLedgerSnapshotCount?: string | number;
  postedReceiptsMissingAllocationCount?: string | number;
  postedReceiptAllocationMismatchCount?: string | number;
  postedReceiptAllocationBrokenLinkCount?: string | number;
  postedReceiptCashTransactionOutsideMonthCount?: string | number;
  postedReceiptCashTransactionMismatchCount?: string | number;
  flockFxReceiptsMissingEventCount?: string | number;
  flockFxEventsWithBrokenLinkCount?: string | number;
  orphanArReceiptCashTransactionCount?: string | number;
}

/**
 * Read-only close preflight for flock AR. It reports source-event coverage and
 * broken links; it deliberately does not calculate a historical closing balance
 * from mutable invoice/account balances or create a GL posting.
 */
@Injectable()
export class FlockArCloseReconciliationService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly cls: ClsService,
  ) {}

  async preflight(companyCode: string, periodMonth: string) {
    this.validateCompanyCode(companyCode);
    this.validatePeriodMonth(periodMonth);
    this.assertCompanyScope(companyCode);

    const periodStart = `${periodMonth}-01`;
    const nextMonthStart = `${this.nextMonth(periodMonth)}-01`;
    const params = [companyCode, periodStart, nextMonthStart, BUSINESS_TIME_ZONE];

    const [invoiceRows, receiptRows, cashRows, fxRows, ledgerRows] = await this.dataSource.transaction(
      'REPEATABLE READ', async manager => {
        await manager.query('SET TRANSACTION READ ONLY');
        const invoiceRows = await manager.query(
        `SELECT COUNT(*)::int AS "invoiceCount"
         FROM fin_ar_invoices
         WHERE company_code=$1
           AND COALESCE(invoice_date, (created_at AT TIME ZONE $4)::date) >= $2::date
           AND COALESCE(invoice_date, (created_at AT TIME ZONE $4)::date) < $3::date`,
        params,
        ) as CountRow[];
        const receiptRows = await manager.query(
        `WITH period_receipts AS (
           SELECT r.id, r.receipt_no, r.customer_code, r.amount_original, r.currency_code, r.flock_fx_quote_id
           FROM fin_ar_receipts r
           WHERE r.company_code=$1
             AND r.receipt_date >= $2::date AND r.receipt_date < $3::date
         ), receipt_evidence AS (
           SELECT r.id, r.amount_original, r.flock_fx_quote_id,
             COALESCE(a.allocation_count, 0)::int AS allocation_count,
             COALESCE(a.allocated_original, 0)::numeric AS allocated_original,
             COALESCE(a.broken_link_count, 0)::int AS allocation_broken_link_count,
             COALESCE(t.cash_count, 0)::int AS cash_count,
             COALESCE(t.cash_in_count, 0)::int AS cash_in_count,
             COALESCE(t.cash_in_month_count, 0)::int AS cash_in_month_count,
             COALESCE(t.cash_match_count, 0)::int AS cash_match_count,
             COALESCE(t.cash_missing_fx_event_count, 0)::int AS cash_missing_fx_event_count
           FROM period_receipts r
           LEFT JOIN LATERAL (
             SELECT COUNT(*) AS allocation_count,
               SUM(x.allocated_amount_original) AS allocated_original,
               COUNT(*) FILTER (WHERE i.id IS NULL OR i.company_code<>$1
                 OR i.currency_code<>r.currency_code OR i.customer_code IS DISTINCT FROM r.customer_code
                 OR x.ar_no<>i.ar_no OR x.receipt_no<>r.receipt_no) AS broken_link_count
             FROM fin_ar_receipt_allocations x
             LEFT JOIN fin_ar_invoices i ON i.id=x.ar_invoice_id
             WHERE x.receipt_id=r.id
           ) a ON TRUE
           LEFT JOIN LATERAL (
             SELECT COUNT(*) AS cash_count,
               COUNT(*) FILTER (WHERE t.direction='IN') AS cash_in_count,
               COUNT(*) FILTER (WHERE t.txn_date >= ($2::date::timestamp AT TIME ZONE $4)
                 AND t.txn_date < ($3::date::timestamp AT TIME ZONE $4)) AS cash_in_month_count,
               COUNT(*) FILTER (WHERE t.direction='IN' AND t.currency_code=r.currency_code
                 AND t.amount=r.amount_original AND t.source_no=r.receipt_no) AS cash_match_count,
               COUNT(*) FILTER (WHERE NOT EXISTS (
                 SELECT 1 FROM fin_flock_ar_fx_events f WHERE f.cash_transaction_id=t.id
               )) AS cash_missing_fx_event_count
             FROM fin_cash_transactions t
             WHERE t.company_code=$1 AND t.source_type='AR_RECEIPT' AND t.source_id=r.id
           ) t ON TRUE
         )
         SELECT
           (SELECT COUNT(*)::int FROM period_receipts) AS "receiptRecordCount",
           COUNT(*) FILTER (WHERE cash_in_count>0)::int AS "receiptsWithInboundCashEvidenceCount",
           COUNT(*) FILTER (WHERE cash_in_count=0)::int AS "receiptRecordsWithoutInboundCashEvidenceCount",
           COALESCE(SUM(allocation_count) FILTER (WHERE cash_in_count>0),0)::int AS "allocationCount",
           COALESCE((SELECT SUM(cash_count)::int FROM receipt_evidence),0) AS "arReceiptCashTransactionCount",
           COUNT(*) FILTER (WHERE cash_in_count>0 AND allocation_count=0)::int AS "postedReceiptsMissingAllocationCount",
           COUNT(*) FILTER (WHERE cash_in_count>0 AND allocation_count>0 AND allocated_original<>amount_original)::int
             AS "postedReceiptAllocationMismatchCount",
           COALESCE(SUM(allocation_broken_link_count) FILTER (WHERE cash_in_count>0),0)::int
             AS "postedReceiptAllocationBrokenLinkCount",
           COUNT(*) FILTER (WHERE cash_in_count>0 AND cash_count>cash_in_month_count)::int
             AS "postedReceiptCashTransactionOutsideMonthCount",
           COUNT(*) FILTER (WHERE cash_in_count>0 AND (cash_in_count<>1 OR cash_match_count<>1))::int
             AS "postedReceiptCashTransactionMismatchCount",
           COUNT(*) FILTER (WHERE flock_fx_quote_id IS NOT NULL AND cash_in_count>0
             AND cash_missing_fx_event_count>0)::int
             AS "flockFxReceiptsMissingEventCount"
         FROM receipt_evidence`,
        params,
        ) as CountRow[];
        const cashRows = await manager.query(
        `SELECT COUNT(*)::int AS "cashTransactionCount",
           COUNT(*) FILTER (WHERE t.source_type='AR_RECEIPT')::int AS "arReceiptCashTransactionCount",
           COUNT(*) FILTER (WHERE t.source_type='AR_RECEIPT' AND r.id IS NULL)::int
             AS "orphanArReceiptCashTransactionCount"
         FROM fin_cash_transactions t
         LEFT JOIN fin_ar_receipts r ON r.id=t.source_id AND r.company_code=t.company_code
         WHERE t.company_code=$1
           AND t.txn_date >= ($2::date::timestamp AT TIME ZONE $4)
           AND t.txn_date < ($3::date::timestamp AT TIME ZONE $4)`,
        params,
        ) as CountRow[];
        const fxRows = await manager.query(
        `SELECT COUNT(*)::int AS "flockFxEventCount",
           COUNT(*) FILTER (WHERE r.id IS NULL OR a.id IS NULL OR i.id IS NULL OR t.id IS NULL
             OR q.id IS NULL OR r.company_code<>$1 OR t.company_code<>$1 OR i.company_code<>$1
             OR t.source_type<>'AR_RECEIPT' OR t.source_id<>f.receipt_id
             OR a.receipt_id<>f.receipt_id OR a.ar_invoice_id<>f.invoice_id
             OR q.company_code<>r.company_code OR r.flock_fx_quote_id<>f.receipt_quote_id
             OR t.account_id<>f.account_id OR t.currency_code<>r.currency_code
             OR t.direction<>f.direction OR ABS(t.amount)<>r.amount_original
             OR (t.txn_date AT TIME ZONE $4)::date<>f.posting_date
             OR a.allocated_amount_base<>ABS(f.ar_release_base)
             OR f.fx_difference<>f.cash_base-f.ar_release_base)::int
             AS "flockFxEventsWithBrokenLinkCount"
         FROM fin_flock_ar_fx_events f
         LEFT JOIN fin_ar_receipts r ON r.id=f.receipt_id
         LEFT JOIN fin_ar_receipt_allocations a ON a.id=f.allocation_id
         LEFT JOIN fin_ar_invoices i ON i.id=f.invoice_id
         LEFT JOIN fin_cash_transactions t ON t.id=f.cash_transaction_id
         LEFT JOIN fin_flock_ar_fx_quotes q ON q.id=f.receipt_quote_id
         WHERE r.company_code=$1 AND f.posting_date >= $2::date AND f.posting_date < $3::date`,
        params,
        ) as CountRow[];
        const ledgerRows = await manager.query(
        `SELECT COUNT(*)::int AS "arLedgerSnapshotCount"
         FROM fin_ar_ledger
         WHERE company_code=$1 AND period_date >= $2::date AND period_date < $3::date`,
        params.slice(0, 3),
        ) as CountRow[];
        return [invoiceRows, receiptRows, cashRows, fxRows, ledgerRows] as const;
      },
    );

    const receipt = receiptRows[0] ?? {};
    const cash = cashRows[0] ?? {};
    const fx = fxRows[0] ?? {};
    const counts: FlockArCloseEvidenceCounts = {
      invoiceCount: this.count(invoiceRows[0]?.invoiceCount),
      receiptRecordCount: this.count(receipt.receiptRecordCount),
      receiptsWithInboundCashEvidenceCount: this.count(receipt.receiptsWithInboundCashEvidenceCount),
      receiptRecordsWithoutInboundCashEvidenceCount: this.count(receipt.receiptRecordsWithoutInboundCashEvidenceCount),
      allocationCount: this.count(receipt.allocationCount),
      cashTransactionCount: this.count(cash.cashTransactionCount),
      arReceiptCashTransactionCount: this.count(cash.arReceiptCashTransactionCount),
      flockFxEventCount: this.count(fx.flockFxEventCount),
      arLedgerSnapshotCount: this.count(ledgerRows[0]?.arLedgerSnapshotCount),
    };
    const integrity: FlockArCloseIntegrityCounts = {
      postedReceiptsMissingAllocationCount: this.count(receipt.postedReceiptsMissingAllocationCount),
      postedReceiptAllocationMismatchCount: this.count(receipt.postedReceiptAllocationMismatchCount),
      postedReceiptAllocationBrokenLinkCount: this.count(receipt.postedReceiptAllocationBrokenLinkCount),
      postedReceiptCashTransactionOutsideMonthCount: this.count(receipt.postedReceiptCashTransactionOutsideMonthCount),
      postedReceiptCashTransactionMismatchCount: this.count(receipt.postedReceiptCashTransactionMismatchCount),
      flockFxReceiptsMissingEventCount: this.count(receipt.flockFxReceiptsMissingEventCount),
      flockFxEventsWithBrokenLinkCount: this.count(fx.flockFxEventsWithBrokenLinkCount),
      orphanArReceiptCashTransactionCount: this.count(cash.orphanArReceiptCashTransactionCount),
    };

    return {
      companyCode,
      periodMonth,
      timeZone: BUSINESS_TIME_ZONE,
      baseCurrency: BASE_CURRENCY,
      periodBounds: {
        startsAt: `${periodStart}T00:00:00+07:00`,
        endsAtExclusive: `${nextMonthStart}T00:00:00+07:00`,
      },
      counts,
      integrity,
      readiness: 'BLOCKED' as const,
      blockers: [
        'AR_CLOSE_SNAPSHOT_NOT_VERIFIED',
        'CASH_CLOSE_NOT_RECONCILED',
        'GL_VOUCHER_LINKAGE_UNAVAILABLE',
      ] satisfies ReadinessBlocker[],
      limitations: [
        '本结果只核对期间事件数量与关联完整性，不代表期末应收或现金余额。',
        '应收发票及账户当前余额会变更，系统没有可供本检查使用的完整期间期末快照。',
        'FX 事件没有总账凭证编号、科目及过账状态；不可据此认定已过账。',
        '当前应收收款模型不支持跨期未分配收款及次月核销；本检查不会改变该行为。',
      ],
      actions: [
        'PROVIDE_VERIFIED_AR_PERIOD_CLOSE_SNAPSHOT',
        'PROVIDE_CASH_ACCOUNT_PERIOD_RECONCILIATION',
        'LINK_AND_VERIFY_GL_VOUCHERS',
      ],
    };
  }

  private assertCompanyScope(companyCode: string): void {
    const scope = (this.cls.get('dataScope') as DataScopeContext | undefined) ?? {};
    if (!scope.isGlobal && !scope.allowedCompanyCodes?.includes(companyCode)) {
      throw new ForbiddenException(`无权查看公司 ${companyCode} 的关账预检`);
    }
  }

  private validateCompanyCode(companyCode: string): void {
    if (typeof companyCode !== 'string' || !companyCode.trim() || companyCode !== companyCode.trim()) {
      throw new BadRequestException('companyCode 必填且不能包含首尾空格');
    }
  }

  private validatePeriodMonth(periodMonth: string): void {
    if (typeof periodMonth !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(periodMonth)
      || Number(periodMonth.slice(0, 4)) === 0) {
      throw new BadRequestException('periodMonth 格式应为 YYYY-MM');
    }
  }

  private nextMonth(periodMonth: string): string {
    const [year, month] = periodMonth.split('-').map(Number);
    const nextYear = month === 12 ? year + 1 : year;
    const nextMonth = month === 12 ? 1 : month + 1;
    return `${String(nextYear).padStart(4, '0')}-${String(nextMonth).padStart(2, '0')}`;
  }

  private count(value: string | number | undefined): number {
    const count = Number(value ?? 0);
    return Number.isSafeInteger(count) && count >= 0 ? count : 0;
  }
}
