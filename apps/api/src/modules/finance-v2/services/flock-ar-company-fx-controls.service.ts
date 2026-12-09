import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { ClsService } from 'nestjs-cls';
import { DataSource, EntityManager } from 'typeorm';
import { hasPerm } from '../../../auth/permissions.util';
import { findFlockFxQuote, flockFxToday, hasFlockManualFxSchema, isFlockFxTestQuote, readFlockFxDayDecision } from './flock-ar-fx';
import type { DataScopeContext } from '../../org/services/data-scope.service';
import type {
  ApproveFlockArCompanyFxQuoteDto,
  OpenFlockArCompanyFxPeriodDto,
  ReadFlockArCompanyFxControlsDto,
} from '../dto/flock-ar-company-fx-controls.dto';

type Purpose = 'PRODUCTION' | 'TEST' | 'LEGACY_UNVERIFIED';
type QuoteRow = {
  id: string;
  company_code: string;
  rate_date: string;
  rate: string;
  revision: number;
  source_reference: string;
  approved_by: string;
  approved_at: string;
  control_purpose: Purpose;
  request_key: string;
};
type PeriodRow = {
  company_code: string;
  period_month: string;
  state: 'OPEN' | 'CLOSED';
  version: number;
  source_reference: string;
  approved_by: string;
  approved_at: string;
  control_purpose: Purpose;
  request_key: string;
};

const functionalCurrency = 'CNY';
const financeTimeZone = 'Asia/Vientiane';

@Injectable()
export class FlockArCompanyFxControlsService {
  constructor(
    @InjectDataSource() private readonly ds: DataSource,
    private readonly cls: ClsService,
  ) {}

  /** Read-only snapshot. A legacy quote/period is returned with its explicit unverified purpose. */
  async read(dto: ReadFlockArCompanyFxControlsDto) {
    this.requireDate(dto.rateDate);
    this.assertCompanyScope(dto.companyCode);
    const [company] = await this.ds.query(`SELECT EXISTS(SELECT 1 FROM sys_organizations
      WHERE org_code=$1 AND org_type='COMPANY' AND status='ACTIVE') AS active`, [dto.companyCode]);
    if (!company?.active) throw new ConflictException('公司不存在或未启用');
    const month = dto.rateDate.slice(0, 7) + '-01';
    const [period] = await this.ds.query(`SELECT company_code,period_month::text,state,version,
        source_reference,approved_by,approved_at::text,control_purpose,request_key
      FROM fin_flock_ar_fx_periods WHERE company_code=$1 AND period_month=$2::date
      ORDER BY version DESC LIMIT 1`, [dto.companyCode, month]) as PeriodRow[];
    const [latestQuoteSnapshot] = await this.ds.query(`SELECT id::text,company_code,rate_date::text,rate::text,revision,
        source_reference,approved_by,approved_at::text,control_purpose,request_key
      FROM fin_flock_ar_fx_quotes WHERE company_code=$1 AND rate_date=$2::date
      ORDER BY revision DESC LIMIT 1`, [dto.companyCode, dto.rateDate]) as QuoteRow[];
    const rangeSchema = await hasFlockManualFxSchema(this.ds.manager);
    const decision = rangeSchema ? await readFlockFxDayDecision(this.ds.manager, dto.companyCode, dto.rateDate) : undefined;
    const quote = await findFlockFxQuote(this.ds.manager, dto.companyCode, dto.rateDate, true, true);
    const eligible = await this.hasApprovedCurrencyPolicy(this.ds.manager, dto.companyCode, dto.rateDate);
    const periodCurrencies = await this.approvedPeriodCurrencies(this.ds.manager, dto.companyCode, month,
      this.nextMonth(month));
    const actor = this.actor();
    const canManage = this.hasCompanyScope(dto.companyCode)
      && hasPerm(actor.permissions, 'MENU_FIN2_AR', 'A')
      && hasPerm(actor.permissions, 'MENU_FIN2_AR_LEDGER', 'E')
      && !actor.shadow;
    return {
      company_code: dto.companyCode,
      currency_pair: 'LAK/CNY',
      quotation: '1 LAK = rate CNY',
      functional_currency: functionalCurrency,
      finance_time_zone: financeTimeZone,
      rate_date: dto.rateDate,
      currency_eligible_for_new_business: eligible,
      period_policy_currencies: periodCurrencies,
      can_open_production_period: canManage && periodCurrencies.length > 0
        && period?.state !== 'CLOSED'
        && !(period?.control_purpose === 'PRODUCTION' && period.state === 'OPEN')
        && period?.control_purpose !== 'TEST',
      period: period ?? null,
      quote: quote ?? null,
      ...(rangeSchema ? {
        can_approve_quote: canManage && !decision && !quote && dto.rateDate <= this.laoToday(),
        quote_state: decision?.action === 'STOP' ? 'STOPPED'
          : quote ? (dto.rateDate > this.laoToday() ? 'SCHEDULED' : 'AVAILABLE') : 'MISSING',
      } : {}),
      latest_quote_snapshot: latestQuoteSnapshot ?? null,
      can_manage: canManage,
    };
  }

