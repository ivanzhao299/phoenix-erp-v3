import {
  Injectable, Logger, NotFoundException,
  ForbiddenException, BadRequestException, ConflictException,
} from '@nestjs/common';
import { createHash } from 'crypto';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource }       from 'typeorm';
import { ClsService }       from 'nestjs-cls';
import type { DataScopeContext } from '../../org/services/data-scope.service';
import {
  CreateArReceiptDto,
  ConfirmArReceiptDto,
  CancelArReceiptDto,
  QueryArReceiptDto,
  ArReceiptAllocationDto,
} from '../dto/ar-receipt.dto';
import { ArInvoicesService }     from './ar-invoices.service';
import { CashAccountsService }   from './cash-accounts.service';
import { flockMoneyCents, flockMoneyNumber, isFlockArNumber } from './flock-ar-receipts';
import { CashTransactionsService } from './cash-transactions.service';
import { assertFlockFxEventOrder, findFlockFxQuote, flockFxPostingAmounts, flockFxToday,
  isFlockFxCurrencyPair, isFlockFxTestQuote, lockFlockFxPeriod, lockFlockFxQuote, usesFlockProductionFx } from './flock-ar-fx';

/**
 * ArReceiptsService — Finance V2 Phase 2 AR Runtime
 *
 * 收款记录 + 核销分摊。
 *
 * 核心约束：
 *   - 总分摊金额 ≤ 收款金额
 *   - 每张 AR 的累计分摊 ≤ AR 当前余额
 *   - confirm() 全程事务（QueryRunner）
 *   - CONFIRMED 收款不可取消（Phase 3 再支持冲销）
 *   - balance_amount_original DDL CHECK >= 0 双重兜底
 */
@Injectable()
export class ArReceiptsService {
  private readonly logger = new Logger(ArReceiptsService.name);

  constructor(
    @InjectDataSource()
    private readonly ds: DataSource,
    private readonly cls: ClsService,
    private readonly arInvoicesSvc: ArInvoicesService,
    private readonly cashAccSvc: CashAccountsService,
    private readonly cashTxnSvc: CashTransactionsService,
  ) {}

  // ── 内部工具 ──────────────────────────────────────────────────────────────

  private currentUser() {
    const u = this.cls.get('user') as any;
    const scope = this.cls.get<DataScopeContext | undefined>('dataScope');
    return {
      userId:       String(u?.userId ?? u?.id ?? '0'),
      companyCodes: (scope?.allowedCompanyCodes ?? u?.companyCodes ?? []) as string[],
      projectCodes: (scope?.allowedProjectCodes ?? u?.projectCodes ?? []) as string[],
      scopeLevel:   scope?.scopeLevel ?? u?.scopeLevel ?? 'SELF',
      scopeAll:     scope ? !!scope.isGlobal : !!(u?.scopeAll),
    };
  }

