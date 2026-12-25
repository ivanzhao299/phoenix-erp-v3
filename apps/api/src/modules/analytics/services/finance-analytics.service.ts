import { financialCompanies } from './financial-scope';
import { activeCurrency, inventoryPriceEvidence, officialInventoryPredicate, officialInventoryCostAggregate } from '../../wms/official-inventory';
import { DataScopeContext } from '../../org/services/data-scope.service';
import { Injectable, ForbiddenException, BadRequestException } from '@nestjs/common';
import { InjectEntityManager } from '@nestjs/typeorm';
import { EntityManager } from 'typeorm';

export interface FinanceKpis {
  cashFlow:           { inflow: number|null; outflow: number|null; net: number|null };
  arAging:            Array<{ bucket: string; amount: number; count: number }>;
  apAging:            Array<{ bucket: string; amount: number; count: number }>;
  expenseByType:      Array<{ type: string; amount: number; count: number }>;
  profitStructure:    { basis: 'REVENUE_ESTIMATE'; revenue: number|null; cost: number|null; expense: number|null; profit: number|null };
  capitalOccupation:  { inventoryCurrency: string|null; receivableCurrency: string|null; receivable: number|null; valuationKey: string|null; inventory: number|null; total: number|null; costPendingBatches:number|null;costPendingQuantity:number|null;inventoryStatus:'UNAVAILABLE'|'PENDING'|'MIXED'|'AVAILABLE' };
  asOf: string;
}

/**
 * G6-B — 财务分析中心
 *
 * 6 个核心财务指标；按公司 / 项目 / 时间钻取。
 */
@Injectable()
export class FinanceAnalyticsService {
  constructor(@InjectEntityManager() private readonly em: EntityManager) {}

  private async safe<T = any>(sql: string, args: unknown[]): Promise<T[]|null> {
    try { return await this.em.query(sql, args); } catch (e: any) { console.error("[catch-audit] safe() SQL failed:", e?.message); return null; }
  }