  /** Appends a daily production quote. Quote meaning is fixed at exactly 1 LAK = rate CNY. */
  async approveQuote(dto: ApproveFlockArCompanyFxQuoteDto) {
    this.requireDate(dto.rateDate);
    if (dto.rateDate > this.laoToday()) throw new ConflictException('不能批准未来老挝业务日的日报价');
    this.requireSource(dto.sourceReference);
    this.requireRequestKey(dto.requestKey);
    const reference = dto.sourceReference.trim();
    if (isFlockFxTestQuote({ source_reference: reference })) {
      throw new BadRequestException('正式报价须使用独立的生产来源');
    }
    const requestKey = dto.requestKey.trim();
    const parsedRate = this.requireRate(dto.rate);
    if (!Number.isSafeInteger(dto.expectedRevision) || dto.expectedRevision < 0) {
      throw new BadRequestException('报价版本无效');
    }
    if (dto.continuationReceiptId && !dto.continuationInvoiceId) {
      throw new BadRequestException('指定续办收款时必须同时指定对应应收');
    }
    this.assertCanManage(dto.companyCode);

    return this.ds.transaction(async manager => {
      await this.lockPolicy(manager, dto.companyCode);
      await this.lockPeriod(manager, dto.companyCode, this.monthStart(dto.rateDate));
      await this.lockQuote(manager, dto.companyCode, dto.rateDate);
      await this.assertCompanyAndCurrencyActive(manager, dto.companyCode);
      const period = await this.latestPeriod(manager, dto.companyCode, this.monthStart(dto.rateDate));
      this.requireProductionOpenPeriod(period, dto.rateDate);

      const [request] = await manager.query(`SELECT id::text,company_code,rate_date::text,rate::text,revision,
          source_reference,approved_by,approved_at::text,control_purpose,request_key
        FROM fin_flock_ar_fx_quotes WHERE company_code=$1 AND rate_date=$2::date AND request_key=$3`,
      [dto.companyCode, dto.rateDate, requestKey]) as QuoteRow[];
      if (request) {
        if (request.control_purpose === 'PRODUCTION' && request.approved_by === this.actor().userId
          && request.rate === parsedRate && request.source_reference === reference) return request;
        throw new ConflictException('请求编号已用于其他报价版本');
      }

      const [latest] = await manager.query(`SELECT id::text,company_code,rate_date::text,rate::text,revision,
          source_reference,approved_by,approved_at::text,control_purpose,request_key
        FROM fin_flock_ar_fx_quotes WHERE company_code=$1 AND rate_date=$2::date
        ORDER BY revision DESC LIMIT 1`, [dto.companyCode, dto.rateDate]) as QuoteRow[];
      const currentRevision = Number(latest?.revision ?? 0);
      if (currentRevision !== dto.expectedRevision) throw new ConflictException('报价版本已变化，请刷新后重试');
      if (await hasFlockManualFxSchema(manager)
        && (await readFlockFxDayDecision(manager, dto.companyCode, dto.rateDate)
          || await findFlockFxQuote(manager, dto.companyCode, dto.rateDate, true, true))) {
        throw new ConflictException({
          message: '该日已配置正式报价或受区间管理，请通过人工汇率区间办理更正',
          reason_code: 'FX_MANUAL_RANGE_REQUIRED',
        });
      }

      const eligible = await this.hasApprovedCurrencyPolicy(manager, dto.companyCode, dto.rateDate);
      let continuation: { invoiceId: string; receiptId?: string } | undefined;
      if (!eligible) {
        if (!dto.continuationInvoiceId) {
          throw new ConflictException('该日没有有效的 LAK 公司币种资格；只有既有应收续办可使用新报价');
        }
        continuation = await this.assertExistingArContinuation(manager, dto);
      } else if (dto.continuationInvoiceId || dto.continuationReceiptId) {
        continuation = await this.assertExistingArContinuation(manager, dto);
      }
      const [unverifiedSource] = await manager.query(`SELECT 1 FROM fin_flock_ar_fx_quotes
        WHERE company_code=$1 AND rate_date=$2::date AND control_purpose<>'PRODUCTION'
          AND upper(btrim(source_reference))=upper($3) LIMIT 1`, [dto.companyCode, dto.rateDate, reference]);
      if (unverifiedSource) {
        throw new BadRequestException('生产报价须提供独立于历史未核验报价的来源凭据');
      }

      const [row] = await manager.query(`INSERT INTO fin_flock_ar_fx_quotes
        (company_code,rate_date,rate,revision,source_reference,approved_by,control_purpose,request_key)
        VALUES($1,$2::date,$3::numeric,$4,$5,$6,'PRODUCTION',$7)
        RETURNING id::text,company_code,rate_date::text,rate::text,revision,source_reference,
          approved_by,approved_at::text,control_purpose,request_key`,
      [dto.companyCode, dto.rateDate, parsedRate, currentRevision + 1, dto.sourceReference.trim(),
        this.actor().userId, requestKey]);
      return { ...row, continuation: continuation ?? null } as QuoteRow & { continuation: unknown };
    });
  }