  private async lockFlockFxCurrencyPolicy(manager: { query: (sql: string, params?: unknown[]) => Promise<unknown> }, companyCode: string) {
    await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))',
      [`flock-ar-currency-policy:${companyCode}:LAK`]);
  }

  private assertWritableOwnership(companyCode?: string | null, projectCode?: string | null): void {
    const user = this.currentUser();
    if (user.scopeAll) return;
    if (!companyCode) throw new ForbiddenException('无权写入 AR Receipt（缺少公司归属）');
    if (!user.companyCodes.length) throw new ForbiddenException('无权写入 AR Receipt（数据范围未配置）');
    if (!user.companyCodes.includes(companyCode)) {
      throw new ForbiddenException(`无权写入公司 ${companyCode} 的 AR Receipt`);
    }
    if (user.scopeLevel === 'PROJECT' && user.projectCodes.length > 0) {
      if (!projectCode) throw new ForbiddenException('无权写入 AR Receipt（缺少项目归属）');
      if (!user.projectCodes.includes(projectCode)) {
        throw new ForbiddenException(`无权写入项目 ${projectCode} 的 AR Receipt`);
      }
    }
  }

  /** 生成收款编号 RCP-YYYYMM-XXXXX */
  private async genReceiptNo(): Promise<string> {
    const ym     = new Date().toISOString().slice(0, 7).replace('-', '');
    const prefix = `RCP-${ym}-`;
    const row    = await this.ds.query(
      `SELECT COUNT(*) AS cnt FROM fin_ar_receipts WHERE receipt_no LIKE $1`,
      [`${prefix}%`],
    );
    const seq = String(Number(row[0]?.cnt ?? 0) + 1).padStart(5, '0');
    return `${prefix}${seq}`;
  }

  /** DataScope 过滤条件 */
  private scopeConditions(params: any[]): string[] {
    const user = this.currentUser();
    if (user.scopeAll) return [];
    if (user.companyCodes.length === 0) return ['1=0'];
    params.push(user.companyCodes);
    const conds = [`r.company_code = ANY($${params.length}::text[])`];
    if (user.scopeLevel==='PROJECT') conds.push("r.receipt_no NOT LIKE 'FR-%'");
    if (user.scopeLevel === 'PROJECT' && user.projectCodes.length > 0) {
      params.push(user.projectCodes);
      conds.push(`r.project_code = ANY($${params.length}::text[])`);
    }
    return conds;
  }

  /** assertOwnership for receipt */
  private async assertReceiptOwnership(receiptId: string): Promise<any> {
    const rows = await this.ds.query(
      `SELECT id, receipt_no, company_code, project_code, status, amount_original, currency_code,
              exchange_rate, received_account_code, customer_name,customer_code,base_currency,amount_base,
              to_jsonb(r)->>'flock_fx_quote_id' AS flock_fx_quote_id
       FROM fin_ar_receipts r WHERE r.id = $1`,
      [receiptId],
    );
    if (!rows.length) throw new NotFoundException(`AR Receipt #${receiptId} 不存在`);
    const rec  = rows[0];
    const user = this.currentUser();
    if (!user.scopeAll && user.scopeLevel==='PROJECT' && String(rec.receipt_no).startsWith('FR-')) {
      throw new ForbiddenException('无权访问公司级鸡群收款');
    }
    if (!user.scopeAll && user.companyCodes.length === 0) {
      throw new ForbiddenException('无权访问 AR Receipt（数据范围未配置）');
    }
    if (!user.scopeAll && !user.companyCodes.includes(rec.company_code)) {
      throw new ForbiddenException(`无权访问公司 ${rec.company_code} 的 AR Receipt`);
    }
    if (!user.scopeAll && user.scopeLevel === 'PROJECT' && user.projectCodes.length > 0 &&
        !user.projectCodes.includes(rec.project_code)) {
      throw new ForbiddenException(`无权访问项目 ${rec.project_code ?? '(未指定)'} 的 AR Receipt`);
    }
    return rec;
  }

  // ── 1. 收款列表 ───────────────────────────────────────────────────────────

  async list(q: QueryArReceiptDto) {
    const page     = Math.max(1, q.page     ?? 1);
    const pageSize = Math.min(100, Math.max(1, q.pageSize ?? 20));
    const offset   = (page - 1) * pageSize;
    const params: any[] = [];
    const conditions: string[] = ['1=1'];

    // DataScope
    conditions.push(...this.scopeConditions(params));

    if (q.companyCode)  { params.push(q.companyCode);  conditions.push(`r.company_code  = $${params.length}`); }
    if (q.customerCode) { params.push(q.customerCode); conditions.push(`r.customer_code = $${params.length}`); }
    if (q.status)       { params.push(q.status);       conditions.push(`r.status        = $${params.length}`); }
    if (q.dateFrom)     { params.push(q.dateFrom);     conditions.push(`r.receipt_date  >= $${params.length}`); }
    if (q.dateTo)       { params.push(q.dateTo);       conditions.push(`r.receipt_date  <= $${params.length}`); }
    if (q.keyword) {
      params.push(`%${q.keyword}%`);
      conditions.push(
        `(r.receipt_no ILIKE $${params.length} OR r.customer_name ILIKE $${params.length} OR r.bank_ref ILIKE $${params.length})`,
      );
    }

    const where = `WHERE ${conditions.join(' AND ')}`;
    const countParams = [...params];
    params.push(pageSize, offset);

    const [rows, countRow] = await Promise.all([
      this.ds.query(
        `SELECT r.id, r.receipt_no, r.company_code, r.company_name,
                r.customer_code, r.customer_name, r.receipt_date,
                r.currency_code, r.amount_original, r.exchange_rate,
                r.receipt_method, r.bank_ref, r.status, r.remark, r.created_at
         FROM fin_ar_receipts r
         ${where}
         ORDER BY r.receipt_date DESC, r.id DESC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
      ),
      this.ds.query(
        `SELECT COUNT(*)::int AS cnt FROM fin_ar_receipts r ${where}`,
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

  // ── 2. 收款详情 ───────────────────────────────────────────────────────────

  async findById(id: string) {
    const rec = await this.assertReceiptOwnership(id);
    const allocs = await this.ds.query(
      `SELECT a.id, a.ar_invoice_id, a.ar_no,
              a.allocated_amount_original, a.allocated_amount_base, a.currency_code, a.created_at,
              i.customer_name, i.invoice_date, i.status AS ar_status
       FROM fin_ar_receipt_allocations a
       JOIN fin_ar_invoices i ON i.id = a.ar_invoice_id
       WHERE a.receipt_id = $1
       ORDER BY a.created_at`,
      [id],
    );
    const fullRec = await this.ds.query(`SELECT * FROM fin_ar_receipts WHERE id = $1`, [id]);
    if (fullRec[0]?.flock_fx_quote_id) {
      const fxEvents = await this.ds.query(`SELECT direction,posting_date::text,period_version,receipt_quote_id::text,
        cash_base::text,ar_release_base::text,fx_difference::text,cash_transaction_id::text,payment_reference,
        refund_quote_id::text,refund_cash_base::text,refund_cash_delta::text
        FROM fin_flock_ar_fx_events WHERE receipt_id=$1 ORDER BY created_at,direction`, [id]);
      return { ...fullRec[0], allocations: allocs, fxEvents };
    }
    return { ...fullRec[0], allocations: allocs };
  }

  // ── 3. 创建收款草稿 ───────────────────────────────────────────────────────

  async create(dto: CreateArReceiptDto) {
    const user      = this.currentUser();
    this.assertWritableOwnership(dto.companyCode, dto.projectCode);
    let dedicated: string | undefined;
    if (dto.flockInvoiceId!==undefined || dto.paymentKey!==undefined) {
      const id=dto.flockInvoiceId ?? '';
      const key=dto.paymentKey ?? '';
      if (!/^[1-9][0-9]{0,18}$/.test(id) || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(key)) {
        throw new BadRequestException('交付收款须绑定应收和原支付请求编号');
      }
      if (!user.scopeAll && user.scopeLevel==='PROJECT') throw new ForbiddenException('交付收款须由公司范围财务办理');
      const [invoice]=await this.ds.query('SELECT *,invoice_date::text AS invoice_day FROM fin_ar_invoices WHERE id=$1',[id]);
      if (!invoice || !isFlockArNumber(invoice.ar_no) || invoice.company_code!==dto.companyCode
        || invoice.customer_code!==dto.customerCode || invoice.currency_code!==dto.currencyCode) {
        throw new BadRequestException('交付应收和收款身份不一致');
      }
      if (!invoice.flock_fx_quote_id && invoice.base_currency !== invoice.currency_code) {
        throw new ConflictException('外币交付应收缺少原始报价快照，不能通过普通收款入口绕过报价核验');
      }
      if (invoice.flock_fx_quote_id && !isFlockFxCurrencyPair(invoice.currency_code, invoice.base_currency)) {
        throw new ConflictException('该应收的原币与本位币组合不受鸡群外币收款控制');
      }
      if (invoice.flock_fx_quote_id) {
        const [pinnedQuote] = await this.ds.query(`SELECT id FROM fin_flock_ar_fx_quotes
          WHERE id=$1 AND company_code=$2`, [invoice.flock_fx_quote_id, invoice.company_code]);
        if (!pinnedQuote) throw new ConflictException('原应收汇率快照与公司不一致，须交财务核对');
      }
      const amount=flockMoneyCents(dto.amountOriginal);
      dedicated='FR-' + id + '-' + createHash('sha256').update(key).digest('hex').slice(0,32);
      if (invoice.flock_fx_quote_id && isFlockFxCurrencyPair(invoice.currency_code, invoice.base_currency)) {
        return this.createFlockFxDraft(dto, dedicated, invoice.invoice_day, invoice.base_currency, user.userId, amount);
      }
      if (amount===0n || dto.projectCode?.trim() || !dto.receivedAccountCode?.trim() || dto.baseCurrency!==dto.currencyCode
        || Number(dto.exchangeRate ?? 1)!==1 || (dto.amountBase!==undefined && flockMoneyCents(dto.amountBase)!==amount)
        || !/^\d{4}-\d{2}-\d{2}$/.test(dto.receiptDate)) {
        throw new BadRequestException('交付收款须按原币提交，并指定业务日和资金账户');
      }
    }
    const receiptNo = dedicated ?? await this.genReceiptNo();
    const exRate    = dto.exchangeRate ?? 1;
    const amtBase   = dedicated ? dto.amountOriginal : dto.amountBase ?? Math.round(dto.amountOriginal * exRate * 100) / 100;

    await this.ds.query(
      `INSERT INTO fin_ar_receipts (
         receipt_no, company_code, company_name, project_code, project_name,
         customer_id, customer_code, customer_name,
         receipt_date, currency_code, amount_original, exchange_rate, amount_base, base_currency,
         receipt_method, received_account_code, bank_ref,
         status, remark, created_by, updated_by
       ) VALUES (
         $1,$2,$3,$4,$5,
         $6,$7,$8,
         $9,$10,$11,$12,$13,$14,
         $15,$16,$17,
         'DRAFT',$18,$19,$19
       ) ${dedicated ? 'ON CONFLICT (receipt_no) DO NOTHING' : ''}`,
      [
        receiptNo, dto.companyCode, dto.companyName ?? null,
        dto.projectCode ?? null, dto.projectName ?? null,
        dto.customerId ?? null, dto.customerCode ?? null, dto.customerName,
        dto.receiptDate, dto.currencyCode, dto.amountOriginal, exRate, amtBase, dto.baseCurrency ?? 'CNY',
        dto.receiptMethod ?? null, dto.receivedAccountCode ?? null, dto.bankRef ?? null,
        dto.remark ?? null, user.userId,
      ],
    );

    const newRec = await this.ds.query(
      `SELECT *,receipt_date::text AS receipt_date FROM fin_ar_receipts WHERE receipt_no = $1`, [receiptNo],
    );
    if (dedicated) {
      const rec=newRec[0];
      if (!rec || rec.company_code!==dto.companyCode || rec.customer_code!==dto.customerCode
        || rec.currency_code!==dto.currencyCode || rec.base_currency!==dto.baseCurrency
        || flockMoneyCents(rec.amount_original)!==flockMoneyCents(dto.amountOriginal)
        || rec.receipt_date!==dto.receiptDate || rec.received_account_code!==dto.receivedAccountCode
        || (rec.receipt_method ?? null)!==(dto.receiptMethod ?? null) || (rec.bank_ref ?? null)!==(dto.bankRef ?? null)
        || rec.created_by!==user.userId) throw new ConflictException('原收款请求编号已绑定其他内容');
    }
    this.logger.log(`[AR] 创建收款草稿: ${receiptNo}`);
    // bigint → number：node-postgres 将 bigint 序列化为字符串，显式转换确保 JSON 输出为数字
    return { ...newRec[0], id: Number(newRec[0].id) };
  }

  private async createFlockFxDraft(dto: CreateArReceiptDto, receiptNo: string, invoiceDay: string,
    baseCurrency: string, actor: string, amount: bigint) {
    const bankRef = dto.bankRef?.trim();
    const account = dto.receivedAccountCode?.trim();
    if (amount === 0n || dto.projectCode?.trim() || !bankRef || bankRef.length > 100 || !account
      || dto.exchangeRate !== undefined || dto.amountBase !== undefined || (dto.baseCurrency && dto.baseCurrency !== baseCurrency)) {
      throw new BadRequestException('LAK 收款须填写同币种账户及实收凭据，汇率与本位金额由服务端计算');
    }
    return this.ds.transaction(async manager => {
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [receiptNo]);
      const [prior] = await manager.query('SELECT *,receipt_date::text FROM fin_ar_receipts WHERE receipt_no=$1', [receiptNo]);
      if (prior) {
        if (!prior.flock_fx_quote_id || prior.company_code !== dto.companyCode || prior.customer_code !== dto.customerCode
          || prior.currency_code !== dto.currencyCode || prior.base_currency !== baseCurrency
          || flockMoneyCents(prior.amount_original) !== amount || prior.receipt_date !== dto.receiptDate
          || prior.received_account_code !== account || prior.bank_ref !== bankRef || prior.created_by !== actor
          || (prior.receipt_method ?? null) !== (dto.receiptMethod ?? null)) {
          throw new ConflictException('原收款请求编号已绑定其他内容');
        }
        // Legacy/test drafts cannot be replayed after production controls take effect.
        // Confirmed receipt retries are validated against their pinned posting evidence.
        if (prior.status === 'DRAFT') {
          await this.lockFlockFxCurrencyPolicy(manager, dto.companyCode);
        }
        if (prior.status === 'DRAFT' && await usesFlockProductionFx(manager, dto.companyCode)) {
          const [pinnedQuote] = await manager.query('SELECT control_purpose FROM fin_flock_ar_fx_quotes WHERE id=$1',
            [prior.flock_fx_quote_id]);
          if (pinnedQuote?.control_purpose !== 'PRODUCTION') {
            throw new ConflictException('该收款草稿引用的不是生产日报价，请重新核对后创建');
          }
        }
        return { ...prior, id: Number(prior.id) };
      }
      await this.lockFlockFxCurrencyPolicy(manager, dto.companyCode);
      const productionOnly = await usesFlockProductionFx(manager, dto.companyCode);
      await lockFlockFxPeriod(manager, dto.companyCode, invoiceDay, dto.receiptDate, productionOnly);
      await lockFlockFxQuote(manager, dto.companyCode, dto.receiptDate);
      const quote = await findFlockFxQuote(manager, dto.companyCode, dto.receiptDate, productionOnly);
      if (!quote) throw new ConflictException('收款生效日缺少已批准的 LAK→CNY 报价');
      if (isFlockFxTestQuote(quote)) {
        throw new ConflictException({ message: '该日仅有历史合成测试报价，不能创建新收款', reason_code: 'FX_QUOTE_TEST_ONLY' });
      }
      const [cash] = await manager.query('SELECT round($1::numeric*$2::numeric,2)::text AS base', [dto.amountOriginal, quote.rate]);
      if (flockMoneyCents(cash.base) === 0n) throw new BadRequestException('收款折算后为零，须交财务核对');
      const [rec] = await manager.query(`INSERT INTO fin_ar_receipts
        (receipt_no,company_code,company_name,customer_id,customer_code,customer_name,receipt_date,currency_code,
         amount_original,exchange_rate,amount_base,base_currency,receipt_method,received_account_code,bank_ref,
         status,remark,created_by,updated_by,flock_fx_quote_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'DRAFT',$16,$17,$17,$18)
        RETURNING *,receipt_date::text`, [receiptNo, dto.companyCode, dto.companyName ?? null, dto.customerId ?? null,
        dto.customerCode, dto.customerName, dto.receiptDate, dto.currencyCode, dto.amountOriginal, quote.rate, cash.base, baseCurrency,
        dto.receiptMethod ?? null, account, bankRef, dto.remark ?? null, actor, quote.id]);
      return { ...rec, id: Number(rec.id) };
    });
  }

  // ── 4. 确认收款（核销分摊，全事务）──────────────────────────────────────

  async confirm(receiptId: string, dto: ConfirmArReceiptDto) {
    const rec = await this.assertReceiptOwnership(receiptId);

    const dedicated = String(rec.receipt_no).startsWith('FR-');
    if (dedicated && dto.receiveAccountId?.trim()) {
      throw new BadRequestException('交付收款确认须使用草稿中的原资金账户');
    }
    if (dedicated && rec.flock_fx_quote_id && isFlockFxCurrencyPair(rec.currency_code, rec.base_currency)) {
      return this.confirmFlockFx(receiptId, dto, rec.company_code);
    }
    if (rec.status==='CONFIRMED' && dedicated) {
      const alloc=dto.allocations?.[0];
      const detail=await this.findById(receiptId);
      if (alloc && dto.allocations.length===1 && detail.allocations.length===1
        && String(rec.receipt_no).startsWith('FR-' + alloc.arInvoiceId + '-')
        && String(detail.allocations[0].ar_invoice_id)===alloc.arInvoiceId
        && flockMoneyCents(detail.allocations[0].allocated_amount_original)===flockMoneyCents(alloc.allocatedAmountOriginal)) return detail;
      throw new ConflictException('收款已确认，重试内容与原核销不同');
    }
    if (rec.status !== 'DRAFT') {
      throw new BadRequestException(`收款单状态 ${rec.status} 不允许确认`);
    }
    // 允许未指定 AR 的普通收款先确认入账；有分摊时仍逐笔核销应收。
    // 资金账户必须来自 DTO 的账户 ID 或创建草稿时保存的账户编码。
    const allocations = dto.allocations ?? [];
    let flockReceipt = false;

    const totalAllocated = allocations.reduce(
      (s, a) => s + Number(a.allocatedAmountOriginal), 0,
    );
    if (totalAllocated > Number(rec.amount_original) + 0.005) {
      throw new BadRequestException(
        `总分摊金额 ${totalAllocated} 超过收款金额 ${rec.amount_original}`,
      );
    }

    const user = this.currentUser();

    // ── 事务开始 ────────────────────────────────────────────────────────────
    const qr = this.ds.createQueryRunner();
    await qr.connect();
    await qr.startTransaction('SERIALIZABLE');

    try {
      if (dedicated) {
        const [locked] = await qr.query('SELECT status FROM fin_ar_receipts WHERE id=$1 FOR UPDATE', [receiptId]);
        if (locked?.status !== 'DRAFT') throw new ConflictException('收款单状态已变化，请重新读取');
      }
      const allocatedByInvoice = new Map<string, number>();
      // a. 逐条校验 AR 余额（行锁）
      for (const alloc of allocations) {
        const arRows = await qr.query(
          `SELECT id, ar_no, balance_amount_original, currency_code, company_code, project_code,customer_code,base_currency,status
           FROM fin_ar_invoices WHERE id = $1 FOR UPDATE`,
          [alloc.arInvoiceId],
        );
        if (!arRows.length) {
          throw new BadRequestException(`AR Invoice #${alloc.arInvoiceId} 不存在`);
        }
        const ar = arRows[0];

        if (isFlockArNumber(ar.ar_no)) {
          flockReceipt = true;
          if (!String(rec.receipt_no).startsWith('FR-' + alloc.arInvoiceId + '-')) {
            throw new BadRequestException('请从鸡群交付应收发起原单收款');
          }
          if ((!user.scopeAll && user.scopeLevel==='PROJECT') || ar.company_code!==rec.company_code
            || !rec.customer_code || ar.customer_code!==rec.customer_code || ar.currency_code!==rec.currency_code
            || ar.base_currency!==rec.currency_code || rec.base_currency!==rec.currency_code || rec.project_code || ar.project_code
            || !['OPEN','OVERDUE','PARTIALLY_RECEIVED'].includes(ar.status)) {
            throw new BadRequestException('交付应收的公司、客户、原币或应收状态与收款不一致');
          }
          const amount = flockMoneyCents(rec.amount_original);
          if (allocations.length!==1 || amount===0n || flockMoneyCents(alloc.allocatedAmountOriginal)!==amount
            || amount>flockMoneyCents(ar.balance_amount_original) || flockMoneyCents(rec.amount_base)!==amount
            || Number(rec.exchange_rate)!==1 || !rec.received_account_code?.trim()) {
            throw new BadRequestException('每笔鸡群收款须有同币种入账账户，并全额分摊至一张交付应收');
          }
        }

        // DataScope 验证
        const userCodes = user.companyCodes;
        if (!user.scopeAll && userCodes.length === 0) {
          throw new ForbiddenException('无权核销 AR Invoice（数据范围未配置）');
        }
        if (!user.scopeAll && !userCodes.includes(ar.company_code)) {
          throw new ForbiddenException(`无权核销公司 ${ar.company_code} 的 AR Invoice`);
        }
        if (!user.scopeAll && user.scopeLevel === 'PROJECT' && user.projectCodes.length > 0) {
          if (ar.project_code && !user.projectCodes.includes(ar.project_code)) {
            throw new ForbiddenException(`无权核销项目 ${ar.project_code} 的 AR Invoice`);
          }
        }

        if (ar.company_code !== rec.company_code) throw new BadRequestException('收款与应收必须属于同一公司');
        if (ar.currency_code !== rec.currency_code) throw new BadRequestException('收款与应收必须使用同一原币');
        if (ar.customer_code?.trim() && rec.customer_code?.trim() && ar.customer_code !== rec.customer_code) {
          throw new BadRequestException('收款与应收客户不一致');
        }

        const invoiceId = String(ar.id);
        const allocated = (allocatedByInvoice.get(invoiceId) ?? 0) + Number(alloc.allocatedAmountOriginal);
        if (allocated > Number(ar.balance_amount_original) + 0.005) {
          throw new BadRequestException(
            `AR ${ar.ar_no} 余额 ${ar.balance_amount_original}，` +
            `本次累计分摊 ${allocated} 超额`,
          );
        }
        allocatedByInvoice.set(invoiceId, allocated);
      }

      if (dedicated && !flockReceipt) throw new BadRequestException('交付收款只能核销指定应收');
      // b. 收款单 → CONFIRMED
      const confirmed = await qr.query(`WITH changed AS (
        UPDATE fin_ar_receipts SET status='CONFIRMED',updated_by=$1,updated_at=now()
        WHERE id=$2 AND status='DRAFT' RETURNING id
      ) SELECT id FROM changed`,[user.userId,receiptId]);
      if (confirmed.length!==1) throw new ConflictException('收款单状态已变化，请重新读取');

      // c. 写分摊记录 + 更新 AR 余额/状态
      for (const alloc of allocations) {
        const exRate = Number(rec.exchange_rate ?? 1);
        const allocOriginal = flockReceipt ? rec.amount_original : alloc.allocatedAmountOriginal;
        const allocBase = flockReceipt ? rec.amount_original : Math.round(Number(allocOriginal) * exRate * 100) / 100;

        // 插入分摊记录
        await qr.query(
          `INSERT INTO fin_ar_receipt_allocations
             (receipt_id, receipt_no, ar_invoice_id, ar_no,
              allocated_amount_original, allocated_amount_base, currency_code)
           SELECT $1, $2, $3, ar_no, $4, $5, currency_code
           FROM fin_ar_invoices WHERE id = $3`,
          [receiptId, rec.receipt_no, alloc.arInvoiceId,
           allocOriginal, allocBase],
        );

        // 更新 AR received + balance
        await qr.query(
          `UPDATE fin_ar_invoices
           SET received_amount_original = received_amount_original + $1,
               received_amount_base     = received_amount_base     + $2,
               balance_amount_original  = GREATEST(0, balance_amount_original - $1),
               balance_amount_base      = GREATEST(0, balance_amount_base     - $2),
               updated_at = now()
           WHERE id = $3`,
          [allocOriginal, allocBase, alloc.arInvoiceId],
        );

        // 重算 AR 状态（在同一事务内）
        const updatedAr = await qr.query(
          `SELECT amount_original, received_amount_original, balance_amount_original, status FROM fin_ar_invoices WHERE id = $1`,
          [alloc.arInvoiceId],
        );
        if (updatedAr.length) {
          const ar      = updatedAr[0];
          const amount  = Number(ar.amount_original);
          const received= Number(ar.received_amount_original);
          const balance = Math.max(0, amount - received);
          let newStatus = ar.status;
          let newColStatus = 'UNRECEIVED';
          if (!['CANCELLED','DISPUTED','WRITTEN_OFF'].includes(ar.status)) {
            if (received <= 0) {
              newStatus = 'OPEN'; newColStatus = 'UNRECEIVED';
            } else if (flockReceipt ? flockMoneyCents(ar.balance_amount_original) === 0n : balance <= 0.005) {
              newStatus = 'RECEIVED'; newColStatus = 'RECEIVED';
            } else {
              newStatus = 'PARTIALLY_RECEIVED'; newColStatus = 'PARTIAL';
            }
          }
          await qr.query(
            `UPDATE fin_ar_invoices SET status=$1, collection_status=$2, updated_at=now() WHERE id=$3`,
            [newStatus, newColStatus, alloc.arInvoiceId],
          );
        }
      }

      // d. 优先使用确认请求的账户 ID；否则使用草稿保存的账户编码。
      const receiveAccountId = dto.receiveAccountId?.trim();
      const receivedAccountCode = String(rec.received_account_code || '').trim();
      if (receiveAccountId || receivedAccountCode) {
        const accountLookup = receiveAccountId
          ? { clause: 'id = $1', value: receiveAccountId, label: receiveAccountId }
          : { clause: 'account_code = $1', value: receivedAccountCode, label: receivedAccountCode };
        const accRows = await qr.query(
          `SELECT id, account_code, account_name, company_code, company_name,
                  currency_code, current_balance, status
           FROM fin_cash_accounts WHERE ${accountLookup.clause} FOR UPDATE`,
          [accountLookup.value],
        );
        if (!accRows.length) throw new NotFoundException(`资金账户 ${accountLookup.label} 不存在`);
        const acc = accRows[0];
        if (acc.company_code !== rec.company_code) {
          throw new ForbiddenException(`资金账户 ${acc.account_code} 不属于收款公司 ${rec.company_code}`);
        }
        if (acc.currency_code !== rec.currency_code) throw new BadRequestException('资金账户必须与收款同币种');
        if (acc.status !== 'ACTIVE') {
          throw new BadRequestException(`资金账户状态 ${acc.status}，不允许入账`);
        }

        const amount = flockReceipt ? flockMoneyNumber(flockMoneyCents(rec.amount_original)) : Number(rec.amount_original);
        if (flockReceipt) flockMoneyNumber(flockMoneyCents(acc.current_balance)+flockMoneyCents(rec.amount_original));
        const newBalance = await this.cashAccSvc.applyBalance(
          qr, String(acc.id), amount, user.userId,
        );
        await this.cashTxnSvc.writeTransaction({
          qr,
          accountId: acc.id,
          accountCode: acc.account_code,
          accountName: acc.account_name,
          companyCode: acc.company_code,
          companyName: acc.company_name,
          direction: 'IN',
          sourceType: 'AR_RECEIPT',
          sourceId: receiptId,
          sourceNo: rec.receipt_no,
          currencyCode: acc.currency_code,
          amount,
          balanceAfter: newBalance,
          remark: `AR 收款核销 ${rec.receipt_no}`,
          createdBy: user.userId,
        });
      }

      await qr.commitTransaction();
      this.logger.log(`[AR] 确认收款 #${receiptId} (${rec.receipt_no}) 核销 ${allocations.length} 条 AR`);
      return this.findById(receiptId);

    } catch (err) {
      await qr.rollbackTransaction();
      this.logger.error(`[AR] confirm 事务回滚: ${(err as Error).message}`);
      throw err;
    } finally {
      await qr.release();
    }
  }

  private async confirmFlockFx(receiptId: string, dto: ConfirmArReceiptDto, companyCode: string) {
    const user = this.currentUser();
    const requested = dto.allocations?.[0];
    if (!requested || dto.allocations.length !== 1) throw new BadRequestException('每笔 LAK 收款须全额核销一张交付应收');
    await this.ds.transaction(async manager => {
      // Continuation quote approval also holds the policy lock before taking receipt or invoice row locks.
      await this.lockFlockFxCurrencyPolicy(manager, companyCode);
      const [rec] = await manager.query(`SELECT *,receipt_date::text AS receipt_day
        FROM fin_ar_receipts WHERE id=$1 AND company_code=$2 FOR UPDATE`, [receiptId, companyCode]);
      if (!rec?.flock_fx_quote_id || !rec.receipt_no.startsWith('FR-' + requested.arInvoiceId + '-')
        || flockMoneyCents(rec.amount_original) !== flockMoneyCents(requested.allocatedAmountOriginal)
        || !isFlockFxCurrencyPair(rec.currency_code, rec.base_currency) || rec.project_code) {
        throw new ConflictException('LAK 收款、交付应收和核销原币金额不一致');
      }
      this.assertWritableOwnership(rec.company_code, rec.project_code);
      const [ar] = await manager.query(`SELECT *,invoice_date::text AS invoice_day FROM fin_ar_invoices WHERE id=$1 FOR UPDATE`,
        [requested.arInvoiceId]);
      if (!ar?.flock_fx_quote_id || !isFlockArNumber(ar.ar_no) || ar.company_code !== rec.company_code
        || ar.customer_code !== rec.customer_code || ar.currency_code !== rec.currency_code || ar.base_currency !== rec.base_currency
        || !rec.customer_code || ar.project_code || !rec.bank_ref) {
        throw new ConflictException('LAK 收款和原应收的公司、客户、币种或凭据不一致');
      }
      const [invoiceQuote] = await manager.query(`SELECT id FROM fin_flock_ar_fx_quotes
        WHERE id=$1 AND company_code=$2`, [ar.flock_fx_quote_id, ar.company_code]);
      if (!invoiceQuote) throw new ConflictException('原应收汇率快照与公司不一致，须交财务核对');
      if (rec.status === 'CONFIRMED') {
        const [posted] = await manager.query(`SELECT 1 FROM fin_flock_ar_fx_events e
          JOIN fin_ar_receipt_allocations a ON a.id=e.allocation_id AND a.receipt_id=e.receipt_id AND a.ar_invoice_id=e.invoice_id
          JOIN fin_cash_transactions t ON t.id=e.cash_transaction_id AND t.source_type='AR_RECEIPT' AND t.source_id=e.receipt_id
          WHERE e.receipt_id=$1 AND e.direction='IN' AND e.invoice_id=$2 AND e.receipt_quote_id=$3
            AND a.allocated_amount_original=$4 AND e.cash_base=$5 AND a.allocated_amount_base=e.ar_release_base
            AND t.direction='IN' AND t.account_id=e.account_id AND t.amount=$4 AND t.currency_code=$6
            AND e.payment_reference=$7`, [receiptId, ar.id, rec.flock_fx_quote_id, rec.amount_original, rec.amount_base,
          rec.currency_code, rec.bank_ref]);
        if (!posted) throw new ConflictException('收款已确认但原核销凭据不完整，请交财务核对');
        return;
      }
      if (rec.status !== 'DRAFT' || !['OPEN','OVERDUE','PARTIALLY_RECEIVED'].includes(ar.status)) {
        throw new ConflictException('收款草稿或原应收状态不允许核销');
      }
      const amount = flockMoneyCents(rec.amount_original);
      if (amount === 0n || amount > flockMoneyCents(ar.balance_amount_original)) throw new BadRequestException('核销超过原币待收余额');
      const productionOnly = await usesFlockProductionFx(manager, ar.company_code);
      const period = await lockFlockFxPeriod(manager, ar.company_code, ar.invoice_day, rec.receipt_day, productionOnly);
      await assertFlockFxEventOrder(manager, ar.id, rec.receipt_day);
      await lockFlockFxQuote(manager, ar.company_code, rec.receipt_day);
      const quote = await findFlockFxQuote(manager, ar.company_code, rec.receipt_day, productionOnly);
      if (isFlockFxTestQuote(quote)) {
        throw new ConflictException({ message: '该日仅有历史合成测试报价，不能确认新收款', reason_code: 'FX_QUOTE_TEST_ONLY' });
      }
      if (!quote || quote.id !== rec.flock_fx_quote_id || quote.rate !== String(rec.exchange_rate)) {
        throw new ConflictException('收款日报价已变化，请取消草稿并重新核对后录入');
      }
      const amounts = await flockFxPostingAmounts(manager, rec.amount_original, quote.rate, ar.balance_amount_original, ar.balance_amount_base);
      if (flockMoneyCents(amounts.cash_base) !== flockMoneyCents(rec.amount_base)) {
        throw new ConflictException('收款草稿本位金额与报价不一致');
      }
      const [acc] = await manager.query(`SELECT * FROM fin_cash_accounts WHERE account_code=$1
        AND company_code=$2 FOR UPDATE`, [rec.received_account_code, rec.company_code]);
      if (acc?.status !== 'ACTIVE' || acc.currency_code !== rec.currency_code) {
        throw new BadRequestException('请选择本公司启用的 LAK 资金账户');
      }
      const [duplicate] = await manager.query(`SELECT 1 FROM fin_ar_receipts r JOIN fin_cash_transactions t
        ON t.source_id=r.id AND t.source_type='AR_RECEIPT' AND t.direction='IN'
        WHERE t.account_id=$1 AND r.bank_ref=$2 LIMIT 1`, [acc.id, rec.bank_ref]);
      if (duplicate) throw new ConflictException('同一账户的实收凭据已入账');
      const qr = manager.queryRunner!;
      const cash = flockMoneyNumber(amount);
      flockMoneyNumber(flockMoneyCents(acc.current_balance) + amount);
      const balance = await this.cashAccSvc.applyBalance(qr, String(acc.id), cash, user.userId);
      const transaction = await this.cashTxnSvc.writeTransaction({
        qr, accountId: acc.id, accountCode: acc.account_code, accountName: acc.account_name, companyCode: acc.company_code,
        companyName: acc.company_name, direction: 'IN', sourceType: 'AR_RECEIPT', sourceId: receiptId, sourceNo: rec.receipt_no,
        currencyCode: rec.currency_code, amount: cash, balanceAfter: balance, createdBy: user.userId,
        transactionNumber: 'FX-AR-' + receiptId + '-IN', transactionDate: rec.receipt_day + 'T00:00:00+07:00',
      });
      const [allocation] = await manager.query(`INSERT INTO fin_ar_receipt_allocations
        (receipt_id,receipt_no,ar_invoice_id,ar_no,allocated_amount_original,allocated_amount_base,currency_code)
        VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [receiptId, rec.receipt_no, ar.id, ar.ar_no, rec.amount_original, amounts.ar_release_base, rec.currency_code]);
      await manager.query(`INSERT INTO fin_flock_ar_fx_events
        (receipt_id,direction,invoice_id,allocation_id,cash_transaction_id,receipt_quote_id,payment_reference,account_id,
         posting_date,period_version,cash_base,ar_release_base,fx_difference,actor)
        VALUES($1,'IN',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [receiptId, ar.id, allocation.id, transaction.id, quote.id, rec.bank_ref, acc.id, rec.receipt_day, period.version,
        amounts.cash_base, amounts.ar_release_base, amounts.fx_difference, user.userId]);
      await manager.query(`UPDATE fin_ar_invoices SET
        received_amount_original=received_amount_original+$2::numeric,received_amount_base=received_amount_base+$3::numeric,
        balance_amount_original=balance_amount_original-$2::numeric,balance_amount_base=balance_amount_base-$3::numeric,
        status=CASE WHEN balance_amount_original=$2::numeric THEN 'RECEIVED' ELSE 'PARTIALLY_RECEIVED' END,
        collection_status=CASE WHEN balance_amount_original=$2::numeric THEN 'RECEIVED' ELSE 'PARTIAL' END,
        updated_by=$4,updated_at=now() WHERE id=$1`, [ar.id, rec.amount_original, amounts.ar_release_base, user.userId]);
      await manager.query(`UPDATE fin_ar_receipts SET status='CONFIRMED',updated_by=$2,updated_at=now() WHERE id=$1`,
        [receiptId, user.userId]);
    });
    return this.findById(receiptId);
  }

  async reverseFlockReceipt(receiptId: string, inputReason?: string, refundReference?: string, refundDate?: string) {
    const reason = inputReason?.trim();
    if (!reason || reason.length>500) throw new BadRequestException('请填写 1 至 500 字的冲销依据');
    const scoped = await this.assertReceiptOwnership(receiptId);
    const user = this.currentUser();
    if (!user.scopeAll && user.scopeLevel==='PROJECT') throw new ForbiddenException('须由公司范围财务冲销交付收款');
    const scopedFx = !!scoped.flock_fx_quote_id && isFlockFxCurrencyPair(scoped.currency_code, scoped.base_currency);

    const qr = this.ds.createQueryRunner();
    await qr.connect();
    await qr.startTransaction();
    try {
      if (scopedFx) await this.lockFlockFxCurrencyPolicy(qr.manager, scoped.company_code);
      const [rec] = await qr.query(`SELECT *,receipt_date::text AS receipt_day FROM fin_ar_receipts WHERE id=$1 AND company_code=$2 FOR UPDATE`,
        [receiptId,scoped.company_code]);
      if (!rec || !['CONFIRMED','CANCELLED'].includes(rec.status) || rec.project_code) {
        throw new ConflictException('收款单未确认或不属于受控鸡群收款');
      }
      const allocations = await qr.query(`SELECT a.*,i.status AS invoice_status,i.ar_no AS invoice_no,
        to_jsonb(i)->>'flock_fx_quote_id' AS invoice_fx_quote_id,
        i.company_code,i.customer_code,i.currency_code AS invoice_currency,i.received_amount_original,i.received_amount_base,
        i.amount_original,i.amount_base,i.base_currency,i.invoice_date::text AS invoice_day
        FROM fin_ar_receipt_allocations a JOIN fin_ar_invoices i ON i.id=a.ar_invoice_id
        WHERE a.receipt_id=$1 ORDER BY i.id FOR UPDATE OF i`,[receiptId]);
      const ar = allocations[0];
      const amount = flockMoneyCents(rec.amount_original);
      let invoiceQuoteOwnedByCompany = false;
      if (ar?.invoice_fx_quote_id) {
        const [invoiceQuote] = await qr.query(`SELECT company_code FROM fin_flock_ar_fx_quotes WHERE id=$1`,
          [ar.invoice_fx_quote_id]);
        invoiceQuoteOwnedByCompany = invoiceQuote?.company_code === ar.company_code;
      }
      // The invoice's immutable quote pin determines whether this is controlled FX.
      // Current company eligibility is intentionally not consulted for continuation.
      const fx = !!ar?.invoice_fx_quote_id && invoiceQuoteOwnedByCompany
        && isFlockFxCurrencyPair(rec.currency_code, rec.base_currency);
      if (fx && !scopedFx) throw new ConflictException('收款币种或报价快照已变化，请重新核对');
      if (allocations.length!==1 || !ar || !isFlockArNumber(ar.invoice_no) || ar.ar_no!==ar.invoice_no
        || ar.receipt_no!==rec.receipt_no || !rec.customer_code || ar.customer_code!==rec.customer_code
        || ar.company_code!==rec.company_code || ar.currency_code!==rec.currency_code || ar.invoice_currency!==rec.currency_code
        || ar.base_currency!==(fx ? rec.base_currency : rec.currency_code) || (fx && !rec.flock_fx_quote_id) || amount===0n
        || flockMoneyCents(ar.allocated_amount_original)!==amount || (!fx && flockMoneyCents(ar.allocated_amount_base)!==amount)) {
        throw new ConflictException('只允许冲销全额核销到一张鸡群交付应收的原币收款');
      }
      const baseRelease = flockMoneyCents(ar.allocated_amount_base);

      const ledger = await qr.query(`SELECT id,account_id,direction,amount,company_code,currency_code,source_no
        FROM fin_cash_transactions WHERE source_type='AR_RECEIPT' AND source_id=$1 ORDER BY id`,[receiptId]) as Array<{id:string;account_id:string;direction:string;amount:string;company_code:string;currency_code:string;source_no:string}>;
      const original = ledger.find(row => row.direction==='IN');
      const matchesReceipt = (row: typeof original) => row && row.company_code===rec.company_code
        && row.currency_code===rec.currency_code && row.source_no===rec.receipt_no && flockMoneyCents(row.amount)===amount;
      const reversal = ledger.find(row => row.direction==='OUT');
      const reference = refundReference?.trim();
      const postedDay = refundDate ?? flockFxToday();
      let postedFx: { cash_base: string; ar_release_base: string; fx_difference: string } | undefined;
      let periodVersion: number | undefined;
      let refundMeasure: { quoteId: string; cashBase: string } | undefined;
      if (fx) {
        if (!reference || reference.length > 100 || !refundDate || refundDate < rec.receipt_day) {
          throw new BadRequestException('请填写不早于实收日的真实退款日期及退款流水编号');
        }
        [postedFx] = await qr.query(`SELECT cash_base::text,ar_release_base::text,fx_difference::text FROM fin_flock_ar_fx_events
          WHERE receipt_id=$1 AND direction='IN' AND invoice_id=$2 AND allocation_id=$3 AND receipt_quote_id=$4
            AND cash_transaction_id=$5 AND cash_base=$6 AND ar_release_base=$7`,
        [receiptId, ar.ar_invoice_id, ar.id, rec.flock_fx_quote_id, original?.id, rec.amount_base, ar.allocated_amount_base]);
        if (!postedFx) throw new ConflictException('原收款缺少完整汇差凭据，请交财务核对');
        if (rec.status === 'CANCELLED') {
          const [reversed] = await qr.query(`SELECT 1 FROM fin_flock_ar_fx_events WHERE receipt_id=$1 AND direction='OUT'
            AND payment_reference=$2 AND posting_date=$3 AND cash_transaction_id=$4
            AND cash_base=-$5::numeric AND ar_release_base=-$6::numeric AND fx_difference=-$7::numeric`,
          [receiptId, reference, postedDay, reversal?.id, postedFx.cash_base, postedFx.ar_release_base, postedFx.fx_difference]);
          if (!reversed) throw new ConflictException('已冲销收款的退款凭据与本次请求不一致');
        } else {
          const productionOnly = await usesFlockProductionFx(qr.manager, rec.company_code);
          const period = await lockFlockFxPeriod(qr.manager, rec.company_code, ar.invoice_day, postedDay, productionOnly);
          await assertFlockFxEventOrder(qr.manager, ar.ar_invoice_id, postedDay);
          periodVersion = period.version;
          await lockFlockFxQuote(qr.manager, rec.company_code, postedDay);
          const quote = await findFlockFxQuote(qr.manager, rec.company_code, postedDay, productionOnly);
          if (!quote) throw new ConflictException('退款日缺少已批准的 LAK→CNY 报价');
          if (isFlockFxTestQuote(quote)) {
            throw new ConflictException({ message: '退款日仅有历史合成测试报价，不能新建冲销', reason_code: 'FX_QUOTE_TEST_ONLY' });
          }
          const [measurement] = await qr.query('SELECT round($1::numeric*$2::numeric,2)::text AS base', [rec.amount_original, quote.rate]);
          if (flockMoneyCents(measurement.base) === 0n) throw new ConflictException('退款折算后为零，请交财务核对');
          refundMeasure = { quoteId: quote.id, cashBase: measurement.base };
        }
      }
      if (rec.status==='CANCELLED' && ledger.length===2 && matchesReceipt(original)
        && matchesReceipt(reversal) && reversal?.account_id===original?.account_id) {
        await qr.commitTransaction();
        return {id:receiptId,status:'CANCELLED',reversed:true};
      }
      if (rec.status!=='CONFIRMED' || ledger.length!==1 || !matchesReceipt(original)
        || ['DISPUTED','CANCELLED','WRITTEN_OFF'].includes(ar.invoice_status)
        || flockMoneyCents(ar.received_amount_original)<amount || flockMoneyCents(ar.received_amount_base)<baseRelease) {
        throw new ConflictException('原收款流水或应收状态不完整，须先核对');
      }
      const [account] = await qr.query(`SELECT * FROM fin_cash_accounts WHERE id=$1 FOR UPDATE`,[original?.account_id]);
      if (!account || account.status!=='ACTIVE' || account.company_code!==rec.company_code || account.currency_code!==rec.currency_code
        || flockMoneyCents(account.current_balance)<amount) throw new ConflictException('原账户余额不足、停用或归属已变');
      if (fx) {
        const [duplicate] = await qr.query(`SELECT 1 FROM fin_flock_ar_fx_events
          WHERE account_id=$1 AND direction='OUT' AND payment_reference=$2`, [account.id, reference]);
        if (duplicate) throw new ConflictException('同一账户的退款凭据已用于冲销');
      }

      const numericAmount = flockMoneyNumber(amount);
      flockMoneyNumber(flockMoneyCents(account.current_balance)-amount);
      const balanceAfter = await this.cashAccSvc.applyBalance(qr,String(account.id),-numericAmount,user.userId);
      const transaction = await this.cashTxnSvc.writeTransaction({qr,accountId:account.id,accountCode:account.account_code,accountName:account.account_name,
        companyCode:account.company_code,companyName:account.company_name,direction:'OUT',sourceType:'AR_RECEIPT',
        sourceId:receiptId,sourceNo:rec.receipt_no,currencyCode:account.currency_code,amount:numericAmount,balanceAfter,
        remark:'鸡群收款冲销：' + reason,createdBy:user.userId,
        ...(fx ? { transactionNumber: 'FX-AR-' + receiptId + '-OUT', transactionDate: postedDay + 'T00:00:00+07:00' } : {})});
      if (postedFx && refundMeasure) {
        await qr.query(`INSERT INTO fin_flock_ar_fx_events
          (receipt_id,direction,invoice_id,allocation_id,cash_transaction_id,receipt_quote_id,payment_reference,account_id,
           posting_date,period_version,cash_base,ar_release_base,fx_difference,actor,refund_quote_id,refund_cash_base,refund_cash_delta)
          VALUES($1,'OUT',$2,$3,$4,$5,$6,$7,$8,$9,-$10::numeric,-$11::numeric,-$12::numeric,$13,$14,-$15::numeric,$10::numeric-$15::numeric)`,
        [receiptId, ar.ar_invoice_id, ar.id, transaction.id, rec.flock_fx_quote_id, reference, account.id, postedDay, periodVersion,
          postedFx.cash_base, postedFx.ar_release_base, postedFx.fx_difference, user.userId, refundMeasure.quoteId, refundMeasure.cashBase]);
      }
      await qr.query(`UPDATE fin_ar_invoices
        SET received_amount_original=received_amount_original-$2::numeric,received_amount_base=received_amount_base-$4::numeric,
          balance_amount_original=amount_original-received_amount_original+$2::numeric,
          balance_amount_base=amount_base-received_amount_base+$4::numeric,
          status=CASE WHEN received_amount_original=$2::numeric THEN 'OPEN' ELSE 'PARTIALLY_RECEIVED' END,
          collection_status=CASE WHEN received_amount_original=$2::numeric THEN 'UNRECEIVED' ELSE 'PARTIAL' END,updated_by=$3,updated_at=now()
        WHERE id=$1`,[ar.ar_invoice_id,rec.amount_original,user.userId,ar.allocated_amount_base]);
      await qr.query(`UPDATE fin_ar_receipts SET status='CANCELLED',remark=COALESCE(remark,'')||$2,updated_by=$3,updated_at=now()
        WHERE id=$1`,[receiptId,' [冲销依据：' + reason + ']',user.userId]);
      await qr.commitTransaction();
      return {id:receiptId,status:'CANCELLED',reversed:true};
    } catch (error) {
      await qr.rollbackTransaction();
      throw error;
    } finally {
      await qr.release();
    }
  }

  // ── 5. 取消收款（仅 DRAFT 可取消）────────────────────────────────────────

  async cancel(receiptId: string, dto: CancelArReceiptDto) {
    const rec = await this.assertReceiptOwnership(receiptId);

    if (rec.status === 'CONFIRMED') {
      throw new BadRequestException('已确认的收款单不能取消（请联系财务主管处理冲销）');
    }
    if (rec.status === 'CANCELLED') {
      throw new BadRequestException('收款单已取消');
    }

    const user = this.currentUser();
    const changed = await this.ds.query(
      `WITH changed AS (UPDATE fin_ar_receipts
       SET status = 'CANCELLED',
           remark = COALESCE(remark, '') || $1,
           updated_by = $2, updated_at = now()
       WHERE id = $3 AND status='DRAFT' RETURNING id) SELECT id FROM changed`,
      [
        dto.reason ? ` [取消原因: ${dto.reason}]` : '',
        user.userId, receiptId,
      ],
    );

    if (changed.length!==1) throw new ConflictException('收款单状态已变化，请重新读取');
    this.logger.log(`[AR] 取消收款草稿 #${receiptId} (${rec.receipt_no})`);
    return { id: receiptId, receiptNo: rec.receipt_no, status: 'CANCELLED' };
  }
}
