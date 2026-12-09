import {
  Injectable, Logger, NotFoundException,
  ForbiddenException, BadRequestException, ConflictException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import { ClsService }       from 'nestjs-cls';
import { hasPerm } from '../../../auth/permissions.util';
import { flockArNumber, flockMoneyCents, isFlockArNumber } from './flock-ar-receipts';
import { resolveFlockArCompanyEligibility, flockArCompanyPolicies } from './flock-ar-company-policy';
import { authorizedFlockFxTestReference, canUseFlockFx, findFlockFxQuote, flockFxBase, flockFxCompany, flockFxToday,
  hasFlockManualFxSchema, isFlockFxCurrencyPair, isFlockFxPilotDate, isFlockFxSchemaReady, isFlockFxTestQuote,
  lockFlockFxPeriodChange, lockFlockFxQuote, normalizeFlockFxRate,
  readFlockFxDayDecision, readFlockFxPeriod, requireFlockFxDate, requireFlockFxPilotDate, requireFlockFxSchema,
  requireOpenFlockFxPeriod, usesFlockProductionFx, usesFlockRuntimeControls } from './flock-ar-fx';
import type { ApproveFlockFxQuoteDto, SetFlockFxPeriodDto } from '../dto/ar-receipt.dto';
import type { DataScopeContext } from '../../org/services/data-scope.service';
import {
  CreateArInvoiceDto,
  UpdateArInvoiceDto,
  QueryArInvoiceDto,
  CancelArInvoiceDto,
} from '../dto/ar-invoice.dto';

/**
 * ArInvoicesService — Finance V2 Phase 2 AR Runtime
 *
 * 正式 AR Runtime，基于 fin_ar_invoices。
 * DataScope：所有列表接口严格按当前用户 companyCodes 过滤。
 * assertOwnership：详情/写操作验证 company_code 在 DataScope 范围内。
 */
@Injectable()
export class ArInvoicesService {
  private readonly logger = new Logger(ArInvoicesService.name);

  constructor(
    @InjectDataSource()
    private readonly ds: DataSource,
    private readonly cls: ClsService,
  ) {}

  // ── 内部工具 ──────────────────────────────────────────────────────────────

  private currentUser() {
    const u = this.cls.get('user') as any;
    const scope = this.cls.get<DataScopeContext | undefined>('dataScope');
    return {
      userId:       String(u?.userId ?? u?.id ?? '0'),
      roles:        (u?.roles ?? (u?.role ? [u.role] : [])) as string[],
      companyCodes: (scope?.allowedCompanyCodes ?? u?.companyCodes ?? []) as string[],
      projectCodes: (scope?.allowedProjectCodes ?? u?.projectCodes ?? []) as string[],
      scopeLevel:   scope?.scopeLevel ?? u?.scopeLevel ?? 'SELF',
      scopeAll:     scope ? !!scope.isGlobal : !!(u?.scopeAll),
    };
  }

  private assertWritableOwnership(companyCode?: string | null, projectCode?: string | null): void {
    const user = this.currentUser();
    if (user.scopeAll) return;
    if (!companyCode) throw new ForbiddenException('无权写入 AR Invoice（缺少公司归属）');
    if (!user.companyCodes.length) throw new ForbiddenException('无权写入 AR Invoice（数据范围未配置）');
    if (!user.companyCodes.includes(companyCode)) {
      throw new ForbiddenException(`无权写入公司 ${companyCode} 的 AR Invoice`);
    }
    if (user.scopeLevel === 'PROJECT' && user.projectCodes.length > 0) {
      if (!projectCode) throw new ForbiddenException('无权写入 AR Invoice（缺少项目归属）');
      if (!user.projectCodes.includes(projectCode)) {
        throw new ForbiddenException(`无权写入项目 ${projectCode} 的 AR Invoice`);
      }
    }
  }

  /** 生成 AR 编号 AR-YYYYMM-XXXXX */
  async genArNo(): Promise<string> {
    const ym     = new Date().toISOString().slice(0, 7).replace('-', '');
    const prefix = `AR-${ym}-`;
    const row    = await this.ds.query(
      `SELECT COUNT(*) AS cnt FROM fin_ar_invoices WHERE ar_no LIKE $1`,
      [`${prefix}%`],
    );
    const seq = String(Number(row[0]?.cnt ?? 0) + 1).padStart(5, '0');
    return `${prefix}${seq}`;
  }

  /** assertOwnership：确认 AR 的 company_code 在当前用户 DataScope 内 */
  async assertOwnership(arId: string): Promise<any> {
    const rows = await this.ds.query(
      `SELECT id, ar_no, company_code, project_code, status, collection_status,
              amount_original, received_amount_original, balance_amount_original,
              currency_code, customer_name
       FROM fin_ar_invoices WHERE id = $1`,
      [arId],
    );
    if (!rows.length) throw new NotFoundException(`AR Invoice #${arId} 不存在`);
    const inv  = rows[0];
    const user = this.currentUser();
    if (!user.scopeAll && user.scopeLevel==='PROJECT' && isFlockArNumber(inv.ar_no)) throw new ForbiddenException('无权访问公司级鸡群应收');
    if (!user.scopeAll && user.companyCodes.length === 0) {
      throw new ForbiddenException('无权访问 AR Invoice（数据范围未配置）');
    }
    if (!user.scopeAll && !user.companyCodes.includes(inv.company_code)) {
      throw new ForbiddenException(`无权访问公司 ${inv.company_code} 的 AR Invoice`);
    }
    if (!user.scopeAll && user.scopeLevel === 'PROJECT' && user.projectCodes.length > 0 &&
        !user.projectCodes.includes(inv.project_code)) {
      throw new ForbiddenException(`无权访问项目 ${inv.project_code ?? '(未指定)'} 的 AR Invoice`);
    }
    return inv;
  }

  // ── 1. 列表 ───────────────────────────────────────────────────────────────

  async list(q: QueryArInvoiceDto) {
    const page     = Math.max(1, q.page     ?? 1);
    const pageSize = Math.min(100, Math.max(1, q.pageSize ?? 20));
    const offset   = (page - 1) * pageSize;
    const params: any[] = [];
    const conditions: string[] = ['1=1'];

    // DataScope
    const user = this.currentUser();
    if (!user.scopeAll && user.companyCodes.length > 0) {
      params.push(user.companyCodes);
      conditions.push(`i.company_code = ANY($${params.length}::text[])`);
      if (user.scopeLevel==='PROJECT') conditions.push("i.ar_no NOT LIKE 'AR-FLOCK-%'");
      if (user.scopeLevel === 'PROJECT' && user.projectCodes.length > 0) {
        params.push(user.projectCodes);
        conditions.push(`i.project_code = ANY($${params.length}::text[])`);
      }
    } else if (!user.scopeAll) {
      conditions.push('1=0');
    }

    if (q.companyCode)      { params.push(q.companyCode);      conditions.push(`i.company_code      = $${params.length}`); }
    if (q.projectCode)      { params.push(q.projectCode);      conditions.push(`i.project_code      = $${params.length}`); }
    if (q.customerCode)     { params.push(q.customerCode);     conditions.push(`i.customer_code     = $${params.length}`); }
    if (q.status)           { params.push(q.status);           conditions.push(`i.status            = $${params.length}`); }
    if (q.collectionStatus) { params.push(q.collectionStatus); conditions.push(`i.collection_status = $${params.length}`); }
    if (q.currencyCode)     { params.push(q.currencyCode);     conditions.push(`i.currency_code     = $${params.length}`); }
    if (q.sourceType)       { params.push(q.sourceType);       conditions.push(`i.source_type       = $${params.length}`); }
    if (q.dateFrom)         { params.push(q.dateFrom);         conditions.push(`i.invoice_date      >= $${params.length}`); }
    if (q.dateTo)           { params.push(q.dateTo);           conditions.push(`i.invoice_date      <= $${params.length}`); }
    if (q.keyword) {
      params.push(`%${q.keyword}%`);
      conditions.push(
        `(i.ar_no ILIKE $${params.length} OR i.customer_name ILIKE $${params.length} OR i.invoice_no ILIKE $${params.length})`,
      );
    }

    const where = `WHERE ${conditions.join(' AND ')}`;
    const countParams = [...params];
    params.push(pageSize, offset);

    const [rows, countRow] = await Promise.all([
      this.ds.query(
        `SELECT i.id, i.ar_no, i.source_type, i.source_no,
                i.company_code, i.company_name, i.project_code, i.project_name,
                i.customer_code, i.customer_name, i.invoice_no,
                i.invoice_date, i.due_date,
                i.currency_code, i.amount_original, i.exchange_rate,
                i.amount_base, i.base_currency,
                i.received_amount_original, i.balance_amount_original,
                i.status, i.collection_status, i.remark, i.created_at,
                CASE
                  WHEN i.due_date IS NULL THEN 'NOT_DUE'
                  WHEN i.due_date >= CURRENT_DATE THEN 'NOT_DUE'
                  WHEN i.due_date >= CURRENT_DATE - 30 THEN '0_30'
                  WHEN i.due_date >= CURRENT_DATE - 60 THEN '31_60'
                  WHEN i.due_date >= CURRENT_DATE - 90 THEN '61_90'
                  ELSE '90_PLUS'
                END AS aging_bucket
         FROM fin_ar_invoices i
         ${where}
         ORDER BY i.created_at DESC, i.id DESC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
      ),
      this.ds.query(
        `SELECT COUNT(*)::int AS cnt FROM fin_ar_invoices i ${where}`,
        countParams,
      ),
    ]);

    return {
      items: rows,
      total: Number(countRow[0]?.cnt ?? 0),
      page,
      pageSize,
    };
  }

  // ── 2. 详情 ───────────────────────────────────────────────────────────────

  async findById(id: string) {
    const inv = await this.assertOwnership(id);
    // 取收款核销记录
    const allocs = await this.ds.query(
      `SELECT a.id, a.receipt_id::text AS receipt_id, a.receipt_no, a.allocated_amount_original, a.allocated_amount_base, a.currency_code,
              r.receipt_date, r.receipt_method, r.bank_ref, r.status AS receipt_status, r.amount_base AS receipt_amount_base,
              a.created_at
       FROM fin_ar_receipt_allocations a
       JOIN fin_ar_receipts r ON r.id = a.receipt_id
       WHERE a.ar_invoice_id = $1
       ORDER BY a.created_at DESC`,
      [id],
    );
    // 完整字段
    const fullRows = await this.ds.query(
      `SELECT * FROM fin_ar_invoices WHERE id = $1`, [id],
    );
    if (fullRows[0]?.flock_fx_quote_id) {
      const events = await this.ds.query(`SELECT allocation_id,fx_difference::text FROM fin_flock_ar_fx_events
        WHERE invoice_id=$1 AND direction='IN'`, [id]);
      const differences = new Map(events.map((event: { allocation_id: string; fx_difference: string }) =>
        [event.allocation_id, event.fx_difference]));
      return { ...fullRows[0], allocations: allocs.map((allocation: { id: string }) =>
        ({ ...allocation, fx_difference: differences.get(allocation.id) ?? null })) };
    }
    return { ...fullRows[0], allocations: allocs };
  }

  // ── 3. 手工创建 AR ────────────────────────────────────────────────────────

  async createManual(dto: CreateArInvoiceDto) {
    const user   = this.currentUser();
    this.assertWritableOwnership(dto.companyCode, dto.projectCode);
    const arNo   = await this.genArNo();
    const exRate = dto.exchangeRate ?? 1;
    const amtBase = dto.amountBase ?? Math.round(dto.amountOriginal * exRate * 100) / 100;

    await this.ds.query(
      `INSERT INTO fin_ar_invoices (
         ar_no, source_type,
         company_code, company_name, project_code, project_name,
         customer_id, customer_code, customer_name,
         invoice_no, invoice_date, due_date,
         currency_code, amount_original, exchange_rate, amount_base, base_currency,
         received_amount_original, received_amount_base,
         balance_amount_original, balance_amount_base,
         status, collection_status, remark, created_by, updated_by
       ) VALUES (
         $1,'MANUAL',
         $2,$3,$4,$5,
         $6,$7,$8,
         $9,$10,$11,
         $12,$13,$14,$15,$16,
         0,0,$13,$15,
         'OPEN','UNRECEIVED',$17,$18,$18
       )`,
      [
        arNo,
        dto.companyCode, dto.companyName ?? null, dto.projectCode ?? null, dto.projectName ?? null,
        dto.customerId ?? null, dto.customerCode ?? null, dto.customerName,
        dto.invoiceNo ?? null, dto.invoiceDate ?? null, dto.dueDate ?? null,
        dto.currencyCode, dto.amountOriginal, exRate, amtBase, dto.baseCurrency ?? 'CNY',
        dto.remark ?? null, user.userId,
      ],
    );

    const row = await this.ds.query(
      `SELECT * FROM fin_ar_invoices WHERE ar_no = $1`, [arNo],
    );
    this.logger.log(`[AR] 手工创建 AR Invoice: ${arNo} company=${dto.companyCode}`);
    // bigint → number：node-postgres 将 bigint 序列化为字符串，显式转换确保 JSON 输出为数字
    return { ...row[0], id: Number(row[0].id) };
  }

  async readFlockFxControls(date: string) {
    this.assertFlockFxManager();
    const day = requireFlockFxDate(date);
    await requireFlockFxSchema(this.ds.manager);
    const quote = await findFlockFxQuote(this.ds.manager, flockFxCompany, day);
    const period = await readFlockFxPeriod(this.ds.manager, flockFxCompany, day);
    const decision = await hasFlockManualFxSchema(this.ds.manager)
      ? await readFlockFxDayDecision(this.ds.manager, flockFxCompany, day) : undefined;
    const canManage = !this.cls.get('user')?.impersonatedBy;
    const canApproveQuote = canManage && !decision && isFlockFxPilotDate(day)
      && day <= flockFxToday() && period?.state === 'OPEN';
    return { quote: quote ?? null, period: period ?? null, can_manage: canManage,
      rate_date: day, can_approve_quote: canApproveQuote };
  }

  async approveFlockFxQuote(dto: ApproveFlockFxQuoteDto) {
    const actor = this.assertFlockFxManager(true);
    const day = requireFlockFxDate(dto.rateDate);
    const rate = normalizeFlockFxRate(dto.rate);
    const reference = dto.sourceReference.trim();
    if (!reference) throw new BadRequestException('请填写报价来源或审批凭据编号');
    return this.ds.transaction(async manager => {
      await requireFlockFxSchema(manager);
      requireFlockFxPilotDate(day);
      if (isFlockFxTestQuote({ source_reference: reference })) {
        throw new ConflictException({ message: '该凭据为保留的历史合成测试标记，不可用于新报价', reason_code: 'FX_QUOTE_TEST_ONLY' });
      }
      // Serialize with company range approvals before taking the period and daily locks.
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`flock-ar-currency-policy:${flockFxCompany}:LAK`]);
      await requireOpenFlockFxPeriod(manager, flockFxCompany, day);
      await lockFlockFxQuote(manager, flockFxCompany, day);
      if (await hasFlockManualFxSchema(manager) && await readFlockFxDayDecision(manager, flockFxCompany, day)) {
        throw new ConflictException({
          message: '该日已受区间管理，请通过公司人工汇率区间办理',
          reason_code: 'FX_MANUAL_RANGE_REQUIRED',
        });
      }
      if (await usesFlockProductionFx(manager, flockFxCompany)
        || await findFlockFxQuote(manager, flockFxCompany, day, true)) {
        throw new ConflictException('请使用公司级日报价维护入口');
      }
      const previous = await findFlockFxQuote(manager, flockFxCompany, day);
      const previousRevision = Number(previous?.revision ?? 0);
      if (previous && previous.source_reference === reference && previous.rate === rate
        && (dto.expectedRevision === previousRevision || dto.expectedRevision === previousRevision - 1)) return previous;
      if (dto.expectedRevision !== previousRevision) throw new ConflictException('日报价版本已变化，请刷新后重新核对');
      const [quote] = await manager.query(`INSERT INTO fin_flock_ar_fx_quotes
        (company_code,rate_date,rate,revision,source_reference,approved_by) VALUES($1,$2,$3,$4,$5,$6)
        RETURNING id::text,rate_date::text,rate::text,revision,source_reference`,
      [flockFxCompany, day, rate, previousRevision + 1, reference, actor]);
      return quote;
    });
  }

  async setFlockFxPeriod(dto: SetFlockFxPeriodDto) {
    const actor = this.assertFlockFxManager(true);
    const month = requireFlockFxDate(dto.month + '-01');
    const reference = dto.sourceReference.trim();
    if (!reference) throw new BadRequestException('请填写会计期间依据');
    return this.ds.transaction(async manager => {
      await requireFlockFxSchema(manager);
      if (reference !== authorizedFlockFxTestReference || month !== '2026-12-01') {
        throw new ConflictException('本次只授权孟赛 2026 年 12 月测试期间');
      }
      await lockFlockFxPeriodChange(manager, flockFxCompany, month);
      if (await usesFlockProductionFx(manager, flockFxCompany)
        || await readFlockFxPeriod(manager, flockFxCompany, month, false, true)) {
        throw new ConflictException('请使用公司级记账期间维护入口');
      }
      const [previous] = await manager.query(`SELECT version,state FROM fin_flock_ar_fx_periods
        WHERE company_code=$1 AND period_month=$2 ORDER BY version DESC LIMIT 1`, [flockFxCompany, month]);
      if ((previous?.version ?? 0) !== dto.expectedVersion || (previous ? previous.state !== 'OPEN' || dto.state !== 'CLOSED' : dto.state !== 'OPEN')) {
        throw new ConflictException('期间状态已变化，或本试点不允许重开已关期间');
      }
      if (dto.state === 'CLOSED') {
        const [pending] = await manager.query(`SELECT 1 FROM fin_ar_invoices
          WHERE company_code=$1 AND flock_fx_quote_id IS NOT NULL AND invoice_date >= $2::date
            AND invoice_date < $2::date + interval '1 month' AND balance_amount_original > 0
          UNION ALL SELECT 1 FROM fin_ar_receipts
          WHERE company_code=$1 AND flock_fx_quote_id IS NOT NULL AND receipt_date >= $2::date
            AND receipt_date < $2::date + interval '1 month' AND status='DRAFT' LIMIT 1`, [flockFxCompany, month]);
        if (pending) throw new ConflictException('本期仍有未结 LAK 应收或收款草稿，请核对处理后再关闭试点记账期间');
      }
      const [period] = await manager.query(`INSERT INTO fin_flock_ar_fx_periods
        (company_code,period_month,state,version,source_reference,approved_by) VALUES($1,$2,$3,$4,$5,$6)
        RETURNING period_month::text,state,version,source_reference`,
      [flockFxCompany, month, dto.state, dto.expectedVersion + 1, reference, actor]);
      return period;
    });
  }

  private assertFlockFxManager(writing = false) {
    const user = this.currentUser();
    const actor = this.cls.get('user');
    if (!hasPerm(actor?.permissions, 'MENU_FIN2_AR', 'A') || !hasPerm(actor?.permissions, 'MENU_FIN2_AR_LEDGER', 'E')
      || (writing && actor?.impersonatedBy)) {
      throw new ForbiddenException('汇率及期间配置须由同时有应收审批和总账编辑权限的财务本人办理');
    }
    if (!user.scopeAll && user.scopeLevel === 'PROJECT') throw new ForbiddenException('汇率及期间须由公司范围财务办理');
    this.assertWritableOwnership(flockFxCompany);
    return user.userId;
  }

  async flockSettlement(documentId: string, create = false, workbench = false, quoteRevision?: string) {
    documentId = documentId.trim().toLowerCase();
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(documentId)) {
      throw new BadRequestException('请输入完整交付单编号');
    }
    const user = this.currentUser();
    if (!user.scopeAll && user.scopeLevel === 'PROJECT') {
      throw new ForbiddenException('鸡群交付应收须由相应公司范围财务办理');
    }
    const run = async (manager: EntityManager) => {
      const [settlement] = await manager.query(`SELECT s.*, d.business_date::text, c.customer_name
        FROM brd_flock_sales_settlements s
        JOIN brd_flock_documents d ON d.id=s.document_id AND d.company_code=s.company_code
          AND d.kind='SELL_HELD' AND d.status='POSTED'
        LEFT JOIN sal_customers c ON c.customer_no=s.customer_code AND c.company_code=s.company_code
        WHERE s.document_id=$1 AND ($2::boolean OR s.company_code=ANY($3::text[]))${create ? ' FOR UPDATE OF d' : ''}`,
        [documentId, user.scopeAll, user.companyCodes]);
      if (!settlement) throw new NotFoundException('鸡群交付结算凭据不存在或不可见');
      if (create) {
        this.assertWritableOwnership(settlement.company_code);
        await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))',
          [`flock-ar-currency-policy:${settlement.company_code}:${settlement.currency_code}`]);
      }
      const arNo = flockArNumber(documentId);
      const params = [arNo, documentId, settlement.company_code, settlement.customer_code, settlement.currency_code, settlement.amount];
      const legacyWrite = create && !workbench && flockArCompanyPolicies === null;
      const [occupied] = await manager.query('SELECT id FROM fin_ar_invoices WHERE ar_no=$1', [arNo]);
      let summary = occupied ? await this.flockReceivableSummary(manager, params) : undefined;
      let reason: string | undefined;
      let allowedCurrencyCodes: string[] | undefined;
      let quote: Awaited<ReturnType<typeof findFlockFxQuote>> | undefined;
      let amountBase: string | undefined;
      const managed = await usesFlockRuntimeControls(manager, settlement.company_code, settlement.currency_code);
      if (occupied && !summary) reason = 'AR_IDENTITY_CONFLICT';
      if (!reason) {
        const [conflict] = await manager.query(`SELECT 1 FROM fin_ar_invoices
          WHERE company_code=$3 AND ar_no<>$1 AND status<>'CANCELLED'
            AND (source_no=$2 OR ($4::text IS NOT NULL AND (source_no=$4 OR invoice_no=$4))) LIMIT 1`,
          [arNo, documentId, settlement.company_code, settlement.receipt_reference || null]);
        if (conflict) reason = 'OTHER_AR_REFERENCE';
      }
      let creationStatus = reason ? 'REVIEW_REQUIRED' : summary ? 'EXISTING' : 'READY';
      if (creationStatus === 'READY' && !legacyWrite) {
        const decision = await resolveFlockArCompanyEligibility(manager, flockArCompanyPolicies,
          settlement.company_code, settlement.business_date, settlement.currency_code, 'finance');
        reason = decision.reason ?? undefined;
        allowedCurrencyCodes = decision.allowedCurrencyCodes;
        if (!reason && managed) {
          if (settlement.business_date > flockFxToday()) reason = 'FX_DELIVERY_DATE_IN_FUTURE';
          else {
            const [account] = await manager.query(`SELECT 1 FROM fin_cash_accounts
              WHERE company_code=$1 AND currency_code=$2 AND status='ACTIVE' LIMIT 1`,
            [settlement.company_code, settlement.currency_code]);
            if (!account) reason = 'ROLLOUT_ACCOUNT_UNAVAILABLE';
            else if (settlement.currency_code === decision.baseCurrency
              && (await readFlockFxPeriod(manager, settlement.company_code, settlement.business_date, create, true))?.state !== 'OPEN') {
              reason = 'ROLLOUT_PERIOD_NOT_OPEN';
            }
          }
        }
        if (reason) creationStatus = 'OUT_OF_SCOPE';
        if (!reason && decision.baseCurrency !== settlement.currency_code) {
          const functionalCurrency = decision.baseCurrency ?? '';
          if (!(managed ? isFlockFxCurrencyPair(settlement.currency_code, functionalCurrency)
            : canUseFlockFx(settlement.company_code, settlement.currency_code, functionalCurrency))) {
            reason = 'CURRENCY_MISMATCH';
          } else if (settlement.business_date > flockFxToday()) {
            reason = 'FX_DELIVERY_DATE_IN_FUTURE';
          } else {
            const period = await readFlockFxPeriod(manager, settlement.company_code, settlement.business_date, create, managed);
            if (!period) reason = 'FX_PERIOD_NOT_CONFIGURED';
            else if (period.state !== 'OPEN') reason = 'FX_PERIOD_NOT_OPEN';
            else {
              if (create) await lockFlockFxQuote(manager, settlement.company_code, settlement.business_date);
              quote = await findFlockFxQuote(manager, settlement.company_code, settlement.business_date, managed);
              if (!quote) {
                const held = await hasFlockManualFxSchema(manager)
                  && (await readFlockFxDayDecision(manager, settlement.company_code, settlement.business_date))?.action === 'STOP';
                reason = held ? 'FX_QUOTE_STOPPED' : 'FX_QUOTE_MISSING';
              }
              else if (isFlockFxTestQuote(quote)) reason = 'FX_QUOTE_TEST_ONLY';
              else if (create && String(quote.revision) !== quoteRevision) {
                reason = 'FX_QUOTE_CHANGED';
              } else {
                const [amount] = await manager.query(`WITH valuation AS (SELECT round($1::numeric*$2::numeric,2) AS base)
                  SELECT base::text, greatest($1::numeric,base)*100 > $3::numeric AS exceeds_money_limit FROM valuation`,
                [settlement.amount, quote.rate, Number.MAX_SAFE_INTEGER]);
                amountBase = amount.base;
                if (amount.exceeds_money_limit) reason = 'FX_AMOUNT_OUT_OF_RANGE';
                else if (flockMoneyCents(settlement.amount) === 0n || flockMoneyCents(amount.base) === 0n) reason = 'FX_AMOUNT_ROUNDS_TO_ZERO';
              }
            }
          }
          if (reason) creationStatus = 'OUT_OF_SCOPE';
        }
      }
      if (create && reason) {
        const message = creationStatus === 'REVIEW_REQUIRED'
          ? '既有应收与交付凭据须先核对'
          : '本笔交付暂不开放新建应收';
        throw new ConflictException({ message, reason_code: reason });
      }
      if (create && !summary) {
        if (quote) {
          await manager.query(`INSERT INTO fin_ar_invoices (ar_no,source_type,source_no,company_code,customer_code,customer_name,
            invoice_date,currency_code,base_currency,amount_original,amount_base,exchange_rate,balance_amount_original,balance_amount_base,
            status,collection_status,created_by,updated_by,flock_fx_quote_id)
            VALUES($1,'MANUAL',$2,$3,$4,$7,$8,$5,$10,$6,$11,$12,$6,$11,'OPEN','UNRECEIVED',$9,$9,$13)
            ON CONFLICT (ar_no) DO NOTHING`,
          [...params, settlement.customer_name || settlement.customer_code, settlement.business_date, user.userId,
            flockFxBase, amountBase, quote.rate, quote.id]);
        } else await manager.query(`INSERT INTO fin_ar_invoices (ar_no,source_type,source_no,company_code,customer_code,customer_name,
          invoice_date,currency_code,base_currency,amount_original,amount_base,exchange_rate,balance_amount_original,balance_amount_base,
          status,collection_status,created_by,updated_by)
          VALUES($1,'MANUAL',$2,$3,$4,$7,$8,$5,$5,$6,$6,1,$6,$6,'OPEN','UNRECEIVED',$9,$9)
          ON CONFLICT (ar_no) DO NOTHING`,
          [...params, settlement.customer_name || settlement.customer_code, settlement.business_date, user.userId]);
        summary = await this.flockReceivableSummary(manager, params);
        if (!summary) {
          throw new ConflictException({ message: '既有应收与交付凭据须先核对', reason_code: 'AR_IDENTITY_CONFLICT' });
        }
        creationStatus = 'EXISTING';
      }
      return {
        document_id: documentId, company_code: settlement.company_code, business_date: settlement.business_date,
        customer_code: settlement.customer_code, customer_name: settlement.customer_name,
        held_id: settlement.held_id, quantity: settlement.quantity, unit_price: settlement.unit_price,
        receipt_reference: settlement.receipt_reference, currency_code: settlement.currency_code,
        ...(managed ? { company_currency_rollout: true } : {}),
        settlement_amount: settlement.amount, collection_status: 'PENDING_FINANCE',
        creation_status: creationStatus, reason_code: reason ?? null,
        ...(creationStatus === 'OUT_OF_SCOPE' && allowedCurrencyCodes ? {allowed_currency_codes:allowedCurrencyCodes} : {}),
        ...(creationStatus === 'READY' && quote ? { base_currency: flockFxBase, exchange_rate: quote.rate,
          amount_base: amountBase, rate_date: quote.rate_date, quote_revision: quote.revision,
          quote_source_reference: quote.source_reference } : {}),
        ...(creationStatus === 'EXISTING' ? summary : undefined),
      };
    };
    return create ? this.ds.transaction(run) : run(this.ds.manager);
  }

  private async flockReceivableSummary(manager: EntityManager, params: unknown[]) {
    const fxEligible = isFlockFxCurrencyPair(String(params[4]), flockFxBase);
    const fx = fxEligible && await isFlockFxSchemaReady(manager);
    const [summary] = await manager.query(`SELECT i.id::text AS invoice_id,i.ar_no,
      i.amount_original::text AS amount,
      ${fx ? 'i.base_currency,i.amount_base::text,i.exchange_rate::text,q.rate_date::text,q.revision AS quote_revision,q.source_reference AS quote_source_reference,' : ''}
      COALESCE(paid.total,0)::numeric(18,2)::text AS received_amount,
      (i.amount_original-COALESCE(paid.total,0))::numeric(18,2)::text AS outstanding_amount,
      CASE ${fx ? "WHEN i.flock_fx_quote_id IS NOT NULL AND COALESCE(paid.total,0)<>i.received_amount_original THEN 'REVIEW_REQUIRED'" : ''}
        WHEN COALESCE(paid.total,0)=0 THEN 'UNRECEIVED'
        WHEN paid.total<i.amount_original THEN 'PARTIAL'
        WHEN paid.total=i.amount_original THEN 'RECEIVED' ELSE 'REVIEW_REQUIRED' END AS collection_status
      FROM fin_ar_invoices i
      ${fx ? 'LEFT JOIN fin_flock_ar_fx_quotes q ON q.id=i.flock_fx_quote_id' : ''}
      CROSS JOIN LATERAL (
        SELECT SUM(a.allocated_amount_original) AS total FROM fin_ar_receipt_allocations a
        JOIN fin_ar_receipts r ON r.id=a.receipt_id AND r.receipt_no=a.receipt_no AND r.status='CONFIRMED'
          AND r.company_code=i.company_code AND r.customer_code=i.customer_code AND r.currency_code=i.currency_code
        WHERE a.ar_invoice_id=i.id AND a.ar_no=i.ar_no AND a.currency_code=i.currency_code
          ${fx ? `AND (i.flock_fx_quote_id IS NULL OR EXISTS (SELECT 1 FROM fin_flock_ar_fx_events event
            WHERE event.receipt_id=r.id AND event.allocation_id=a.id AND event.invoice_id=i.id AND event.direction='IN'
              AND event.receipt_quote_id=r.flock_fx_quote_id AND event.ar_release_base=a.allocated_amount_base))` : ''}
          AND (SELECT count(*) FROM fin_cash_transactions t WHERE t.source_type='AR_RECEIPT' AND t.source_id=r.id
            AND t.source_no=r.receipt_no AND t.company_code=r.company_code AND t.currency_code=r.currency_code
            AND t.direction='IN' AND t.amount=r.amount_original)=1
          AND NOT EXISTS (SELECT 1 FROM fin_cash_transactions t WHERE t.source_type='AR_RECEIPT' AND t.source_id=r.id AND t.direction='OUT')
      ) paid
      WHERE i.ar_no=$1 AND i.source_no=$2 AND i.company_code=$3 AND i.customer_code=$4 AND i.currency_code=$5
        AND i.amount_original=$6 AND i.source_type='MANUAL' AND i.status<>'CANCELLED'
        AND ((i.base_currency=i.currency_code AND i.exchange_rate=1 AND i.amount_base=i.amount_original)
          ${fx ? `OR (i.base_currency='CNY' AND q.company_code=i.company_code AND q.rate_date=i.invoice_date
            AND q.rate=i.exchange_rate AND i.amount_base=round(i.amount_original*q.rate,2))` : ''})`, params);
    return summary;
  }

  // ── 4. 更新（仅 OPEN / PARTIALLY_RECEIVED 可编辑）─────────────────────────

  async update(id: string, dto: UpdateArInvoiceDto) {
    const inv  = await this.assertOwnership(id);
    if (isFlockArNumber(inv.ar_no)) throw new BadRequestException('鸡群交付应收沿用原始结算凭据，禁止直接修改');
    if (!['OPEN', 'PARTIALLY_RECEIVED'].includes(inv.status)) {
      throw new BadRequestException(`状态 ${inv.status} 不允许修改`);
    }

    const user = this.currentUser();
    // Ownership is checked against the new canonical project as well as the
    // existing invoice.  Without this second check, a project-scoped user
    // could move an editable invoice into another project with a PATCH.
    if (dto.projectCode !== undefined) {
      this.assertWritableOwnership(inv.company_code, dto.projectCode);
    }
    const sets: string[] = [];
    const params: any[]  = [];

    const push = (col: string, val: any) => {
      params.push(val);
      sets.push(`${col} = $${params.length}`);
    };

    if (dto.invoiceNo    !== undefined) push('invoice_no',    dto.invoiceNo);
    if (dto.invoiceDate  !== undefined) push('invoice_date',  dto.invoiceDate);
    if (dto.dueDate      !== undefined) push('due_date',      dto.dueDate);
    if (dto.customerName !== undefined) push('customer_name', dto.customerName);
    if (dto.projectCode  !== undefined) push('project_code',  dto.projectCode);
    if (dto.projectName  !== undefined) push('project_name',  dto.projectName);
    if (dto.remark       !== undefined) push('remark',        dto.remark);

    if (dto.amountOriginal !== undefined || dto.exchangeRate !== undefined) {
      const newAmt  = dto.amountOriginal ?? Number(inv.amount_original);
      const newRate = dto.exchangeRate   ?? Number(inv.exchange_rate);
      const newBase = Math.round(newAmt * newRate * 100) / 100;
      const newBalance = newAmt - Number(inv.received_amount_original);
      if (newBalance < 0) throw new BadRequestException('修改后金额不能小于已收款金额');
      push('amount_original',    newAmt);
      push('exchange_rate',      newRate);
      push('amount_base',        newBase);
      push('balance_amount_original', newBalance);
      push('balance_amount_base',     Math.round(newBalance * newRate * 100) / 100);
    }

    if (!sets.length) return inv;

    params.push(user.userId); sets.push(`updated_by = $${params.length}`);
    params.push(id);
    await this.ds.query(
      `UPDATE fin_ar_invoices SET ${sets.join(', ')}, updated_at = now() WHERE id = $${params.length}`,
      params,
    );
    return this.findById(id);
  }

  // ── 5. 取消（未收款可取消）───────────────────────────────────────────────

  async cancel(id: string, dto: CancelArInvoiceDto) {
    const inv = await this.assertOwnership(id);
    if (isFlockArNumber(inv.ar_no)) throw new BadRequestException('鸡群交付应收须按原凭据和收款冲销追溯');

    if (inv.status === 'RECEIVED') {
      throw new BadRequestException('已收清的 AR Invoice 不能取消');
    }
    if (inv.status === 'CANCELLED') {
      throw new BadRequestException('AR Invoice 已取消');
    }
    if (Number(inv.received_amount_original) > 0) {
      throw new BadRequestException('已有收款记录，不能直接取消，请先处理收款核销');
    }

    const user = this.currentUser();
    await this.ds.query(
      `UPDATE fin_ar_invoices
       SET status = 'CANCELLED', collection_status = 'UNRECEIVED',
           remark = COALESCE(remark, '') || $1,
           updated_by = $2, updated_at = now()
       WHERE id = $3`,
      [
        dto.reason ? ` [取消原因: ${dto.reason}]` : '',
        user.userId, id,
      ],
    );

    this.logger.log(`[AR] 取消 AR Invoice #${id} (${inv.ar_no}) by user ${user.userId}`);
    return { id, arNo: inv.ar_no, status: 'CANCELLED' };
  }

  // ── 6. 重算收款状态 ───────────────────────────────────────────────────────

  async recalcCollectionStatus(id: string) {
    const rows = await this.ds.query(
      `SELECT amount_original, received_amount_original, status FROM fin_ar_invoices WHERE id = $1`,
      [id],
    );
    if (!rows.length) return;
    const inv     = rows[0];
    const amount  = Number(inv.amount_original);
    const received = Number(inv.received_amount_original);
    const balance = Math.max(0, amount - received);

    if (['CANCELLED', 'DISPUTED', 'WRITTEN_OFF'].includes(inv.status)) return;

    let newStatus           = inv.status;
    let newCollectionStatus = 'UNRECEIVED';

    if (received <= 0) {
      newCollectionStatus = 'UNRECEIVED';
      newStatus           = 'OPEN';
    } else if (balance <= 0.005) {
      newCollectionStatus = 'RECEIVED';
      newStatus           = 'RECEIVED';
    } else {
      newCollectionStatus = 'PARTIAL';
      newStatus           = 'PARTIALLY_RECEIVED';
    }

    await this.ds.query(
      `UPDATE fin_ar_invoices
       SET status = $1, collection_status = $2,
           balance_amount_original = $3, updated_at = now()
       WHERE id = $4`,
      [newStatus, newCollectionStatus, balance, id],
    );
  }

  // ── 7. AR Aging ───────────────────────────────────────────────────────────

  async getAging(companyCode?: string) {
    const user   = this.currentUser();
    const params: any[] = [];
    const conds: string[] = [`status NOT IN ('RECEIVED','CANCELLED','WRITTEN_OFF')`];

    if (!user.scopeAll && user.companyCodes.length > 0) {
      params.push(user.companyCodes);
      conds.push(`company_code = ANY($${params.length}::text[])`);
      if (user.scopeLevel==='PROJECT') conds.push("ar_no NOT LIKE 'AR-FLOCK-%'");
      if (user.scopeLevel === 'PROJECT' && user.projectCodes.length > 0) {
        params.push(user.projectCodes);
        conds.push(`project_code = ANY($${params.length}::text[])`);
      }
    } else if (!user.scopeAll) {
      conds.push('1=0');
    }
    if (companyCode) {
      params.push(companyCode);
      conds.push(`company_code = $${params.length}`);
    }

    const where = `WHERE ${conds.join(' AND ')}`;

    const rows = await this.ds.query(
      `SELECT
         customer_code, customer_name, currency_code,
         SUM(balance_amount_original) FILTER (WHERE due_date IS NULL OR due_date >= CURRENT_DATE)                AS not_due,
         SUM(balance_amount_original) FILTER (WHERE due_date < CURRENT_DATE AND due_date >= CURRENT_DATE - 30)   AS bucket_0_30,
         SUM(balance_amount_original) FILTER (WHERE due_date < CURRENT_DATE - 30 AND due_date >= CURRENT_DATE - 60) AS bucket_31_60,
         SUM(balance_amount_original) FILTER (WHERE due_date < CURRENT_DATE - 60 AND due_date >= CURRENT_DATE - 90) AS bucket_61_90,
         SUM(balance_amount_original) FILTER (WHERE due_date < CURRENT_DATE - 90)                                 AS bucket_90_plus,
         SUM(balance_amount_original)                                                                              AS total_balance,
         COUNT(*)                                                                                                  AS invoice_count
       FROM fin_ar_invoices ${where}
       GROUP BY customer_code, customer_name, currency_code
       ORDER BY total_balance DESC NULLS LAST`,
      params,
    );

    const totalsByCurrency = new Map<string, { not_due: number; bucket_0_30: number; bucket_31_60: number;
      bucket_61_90: number; bucket_90_plus: number; total_balance: number }>();
    for (const row of rows) {
      const totals = totalsByCurrency.get(row.currency_code)
        ?? { not_due: 0, bucket_0_30: 0, bucket_31_60: 0, bucket_61_90: 0, bucket_90_plus: 0, total_balance: 0 };
      totals.not_due += Number(row.not_due ?? 0);
      totals.bucket_0_30 += Number(row.bucket_0_30 ?? 0);
      totals.bucket_31_60 += Number(row.bucket_31_60 ?? 0);
      totals.bucket_61_90 += Number(row.bucket_61_90 ?? 0);
      totals.bucket_90_plus += Number(row.bucket_90_plus ?? 0);
      totals.total_balance += Number(row.total_balance ?? 0);
      totalsByCurrency.set(row.currency_code, totals);
    }
    const asBuckets = (totals: { not_due: number; bucket_0_30: number; bucket_31_60: number;
      bucket_61_90: number; bucket_90_plus: number }) => ({
      NOT_DUE: totals.not_due, '0_30': totals.bucket_0_30, '31_60': totals.bucket_31_60,
      '61_90': totals.bucket_61_90, '90_PLUS': totals.bucket_90_plus,
    });
    const byCurrency = [...totalsByCurrency].map(([currencyCode, totals]) =>
      ({ currencyCode, buckets: asBuckets(totals), totalBalance: totals.total_balance }));

    return {
      source:  'fin_ar_invoices',
      buckets: byCurrency.length === 1 ? byCurrency[0].buckets : null,
      totalBalance: byCurrency.length > 1 ? null : byCurrency[0]?.totalBalance ?? 0,
      byCurrency,
      byCustomer:   rows,
      asOf: new Date().toISOString(),
    };
  }

  // ── 8. AR Summary ─────────────────────────────────────────────────────────

  async getSummary(companyCode?: string) {
    const user   = this.currentUser();
    const params: any[] = [];
    const conds: string[] = ['1=1'];

    if (!user.scopeAll && user.companyCodes.length > 0) {
      params.push(user.companyCodes);
      conds.push(`company_code = ANY($${params.length}::text[])`);
      if (user.scopeLevel==='PROJECT') conds.push("ar_no NOT LIKE 'AR-FLOCK-%'");
      if (user.scopeLevel === 'PROJECT' && user.projectCodes.length > 0) {
        params.push(user.projectCodes);
        conds.push(`project_code = ANY($${params.length}::text[])`);
      }
    } else if (!user.scopeAll) {
      conds.push('1=0');
    }
    if (companyCode) {
      params.push(companyCode);
      conds.push(`company_code = $${params.length}`);
    }

    const where = `WHERE ${conds.join(' AND ')}`;

    const [summary, byCurrency, byStatus, topCustomers] = await Promise.all([
      this.ds.query(
        `SELECT
           COUNT(*)::int                                                            AS total_invoices,
           COUNT(*) FILTER (WHERE status = 'OPEN')::int                            AS open_invoices,
           COUNT(*) FILTER (WHERE status = 'PARTIALLY_RECEIVED')::int              AS partial_invoices,
           COUNT(*) FILTER (WHERE status = 'RECEIVED')::int                        AS received_invoices,
           COUNT(*) FILTER (WHERE due_date < CURRENT_DATE AND status NOT IN ('RECEIVED','CANCELLED','WRITTEN_OFF'))::int AS overdue_invoices,
           CASE WHEN COUNT(DISTINCT currency_code)<=1 THEN SUM(amount_original) END AS total_amount_original,
           CASE WHEN COUNT(DISTINCT currency_code)<=1 THEN SUM(received_amount_original) END AS received_amount_original,
           CASE WHEN COUNT(DISTINCT currency_code)<=1
             THEN SUM(balance_amount_original) FILTER (WHERE status NOT IN ('RECEIVED','CANCELLED','WRITTEN_OFF')) END AS balance_amount_original,
           CASE WHEN COUNT(DISTINCT currency_code)<=1 THEN SUM(balance_amount_original)
             FILTER (WHERE due_date < CURRENT_DATE AND status NOT IN ('RECEIVED','CANCELLED','WRITTEN_OFF')) END AS overdue_balance
         FROM fin_ar_invoices ${where}`,
        params,
      ),
      this.ds.query(
        `SELECT currency_code,
                SUM(amount_original) AS amount,
                COALESCE(SUM(received_amount_original),0) AS received,
                COALESCE(SUM(balance_amount_original) FILTER (WHERE status NOT IN ('RECEIVED','CANCELLED','WRITTEN_OFF')),0) AS balance,
                COUNT(*) AS count
         FROM fin_ar_invoices ${where}
         GROUP BY currency_code ORDER BY amount DESC NULLS LAST`,
        params,
      ),
      this.ds.query(
        `SELECT status, COUNT(*) AS count, CASE WHEN COUNT(DISTINCT currency_code)<=1 THEN SUM(amount_original) END AS amount
         FROM fin_ar_invoices ${where}
         GROUP BY status ORDER BY count DESC`,
        params,
      ),
      this.ds.query(
        `SELECT customer_code, customer_name, currency_code,
                SUM(balance_amount_original) AS balance, COUNT(*) AS count
         FROM fin_ar_invoices
         WHERE status NOT IN ('RECEIVED','CANCELLED','WRITTEN_OFF')
           ${conds.length > 1 ? 'AND ' + conds.slice(1).map((_c, i) => _c.replace(`$${i+1}`, `$${i+1}`)).join(' AND ') : ''}
         GROUP BY customer_code, customer_name, currency_code
         ORDER BY balance DESC NULLS LAST
         LIMIT 10`,
        params,
      ),
    ]);

    return {
      source: 'fin_ar_invoices',
      ...summary[0],
      byCurrency,
      byStatus,
      topCustomers,
      asOf: new Date().toISOString(),
    };
  }
}