  /** Appends the first production OPEN month version, or supersedes a legacy OPEN snapshot. */
  async openPeriod(dto: OpenFlockArCompanyFxPeriodDto) {
    this.requireDate(dto.periodMonth);
    if (!dto.periodMonth.endsWith('-01')) throw new BadRequestException('记账期间须使用公司本地月份首日');
    this.requireSource(dto.sourceReference);
    this.requireRequestKey(dto.requestKey);
    const reference = dto.sourceReference.trim();
    const requestKey = dto.requestKey.trim();
    if (!Number.isSafeInteger(dto.expectedVersion) || dto.expectedVersion < 0) {
      throw new BadRequestException('期间版本无效');
    }
    this.assertCanManage(dto.companyCode);
    const nextMonth = this.nextMonth(dto.periodMonth);

    return this.ds.transaction(async manager => {
      await this.lockPolicy(manager, dto.companyCode, 'CNY');
      await this.lockPolicy(manager, dto.companyCode, 'LAK');
      await this.lockPeriod(manager, dto.companyCode, dto.periodMonth);
      await this.assertCompanyActive(manager, dto.companyCode);
      const [request] = await manager.query(`SELECT company_code,period_month::text,state,version,
          source_reference,approved_by,approved_at::text,control_purpose,request_key
        FROM fin_flock_ar_fx_periods WHERE company_code=$1 AND period_month=$2::date AND request_key=$3`,
      [dto.companyCode, dto.periodMonth, requestKey]) as PeriodRow[];
      if (request) {
        if (request.state === 'OPEN' && request.control_purpose === 'PRODUCTION'
          && request.approved_by === this.actor().userId && request.source_reference === reference) return request;
        throw new ConflictException('请求编号已用于其他记账期间版本');
      }

      const latest = await this.latestPeriod(manager, dto.companyCode, dto.periodMonth);
      const currentVersion = Number(latest?.version ?? 0);
      if (currentVersion !== dto.expectedVersion) throw new ConflictException('记账期间版本已变化，请刷新后重试');
      if (latest?.state === 'CLOSED') throw new ConflictException('已关闭的记账期间不能重新开放');
      if (latest?.control_purpose === 'TEST') throw new ConflictException('最新期间是测试版本，须先由财务核清');
      if (latest?.control_purpose === 'PRODUCTION' && latest.state === 'OPEN') {
        throw new ConflictException('生产记账期间已经开放');
      }
      if (latest?.source_reference.trim() === reference) {
        throw new BadRequestException('生产期间须使用独立于旧版本的审批来源凭据');
      }
      const currencies = await this.approvedPeriodCurrencies(manager, dto.companyCode, dto.periodMonth, nextMonth);
      if (!currencies.length) {
        throw new ConflictException('LAK/CNY 公司币种批准资格在该公司本地月份内无有效日期');
      }
      const [row] = await manager.query(`INSERT INTO fin_flock_ar_fx_periods
        (company_code,period_month,state,version,source_reference,approved_by,control_purpose,request_key)
        VALUES($1,$2::date,'OPEN',$3,$4,$5,'PRODUCTION',$6)
        RETURNING company_code,period_month::text,state,version,source_reference,approved_by,
          approved_at::text,control_purpose,request_key`,
      [dto.companyCode, dto.periodMonth, currentVersion + 1, reference,
        this.actor().userId, requestKey]) as PeriodRow[];
      return row;
    });
  }