  async compute(q: { companyCode?: string; dateFrom?: string; dateTo?: string }, scope?: DataScopeContext): Promise<FinanceKpis> {
    if (!scope) throw new ForbiddenException('缺少财务分析数据范围');
    if (q.companyCode !== undefined && (typeof q.companyCode !== 'string' || !q.companyCode.trim())) {
      throw new BadRequestException('公司筛选无效');
    }
    const args = [financialCompanies(scope, q.companyCode)];
    const cFilter = 'AND ($1::text[] IS NULL OR company_code=ANY($1))';

    // 现金流：进 = AR receipts, 出 = AP payments
    const inflowRows = await this.safe<{ v: string }>(
      `SELECT COALESCE(SUM(amount_original),0)::text AS v FROM fin_ar_receipts WHERE status='CONFIRMED' ${cFilter}`, args,
    );
    const outflowRows = await this.safe<{ v: string }>(
      `SELECT COALESCE(SUM(amount_original),0)::text AS v FROM prc2_payments WHERE status IN ('PAID','EXECUTED') ${cFilter}`, args,
    );
    const metric = (rows: { v: string | null }[] | null) => rows?.[0]?.v == null ? null : Number(rows[0].v);
    const inflow = metric(inflowRows);
    const outflow = metric(outflowRows);

    // AR 账龄
    const arAging = await this.safe<{ bucket: string; amount: string; count: string }>(
      `SELECT COALESCE(NULLIF(to_jsonb(fin_ar_invoices)->>'aging_bucket',''),'UNKNOWN') AS bucket, SUM(balance_amount_original)::text AS amount, COUNT(*)::text AS count
         FROM fin_ar_invoices WHERE COALESCE(collection_status,'UNRECEIVED') <> 'RECEIVED' ${cFilter}
         GROUP BY 1 ORDER BY 1`, args,
    );
    const apAging = await this.safe<{ bucket: string; amount: string; count: string }>(
      `SELECT COALESCE(NULLIF(to_jsonb(fin_ap_invoices)->>'aging_bucket',''),'UNKNOWN') AS bucket, SUM(balance_amount_original)::text AS amount, COUNT(*)::text AS count
         FROM fin_ap_invoices WHERE COALESCE(payment_status,'UNPAID') <> 'PAID' ${cFilter}
         GROUP BY 1 ORDER BY 1`, args,
    );

    // 费用结构
    const exp = await this.safe<{ expense_type: string; amount: string; count: string }>(
      `SELECT expense_type, SUM(amount_original)::text AS amount, COUNT(*)::text AS count
         FROM fin_expense_requests WHERE status IN ('APPROVED','REIMBURSED') ${cFilter}
         GROUP BY expense_type ORDER BY SUM(amount_original) DESC`, args,
    );

    const revRows = await this.safe<{ v: string }>(
      `SELECT COALESCE(SUM(total_amount),0)::text AS v FROM sal_sales_orders WHERE 1=1 ${cFilter}`, args,
    );
    const revenue = metric(revRows);
    const cost = revenue === null ? null : revenue * 0.7; // 简化：成本约为收入 70%
    const expenseSum = exp === null ? null : exp.reduce((s, e) => s + parseFloat(e.amount), 0);
    const profit = revenue === null || cost === null || expenseSum === null ? null : revenue - cost - expenseSum;

    const recRows = await this.safe<{ v: string|null; currency: string|null }>(
      `SELECT CASE WHEN count(DISTINCT currency_code) FILTER (WHERE balance_amount_original<>0)>1
        OR count(*) FILTER (WHERE balance_amount_original<>0 AND (${activeCurrency('fin_ar_invoices.currency_code')}) IS NOT TRUE)>0
        THEN NULL ELSE COALESCE(SUM(balance_amount_original),0)::text END AS v,
        min(currency_code) FILTER (WHERE balance_amount_original<>0) AS currency FROM fin_ar_invoices WHERE true ${cFilter}`, args,
    );
    const invRows = await this.safe<{ value:string|null;valuation_key:string|null;cost_pending_batches:number;cost_pending_quantity:string }>(
      `SELECT ${officialInventoryCostAggregate('inv_batches')} FROM inv_batches ${inventoryPriceEvidence('inv_batches')} WHERE ${officialInventoryPredicate('inv_batches')} ${cFilter}
       AND ($2::text[] IS NULL OR warehouse_code=ANY($2))`, [...args,scope.isGlobal ? null : scope.allowedWarehouseCodes ?? []],
    );
    const receivable = metric(recRows);
    const inv = invRows?.[0];
    const inventoryV = inv?.value == null ? null : Number(inv.value);

    const valuationKey = inventoryV === null ? null : inv?.valuation_key ?? null;
    const [basis,currency] = valuationKey ? JSON.parse(valuationKey) : [];
    const inventoryCurrency = basis === 'currency' ? currency : null;
    const receivableCurrency = receivable === null ? null : recRows?.[0]?.currency ?? null;
    const comparable = (inventoryV === 0 && !inventoryCurrency) || (receivable === 0 && !receivableCurrency)
      || (inventoryCurrency && inventoryCurrency === receivableCurrency);
    return {
      cashFlow: { inflow, outflow, net: inflow === null || outflow === null ? null : inflow - outflow },
      arAging:        (arAging ?? []).map(r => ({ bucket: r.bucket, amount: parseFloat(r.amount), count: parseInt(r.count, 10) })),
      apAging:        (apAging ?? []).map(r => ({ bucket: r.bucket, amount: parseFloat(r.amount), count: parseInt(r.count, 10) })),
      expenseByType:  (exp ?? []).map(r => ({ type: r.expense_type, amount: parseFloat(r.amount), count: parseInt(r.count, 10) })),
      profitStructure: { basis: 'REVENUE_ESTIMATE', revenue, cost, expense: expenseSum, profit },
      capitalOccupation: { inventoryCurrency, receivableCurrency, receivable, valuationKey, inventory: inventoryV,
        total: !comparable || inventoryV === null || receivable === null ? null : receivable + inventoryV,
        costPendingBatches: inv?.cost_pending_batches ?? null, costPendingQuantity: inv ? Number(inv.cost_pending_quantity) : null,
        inventoryStatus: !inv ? 'UNAVAILABLE' : inv.cost_pending_batches ? 'PENDING' : inventoryV === null ? 'MIXED' : 'AVAILABLE' },
      asOf: new Date().toISOString(),
    };
  }
}