  private async assertExistingArContinuation(manager: EntityManager, dto: ApproveFlockArCompanyFxQuoteDto) {
    const [invoice] = await manager.query(`SELECT id::text,ar_no,company_code,currency_code,base_currency,
        status,invoice_date::text,balance_amount_original > 0 AS has_open_balance
      FROM fin_ar_invoices WHERE id=$1 FOR SHARE`, [dto.continuationInvoiceId]);
    if (!invoice || invoice.company_code !== dto.companyCode || invoice.currency_code !== 'LAK'
      || invoice.base_currency !== functionalCurrency || !String(invoice.ar_no).startsWith('AR-FLOCK-')
      || ['CANCELLED', 'DISPUTED', 'WRITTEN_OFF'].includes(invoice.status)) {
      throw new ConflictException('续办应收不存在、币种/公司不符，或状态不可续办');
    }
    if (dto.rateDate < String(invoice.invoice_date).slice(0, 10)) {
      throw new ConflictException('续办报价日期不能早于原应收日期');
    }
    if (invoice.has_open_balance === true) {
      if (!['OPEN', 'PARTIALLY_RECEIVED'].includes(invoice.status)) {
        throw new ConflictException('待收余额与应收状态不一致，须先由财务核对');
      }
      if (dto.continuationReceiptId) throw new BadRequestException('有待收余额时无需指定退款收款流水');
      return { invoiceId: String(invoice.id), proof: 'OPEN_BALANCE' as const };
    }
    if (invoice.status !== 'RECEIVED') throw new ConflictException('应收余额为零但状态并非已收清，须先由财务核对');
    if (!dto.continuationReceiptId) {
      throw new ConflictException('该应收已无待收余额；续办必须指定一笔已确认且尚未冲销的原收款');
    }
    const [receiptProof] = await manager.query(`SELECT r.id::text AS receipt_id,r.receipt_no,e.payment_reference,
        e.posting_date::text AS receipt_date,e.cash_transaction_id::text
      FROM fin_flock_ar_fx_events e
      JOIN fin_ar_receipts r ON r.id=e.receipt_id
      JOIN fin_cash_transactions ct ON ct.id=e.cash_transaction_id
      JOIN fin_cash_accounts ca ON ca.id=e.account_id
      JOIN fin_ar_receipt_allocations a ON a.id=e.allocation_id
      WHERE e.invoice_id=$1 AND e.receipt_id=$2 AND e.direction='IN'
        AND r.status='CONFIRMED' AND r.company_code=$3 AND r.currency_code='LAK'
        AND a.receipt_id=r.id AND a.ar_invoice_id=$1
        AND ct.source_type='AR_RECEIPT' AND ct.source_id=r.id AND ct.source_no=r.receipt_no
        AND ct.account_id=e.account_id AND ct.company_code=r.company_code
        AND ct.currency_code=r.currency_code AND ct.direction='IN'
        AND ca.status='ACTIVE' AND ca.company_code=r.company_code AND ca.currency_code=r.currency_code
        AND e.payment_reference<>''
        AND NOT EXISTS(SELECT 1 FROM fin_flock_ar_fx_events reversal
          WHERE reversal.receipt_id=e.receipt_id AND reversal.direction='OUT')
      FOR SHARE OF r,e`, [dto.continuationInvoiceId, dto.continuationReceiptId, dto.companyCode]);
    if (!receiptProof) throw new ConflictException('找不到该应收对应的已确认原收款，或该收款已冲销');
    if (dto.rateDate < String(receiptProof.receipt_date).slice(0, 10)) {
      throw new ConflictException('续办报价日期不能早于原收款日期');
    }
    return {
      invoiceId: String(invoice.id),
      receiptId: String(receiptProof.receipt_id),
      receiptNo: receiptProof.receipt_no,
      paymentReference: receiptProof.payment_reference,
      proof: 'CONFIRMED_UNREVERSED_RECEIPT' as const,
    };
  }

  private async approvedPeriodCurrencies(manager: EntityManager, companyCode: string,
    start: string, nextMonth: string): Promise<string[]> {
    const rows = await manager.query(`SELECT DISTINCT s.currency_code
      FROM fin_flock_ar_currency_policy_events s
      JOIN fin_flock_ar_currency_policy_events a ON a.company_code=s.company_code
        AND a.currency_code=s.currency_code AND a.target_version=s.event_version AND a.event_type='APPROVED'
      JOIN sys_dict currency ON currency.dict_type='SYS_CURRENCY'
        AND currency.dict_code=s.currency_code AND currency.status='ACTIVE'
      WHERE s.company_code=$1 AND s.currency_code IN ('CNY','LAK') AND s.event_type='SUBMITTED'
        AND EXISTS(SELECT 1 FROM sys_dict base_currency
          WHERE base_currency.dict_type='SYS_CURRENCY' AND base_currency.dict_code='CNY' AND base_currency.status='ACTIVE')
        AND GREATEST(s.valid_from,$2::date) < LEAST(s.valid_through_exclusive,$3::date,
          COALESCE((SELECT MIN(stop.effective_date) FROM fin_flock_ar_currency_policy_events stop
            WHERE stop.company_code=s.company_code AND stop.currency_code=s.currency_code
              AND stop.event_type='SUSPENDED' AND stop.target_version=s.event_version), 'infinity'::date))
      ORDER BY s.currency_code`, [companyCode, start, nextMonth]);
    return rows.map((row: { currency_code: string }) => row.currency_code);
  }

  private async hasApprovedCurrencyPolicy(manager: EntityManager, companyCode: string, rateDate: string) {
    const rows = await manager.query(`SELECT s.event_version
      FROM fin_flock_ar_currency_policy_events s
      JOIN fin_flock_ar_currency_policy_events a ON a.company_code=s.company_code
        AND a.currency_code=s.currency_code AND a.target_version=s.event_version AND a.event_type='APPROVED'
      JOIN sys_dict currency ON currency.dict_type='SYS_CURRENCY'
        AND currency.dict_code=s.currency_code AND currency.status='ACTIVE'
      WHERE s.company_code=$1 AND s.currency_code='LAK' AND s.event_type='SUBMITTED'
        AND s.valid_from <= $2::date AND $2::date < s.valid_through_exclusive
        AND NOT EXISTS(SELECT 1 FROM fin_flock_ar_currency_policy_events stop
          WHERE stop.company_code=s.company_code AND stop.currency_code='LAK'
            AND stop.event_type='SUSPENDED' AND stop.target_version=s.event_version
            AND stop.effective_date <= $2::date)
      LIMIT 2`, [companyCode, rateDate]);
    return rows.length === 1;
  }

  private async assertCompanyAndCurrencyActive(manager: EntityManager, companyCode: string) {
    const [row] = await manager.query(`SELECT
      EXISTS(SELECT 1 FROM sys_organizations WHERE org_code=$1 AND org_type='COMPANY' AND status='ACTIVE') AS active,
      EXISTS(SELECT 1 FROM sys_dict WHERE dict_type='SYS_CURRENCY' AND dict_code='LAK' AND status='ACTIVE') AS lak_active,
      EXISTS(SELECT 1 FROM sys_dict WHERE dict_type='SYS_CURRENCY' AND dict_code='CNY' AND status='ACTIVE') AS cny_active`, [companyCode]);
    if (!row?.active) throw new ConflictException('公司不存在或未启用');
    if (!row?.lak_active || !row?.cny_active) throw new ConflictException('CNY/LAK 币种主数据未启用');
  }

  private async assertCompanyActive(manager: EntityManager, companyCode: string) {
    const [row] = await manager.query(`SELECT EXISTS(SELECT 1 FROM sys_organizations
      WHERE org_code=$1 AND org_type='COMPANY' AND status='ACTIVE') AS active`, [companyCode]);
    if (!row?.active) throw new ConflictException('公司不存在或未启用');
  }

  private async latestPeriod(manager: EntityManager, companyCode: string, month: string) {
    const [row] = await manager.query(`SELECT company_code,period_month::text,state,version,source_reference,
        approved_by,approved_at::text,control_purpose,request_key
      FROM fin_flock_ar_fx_periods WHERE company_code=$1 AND period_month=$2::date
      ORDER BY version DESC LIMIT 1`, [companyCode, month]) as PeriodRow[];
    return row;
  }

  private requireProductionOpenPeriod(period: PeriodRow | undefined, rateDate: string) {
    if (!period || period.state !== 'OPEN' || period.control_purpose !== 'PRODUCTION') {
      throw new ConflictException('该月没有已批准的生产开放期间');
    }
    if (period.period_month.slice(0, 7) !== rateDate.slice(0, 7)) {
      throw new ConflictException('报价日期与生产记账期间不一致');
    }
  }

  private async lockPeriod(manager: EntityManager, companyCode: string, month: string) {
    await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`flock-ar-fx-period:${companyCode}:${month}`]);
  }

  private async lockQuote(manager: EntityManager, companyCode: string, rateDate: string) {
    await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`flock-ar-fx:${companyCode}:${rateDate}`]);
  }

  private async lockPolicy(manager: EntityManager, companyCode: string, currencyCode: 'CNY' | 'LAK' = 'LAK') {
    await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`flock-ar-currency-policy:${companyCode}:${currencyCode}`]);
  }

  private assertCanManage(companyCode: string) {
    const actor = this.actor();
    if (!actor.userId || actor.shadow || !hasPerm(actor.permissions, 'MENU_FIN2_AR', 'A')
      || !hasPerm(actor.permissions, 'MENU_FIN2_AR_LEDGER', 'E')) {
      throw new ForbiddenException('公司日报价和期间须由有权限的财务本人办理');
    }
    this.assertCompanyScope(companyCode);
  }

  private assertCompanyScope(companyCode: string) {
    if (!companyCode?.trim()) throw new ForbiddenException('缺少公司归属');
    const scope = this.scope();
    if (scope.isGlobal) return;
    if (scope.scopeLevel === 'PROJECT' || !scope.allowedCompanyCodes.includes(companyCode)) {
      throw new ForbiddenException('无权办理该公司的 LAK 报价或记账期间');
    }
    const granted = scope.scopeLevel === 'COMPANY'
      ? scope.allowedExplicitBreedingCompanyCodes ?? []
      : scope.allowedBreedingCompanyCodes ?? [];
    if (!granted.includes(companyCode)) throw new ForbiddenException('无权办理该公司的 LAK 报价或记账期间');
  }

  private hasCompanyScope(companyCode: string) {
    try {
      this.assertCompanyScope(companyCode);
      return true;
    } catch {
      return false;
    }
  }

  private scope() {
    const scope = this.cls.get<DataScopeContext | undefined>('dataScope');
    if (!scope) throw new ForbiddenException('公司数据范围未配置');
    return scope;
  }

  private actor() {
    const user = this.cls.get<Record<string, unknown> | undefined>('user');
    const permissions = user?.permissions;
    return {
      userId: String(user?.userId ?? user?.id ?? ''),
      permissions: Array.isArray(permissions) && permissions.every(value => typeof value === 'string')
        ? permissions as string[] : undefined,
      shadow: Boolean(user?.impersonatedBy),
    };
  }

  private requireDate(value: string) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(new Date(value).valueOf())
      || new Date(value).toISOString().slice(0, 10) !== value) {
      throw new BadRequestException('日期须为有效的 YYYY-MM-DD（Asia/Vientiane）');
    }
  }

  private laoToday() {
    return flockFxToday();
  }

  private monthStart(date: string) {
    return date.slice(0, 7) + '-01';
  }

  private nextMonth(month: string) {
    const year = Number(month.slice(0, 4));
    const value = Number(month.slice(5, 7));
    const nextYear = value === 12 ? year + 1 : year;
    const nextValue = value === 12 ? 1 : value + 1;
    return `${nextYear}-${String(nextValue).padStart(2, '0')}-01`;
  }

  private requireSource(value: string) {
    if (!value?.trim() || value.trim().length > 250) throw new BadRequestException('请填写有效审批来源凭据');
  }

  private requireRequestKey(value: string) {
    if (!value?.trim() || value.trim().length > 100) throw new BadRequestException('请求编号无效');
  }

  private requireRate(value: string) {
    if (!/^\d{1,10}(?:\.\d{1,8})?$/.test(value) || !Number.isFinite(Number(value)) || Number(value) <= 0) {
      throw new BadRequestException('汇率须为正数，方向固定为 1 LAK = X CNY，最多 8 位小数');
    }
    return value;
  }
}
