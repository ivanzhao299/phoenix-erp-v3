import { BadRequestException, ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { ClsService } from 'nestjs-cls';
import { DataSource, EntityManager } from 'typeorm';
import { hasPerm } from '../../../auth/permissions.util';
import { flockFxToday } from './flock-ar-fx';
import { FlockArCurrencyPoliciesService } from './flock-ar-currency-policies.service';
import {
  DecideFlockArManualFxRangeDto,
  PreviewFlockArManualFxRangeDto,
  ReadFlockArManualFxRequestsDto,
  SubmitFlockArManualFxRangeDto,
} from '../dto/flock-ar-manual-fx.dto';

type RequestKind = 'PUBLISH' | 'REPLACE' | 'STOP';
type ExpectedDay = { date: string; quoteRevision: number | null; decisionVersion: number | null };
type ManualRange = { validFrom: string; validThrough: string; throughExclusive: string; month: string; dates: string[] };
type Quote = { id: string; rate: string; revision: number; source_reference: string };
type ManualActor = { userId: string; permissions: string[]; shadow: boolean };
type DayState = {
  date: string;
  quote_revision: number | null;
  decision_version: number | null;
  state: string;
  rate?: string;
  blocker?: string;
};

const SYNTHETIC_REFERENCE = 'ISSUE-677-SYNTHETIC-2026-12-05';

/** Manual, append-only daily quote issuance from an inclusive same-month range request. */
@Injectable()
export class FlockArManualFxService {
  constructor(
    @InjectDataSource() private readonly ds: DataSource,
    private readonly cls: ClsService,
    private readonly policies: FlockArCurrencyPoliciesService,
  ) {}

  async list(dto: ReadFlockArManualFxRequestsDto) {
    this.assertCanRead();
    await this.policies.assertCompanyScope(dto.companyCode);
    const actor = this.actor();
    const [rows, permissions] = await Promise.all([
      this.ds.query(`SELECT s.id::text AS id,s.request_kind AS kind,s.valid_from::text,
          (s.valid_through_exclusive - 1)::text AS valid_through,s.rate::text,s.source_reference,
          s.actor AS submitted_by,s.created_at::text AS submitted_at,
          d.event_type AS decision,d.actor AS decided_by,d.created_at::text AS decided_at,
          d.source_reference AS decision_reference,
          CASE WHEN d.event_type='APPROVED' THEN 'APPROVED' WHEN d.event_type='REJECTED' THEN 'REJECTED'
            ELSE 'PENDING_APPROVAL' END AS status
        FROM fin_flock_ar_fx_range_events s
        LEFT JOIN LATERAL (SELECT e.event_type,e.actor,e.created_at,e.source_reference
          FROM fin_flock_ar_fx_range_events e WHERE e.company_code=s.company_code
            AND e.target_request_id=s.id AND e.event_type IN ('APPROVED','REJECTED')
          ORDER BY e.id DESC LIMIT 1) d ON true
        WHERE s.company_code=$1 AND s.event_type='SUBMITTED'
        ORDER BY s.created_at DESC,s.id DESC`, [dto.companyCode]),
      Promise.resolve(this.permissionState(actor.permissions, actor.shadow)),
    ]);
    const [company] = await this.ds.query(`SELECT org_code FROM sys_organizations
      WHERE org_code=$1 AND org_type='COMPANY' AND status='ACTIVE'`, [dto.companyCode]);
    return {
      items: rows.map((row: Record<string, unknown>) => ({
        ...row,
        can_decide: permissions.canDecide && row.submitted_by !== actor.userId && row.status === 'PENDING_APPROVAL',
      })),
      finance_date: flockFxToday(),
      can_submit: Boolean(company) && permissions.canSubmit,
    };
  }

  async preview(dto: PreviewFlockArManualFxRangeDto) {
    const range = this.validateRange(dto.validFrom, dto.validThrough);
    this.assertCanRead();
    await this.policies.assertCompanyScope(dto.companyCode);
    const rows = await this.ds.query(`WITH days AS (
        SELECT ($2::date + dates.day)::date AS rate_date
        FROM generate_series(0,$3::date - $2::date - 1) AS dates(day)
      )
      SELECT d.rate_date::text AS date,q.revision AS quote_revision,decision.version AS decision_version,
        decision.action,q.rate::text AS rate,
        active.company_active AND active.lak_active AND active.cny_active AS currencies_active,
        period.state='OPEN' AS period_open,
        (SELECT count(*)=1 FROM fin_flock_ar_currency_policy_events s
          JOIN fin_flock_ar_currency_policy_events a ON a.company_code=s.company_code
            AND a.currency_code=s.currency_code AND a.target_version=s.event_version AND a.event_type='APPROVED'
          JOIN sys_dict currency ON currency.dict_type='SYS_CURRENCY'
            AND currency.dict_code='LAK' AND currency.status='ACTIVE'
          WHERE s.company_code=$1 AND s.currency_code='LAK' AND s.event_type='SUBMITTED'
            AND s.valid_from<=d.rate_date AND d.rate_date<s.valid_through_exclusive
            AND NOT EXISTS(SELECT 1 FROM fin_flock_ar_currency_policy_events stop
              WHERE stop.company_code=s.company_code AND stop.currency_code='LAK'
                AND stop.event_type='SUSPENDED' AND stop.target_version=s.event_version
                AND stop.effective_date<=d.rate_date)) AS policy_active
      FROM days d
      CROSS JOIN LATERAL (SELECT
        EXISTS(SELECT 1 FROM sys_organizations WHERE org_code=$1 AND org_type='COMPANY' AND status='ACTIVE') AS company_active,
        EXISTS(SELECT 1 FROM sys_dict WHERE dict_type='SYS_CURRENCY' AND dict_code='LAK' AND status='ACTIVE') AS lak_active,
        EXISTS(SELECT 1 FROM sys_dict WHERE dict_type='SYS_CURRENCY' AND dict_code='CNY' AND status='ACTIVE') AS cny_active) active
      LEFT JOIN LATERAL (SELECT p.state FROM fin_flock_ar_fx_periods p
        WHERE p.company_code=$1 AND p.period_month=date_trunc('month',d.rate_date)::date
          AND COALESCE(to_jsonb(p)->>'control_purpose','LEGACY_UNVERIFIED')='PRODUCTION'
        ORDER BY p.version DESC LIMIT 1) period ON true
      LEFT JOIN LATERAL (SELECT q.revision,q.rate FROM fin_flock_ar_fx_production_daily_quotes q
        WHERE q.company_code=$1 AND q.rate_date=d.rate_date LIMIT 1) q ON true
      LEFT JOIN LATERAL (SELECT x.version,x.action FROM fin_flock_ar_fx_day_decisions x
        WHERE x.company_code=$1 AND x.rate_date=d.rate_date ORDER BY x.version DESC LIMIT 1) decision ON true
      ORDER BY d.rate_date`, [dto.companyCode, range.validFrom, range.throughExclusive]) as
      Array<{ date: string; quote_revision: number | null; decision_version: number | null;
        action?: 'APPLY' | 'STOP'; rate?: string; currencies_active: boolean; period_open: boolean;
        policy_active: boolean }>;
    const days: DayState[] = rows.map(row => {
      let blocker: string | undefined;
      if (!row.currencies_active) blocker = 'COMPANY_OR_CURRENCY_INACTIVE';
      else if (!row.period_open) blocker = 'PERIOD_NOT_OPEN';
      else if (!row.policy_active) blocker = 'POLICY_MISSING';
      return {
        date: String(row.date).slice(0, 10),
        quote_revision: row.quote_revision ?? null,
        decision_version: row.decision_version ?? null,
        state: row.quote_revision !== null ? 'QUOTE_EXISTS' : row.action === 'STOP' ? 'STOPPED' : 'AVAILABLE',
        ...(row.rate != null ? { rate: row.rate } : {}),
        ...(blocker ? { blocker } : {}),
      };
    });
    return { finance_date: flockFxToday(), days };
  }

  async submit(dto: SubmitFlockArManualFxRangeDto) {
    const range = this.validateRequest(dto);
    const actor = this.actor();
    this.assertCanSubmit(actor);
    await this.policies.assertCompanyScope(dto.companyCode);
    const source = this.requireReference(dto.sourceReference, '请填写汇率依据或停止依据');
    const requestKey = dto.requestKey.trim();
    const rate = dto.kind === 'STOP' ? null : this.normalizeRate(dto.rate);
    const expected = this.normalizeExpectedDays(dto.expectedDays, range.dates);

    return this.ds.transaction(async manager => {
      await this.lockRange(manager, dto.companyCode, range.month, range.dates);
      await this.assertCompanyAndCurrencyActive(manager, dto.companyCode);
      const prior = await this.findByKey(manager, dto.companyCode, requestKey);
      if (prior) {
        if (this.sameSubmission(prior, dto, source, rate, expected, actor.userId, range)) {
          const decision = await this.findDecision(manager, String(prior.id));
          return this.mapRequest(prior, decision);
        }
        throw new ConflictException('请求编号已用于其他人工汇率申请');
      }
      await this.validateExpectedSnapshot(manager, dto.companyCode, dto.kind, range, expected);
      await this.assertSourceNotLegacy(manager, dto.companyCode, source);
      const [row] = await manager.query(`INSERT INTO fin_flock_ar_fx_range_events
        (company_code,event_type,request_kind,valid_from,valid_through_exclusive,rate,
         source_reference,actor,request_key,target_request_id,expected_days)
        VALUES($1,'SUBMITTED',$2,$3::date,$4::date,$5::numeric,$6,$7,$8,NULL,$9::jsonb)
        RETURNING id::text,request_kind,valid_from::text,valid_through_exclusive::text,
          rate::text,source_reference,actor,created_at::text`,
      [dto.companyCode, dto.kind, range.validFrom, range.throughExclusive, rate, source, actor.userId,
        requestKey, JSON.stringify(expected)]) as Record<string, unknown>[];
      return this.mapRequest(row);
    });
  }

  async decide(idInput: string, dto: DecideFlockArManualFxRangeDto) {
    const id = this.parseId(idInput);
    const actor = this.actor();
    this.assertCanDecide(actor);
    await this.policies.assertCompanyScope(dto.companyCode);
    const source = this.requireReference(dto.sourceReference, dto.decision === 'REJECTED'
      ? '拒绝申请须填写原因或凭据' : '批准申请须填写审批凭据');
    if (this.isSyntheticReference(source)) throw new BadRequestException('禁止将已知合成测试凭据作为生产审批依据');
    const key = dto.requestKey.trim();

    return this.ds.transaction(async manager => {
      const [request] = await manager.query(`SELECT id::text,company_code,event_type,request_kind,valid_from::text,
          valid_through_exclusive::text,rate::text,source_reference,actor,request_key,expected_days::text
        FROM fin_flock_ar_fx_range_events WHERE id=$1`, [id]) as Record<string, unknown>[];
      if (!request || request.company_code !== dto.companyCode || request.event_type !== 'SUBMITTED') {
        throw new ConflictException('找不到该公司下待处理的汇率申请');
      }
      if (request.actor === actor.userId) throw new ForbiddenException('汇率申请人与审批人必须为不同用户');
      const kind = String(request.request_kind) as RequestKind;
      const dates = this.validateRange(String(request.valid_from).slice(0, 10),
        this.inclusiveThrough(String(request.valid_through_exclusive).slice(0, 10)));
      const expected = this.readStoredExpectedDays(request.expected_days);
      await this.lockRange(manager, dto.companyCode, dates.month, dates.dates);
      const concurrentRetry = await this.findByKey(manager, dto.companyCode, key);
      if (concurrentRetry) {
        if (concurrentRetry.event_type === dto.decision && String(concurrentRetry.target_request_id) === id
          && concurrentRetry.actor === actor.userId && concurrentRetry.source_reference === source) {
          return this.mapDecision(concurrentRetry, id);
        }
        throw new ConflictException('请求编号已用于其他审批动作');
      }
      if (await this.findDecision(manager, id)) throw new ConflictException('该汇率申请已处理');
      if (dto.decision === 'APPROVED') {
        await this.assertCompanyAndCurrencyActive(manager, dto.companyCode);
        await this.assertSourceNotLegacy(manager, dto.companyCode, String(request.source_reference));
        await this.validateExpectedSnapshot(manager, dto.companyCode, kind, dates, expected);
      }

      const [event] = await manager.query(`INSERT INTO fin_flock_ar_fx_range_events
        (company_code,event_type,source_reference,actor,request_key,target_request_id)
        VALUES($1,$2,$3,$4,$5,$6)
        RETURNING id::text,event_type,source_reference,actor,created_at::text`,
      [dto.companyCode, dto.decision, source, actor.userId, key, id]) as Record<string, unknown>[];

      if (dto.decision === 'APPROVED') {
        await this.applyApprovedRange(manager, dto.companyCode, kind, dates, String(request.source_reference),
          String(request.rate), String(event.id), actor.userId);
      }
      return this.mapDecision(event, id);
    });
  }

  private async applyApprovedRange(manager: EntityManager, company: string, kind: RequestKind, range: ManualRange, sourceReference: string, rawRate: string, eventId: string, actor: string) {
    for (let i = 0; i < range.dates.length; i++) {
      const date = range.dates[i];
      const decision = await this.latestDayDecision(manager, company, date);
      const nextDecision = Number(decision?.version ?? 0) + 1;
      let quoteId: string | null = null;
      let action: 'APPLY' | 'STOP' = 'STOP';
      if (kind !== 'STOP') {
        const [latest] = await manager.query(`SELECT COALESCE(MAX(revision),0)::int AS revision
          FROM fin_flock_ar_fx_quotes WHERE company_code=$1 AND rate_date=$2::date`, [company, date]);
        const requestSuffix = `${eventId}:${date}`;
        const [quote] = await manager.query(`INSERT INTO fin_flock_ar_fx_quotes
          (company_code,rate_date,rate,revision,source_reference,approved_by,control_purpose,request_key)
          VALUES($1,$2::date,$3::numeric,$4,$5,$6,'PRODUCTION',$7)
          RETURNING id::text,revision,rate::text`,
        [company, date, this.normalizeRate(rawRate), Number(latest.revision) + 1, sourceReference,
          actor, `MANUAL-RANGE-${requestSuffix}`]) as Array<{ id: string }>;
        quoteId = quote.id;
        action = 'APPLY';
      }
      await manager.query(`INSERT INTO fin_flock_ar_fx_day_decisions
        (company_code,rate_date,version,approval_event_id,decision_event_type,action,quote_id)
        VALUES($1,$2::date,$3,$4,'APPROVED',$5,$6)`, [company, date, nextDecision, eventId, action, quoteId]);
    }
  }

  private async validateExpectedSnapshot(manager: EntityManager, company: string, kind: RequestKind,
    range: ManualRange, expected: ExpectedDay[]) {
    await this.assertCompanyAndCurrencyActive(manager, company);
    if (kind !== 'STOP' && !(await this.readProductionPeriod(manager, company, range.validFrom))) {
      throw new ConflictException('该范围没有已开放的生产记账期间');
    }
    for (let index = 0; index < range.dates.length; index++) {
      const date = range.dates[index];
      const [quote, decision] = await Promise.all([
        this.currentQuote(manager, company, date), this.latestDayDecision(manager, company, date),
      ]);
      if (expected[index].quoteRevision !== (quote?.revision ?? null)
        || expected[index].decisionVersion !== (decision?.version ?? null)) {
        throw new ConflictException(`日期 ${date} 的报价或审批版本已变化，请重新预览`);
      }
      if (kind === 'PUBLISH' && quote) throw new ConflictException(`日期 ${date} 已有生效报价，须选择更正`);
      if ((kind === 'REPLACE' || kind === 'STOP') && !quote) {
        throw new ConflictException(`日期 ${date} 没有正在使用的生产报价，不能${kind === 'STOP' ? '暂停' : '更正'}`);
      }
      if (kind !== 'STOP' && !(await this.hasApprovedCurrencyPolicy(manager, company, date))) {
        throw new ConflictException(`日期 ${date} 没有有效的 LAK 公司币种资格`);
      }
    }
  }

  private async lockRange(manager: EntityManager, company: string, month: string, dates: string[]) {
    await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`flock-ar-currency-policy:${company}:LAK`]);
    await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`flock-ar-fx-period:${company}:${month}`]);
    for (const date of dates) {
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`flock-ar-fx:${company}:${date}`]);
    }
  }

  private async currentQuote(manager: EntityManager, company: string, date: string): Promise<Quote | undefined> {
    const [row] = await manager.query(`SELECT id::text,rate::text,revision,source_reference
      FROM fin_flock_ar_fx_production_daily_quotes WHERE company_code=$1 AND rate_date=$2::date`, [company, date]) as Quote[];
    return row;
  }

  private async latestDayDecision(manager: EntityManager, company: string, date: string) {
    const [row] = await manager.query(`SELECT version,action,quote_id::text FROM fin_flock_ar_fx_day_decisions
      WHERE company_code=$1 AND rate_date=$2::date ORDER BY version DESC LIMIT 1`, [company, date]) as
      Array<{ version: number; action: 'APPLY' | 'STOP'; quote_id: string | null }>;
    return row;
  }

  private async readProductionPeriod(manager: EntityManager, company: string, date: string) {
    const month = date.slice(0, 7) + '-01';
    const [row] = await manager.query(`SELECT p.state FROM fin_flock_ar_fx_periods p
      WHERE p.company_code=$1 AND p.period_month=$2::date
        AND COALESCE(to_jsonb(p)->>'control_purpose','LEGACY_UNVERIFIED')='PRODUCTION'
      ORDER BY p.version DESC LIMIT 1`, [company, month]) as Array<{ state: string }>;
    return row?.state === 'OPEN';
  }

  private async hasApprovedCurrencyPolicy(manager: EntityManager, company: string, date: string) {
    const rows = await manager.query(`SELECT s.event_version
      FROM fin_flock_ar_currency_policy_events s
      JOIN fin_flock_ar_currency_policy_events a ON a.company_code=s.company_code
        AND a.currency_code=s.currency_code AND a.target_version=s.event_version AND a.event_type='APPROVED'
      JOIN sys_dict currency ON currency.dict_type='SYS_CURRENCY' AND currency.dict_code='LAK' AND currency.status='ACTIVE'
      WHERE s.company_code=$1 AND s.currency_code='LAK' AND s.event_type='SUBMITTED'
        AND s.valid_from<=$2::date AND $2::date<s.valid_through_exclusive
        AND NOT EXISTS(SELECT 1 FROM fin_flock_ar_currency_policy_events stop
          WHERE stop.company_code=s.company_code AND stop.currency_code='LAK' AND stop.event_type='SUSPENDED'
            AND stop.target_version=s.event_version AND stop.effective_date<=$2::date) LIMIT 2`, [company, date]);
    return rows.length === 1;
  }

  private async assertCompanyAndCurrencyActive(manager: EntityManager, company: string) {
    const [row] = await manager.query(`SELECT
      EXISTS(SELECT 1 FROM sys_organizations WHERE org_code=$1 AND org_type='COMPANY' AND status='ACTIVE') AS company_active,
      EXISTS(SELECT 1 FROM sys_dict WHERE dict_type='SYS_CURRENCY' AND dict_code='LAK' AND status='ACTIVE') AS lak_active,
      EXISTS(SELECT 1 FROM sys_dict WHERE dict_type='SYS_CURRENCY' AND dict_code='CNY' AND status='ACTIVE') AS cny_active`, [company]);
    if (!row?.company_active || !row?.lak_active || !row?.cny_active) throw new ConflictException('公司或 CNY/LAK 币种未启用');
    return true;
  }

  private async findByKey(manager: EntityManager, company: string, key: string) {
    const [row] = await manager.query(`SELECT id::text,event_type,request_kind,valid_from::text,
        valid_through_exclusive::text,rate::text,source_reference,actor,created_at::text,target_request_id::text,expected_days
      FROM fin_flock_ar_fx_range_events
      WHERE company_code=$1 AND request_key=$2 LIMIT 1`, [company, key]);
    return row as Record<string, unknown> | undefined;
  }

  private async findDecision(manager: EntityManager, targetId: string) {
    const [row] = await manager.query(`SELECT * FROM fin_flock_ar_fx_range_events
      WHERE target_request_id=$1 AND event_type IN ('APPROVED','REJECTED') ORDER BY id DESC LIMIT 1`, [targetId]);
    return row as Record<string, unknown> | undefined;
  }

  private async assertSourceNotLegacy(manager: EntityManager, company: string, source: string) {
    if (this.isSyntheticReference(source)) throw new BadRequestException('禁止将已知合成测试凭据作为生产汇率依据');
    const [row] = await manager.query(`SELECT EXISTS(SELECT 1 FROM fin_flock_ar_fx_quotes
      WHERE company_code=$1 AND COALESCE(to_jsonb(fin_flock_ar_fx_quotes)->>'control_purpose','LEGACY_UNVERIFIED')='LEGACY_UNVERIFIED'
        AND upper(btrim(source_reference))=upper(btrim($2))) AS reused`, [company, source]);
    if (row?.reused) throw new ConflictException('该来源凭据已用于历史未核验报价，不能重复作为生产依据');
  }

  private validateRequest(dto: SubmitFlockArManualFxRangeDto) {
    if (dto.kind === 'STOP' && dto.rate !== undefined) throw new BadRequestException('暂停申请不接受汇率值');
    if (dto.kind !== 'STOP' && dto.rate === undefined) throw new BadRequestException('发布或更正申请须填写汇率');
    const source = this.requireReference(dto.sourceReference, '请填写汇率依据或停止依据');
    if (this.isSyntheticReference(source)) throw new BadRequestException('禁止将已知合成测试凭据作为生产汇率依据');
    return this.validateRange(dto.validFrom, dto.validThrough);
  }

  private validateRange(validFrom: string, validThrough: string): ManualRange {
    this.requireDate(validFrom);
    this.requireDate(validThrough);
    if (validThrough < validFrom) throw new BadRequestException('有效期结束日不能早于生效日');
    if (validFrom.slice(0, 7) !== validThrough.slice(0, 7)) throw new BadRequestException('人工汇率范围必须在同一个公司本地自然月内');
    if (validFrom.startsWith('0000') || validThrough === '9999-12-31') {
      throw new BadRequestException('有效期须使用四位数公历年，且结束日次日仍在该日期格式内');
    }
    const throughExclusive = this.addDays(validThrough, 1);
    const dates: string[] = [];
    for (let day = validFrom; day < throughExclusive; day = this.addDays(day, 1)) dates.push(day);
    if (dates.length > 31) throw new BadRequestException('汇率范围最多 31 天');
    return { validFrom, validThrough, throughExclusive, month: validFrom.slice(0, 7) + '-01', dates };
  }

  private normalizeExpectedDays(input: SubmitFlockArManualFxRangeDto['expectedDays'], dates: string[]): ExpectedDay[] {
    if (!Array.isArray(input) || input.length !== dates.length) throw new BadRequestException('逐日报价预览版本不完整，请刷新后重试');
    return input.map((item, index) => {
      if (item.date !== dates[index]) throw new BadRequestException('逐日报价版本须按有效期日期升序完整提供');
      const quoteRevision = item.quoteRevision ?? null;
      const decisionVersion = item.decisionVersion ?? null;
      if (quoteRevision !== null && (!Number.isSafeInteger(quoteRevision) || quoteRevision < 1)) throw new BadRequestException('报价版本无效');
      if (decisionVersion !== null && (!Number.isSafeInteger(decisionVersion) || decisionVersion < 1)) throw new BadRequestException('日决策版本无效');
      return { date: item.date, quoteRevision, decisionVersion };
    });
  }

  private readStoredExpectedDays(input: unknown): ExpectedDay[] {
    let value = input;
    if (typeof value === 'string') value = JSON.parse(value);
    if (!Array.isArray(value)) throw new ConflictException('申请的报价版本快照损坏');
    return value as ExpectedDay[];
  }

  private mapRequest(row: Record<string, unknown>, decision?: Record<string, unknown>) {
    const exclusive = String(row.valid_through_exclusive).slice(0, 10);
    return {
      id: String(row.id), kind: row.request_kind,
      valid_from: String(row.valid_from).slice(0, 10), valid_through: this.inclusiveThrough(exclusive),
      rate: row.rate == null ? null : String(row.rate), source_reference: row.source_reference,
      submitted_by: row.actor, submitted_at: row.created_at,
      status: decision?.event_type ?? 'PENDING_APPROVAL',
      ...(decision ? { decided_by: decision.actor, decided_at: decision.created_at,
        decision_reference: decision.source_reference } : {}),
      can_decide: false,
    };
  }

  private mapDecision(row: Record<string, unknown>, id: string) {
    return { id, decision_id: String(row.id), status: row.event_type, decided_by: row.actor,
      decided_at: row.created_at, decision_reference: row.source_reference, can_decide: false };
  }

  private sameSubmission(row: Record<string, unknown>, dto: SubmitFlockArManualFxRangeDto, source: string,
    rate: string | null, expected: ExpectedDay[], actor: string,
    range: ManualRange) {
    if (row.event_type !== 'SUBMITTED') return false;
    const stored = this.readStoredExpectedDays(row.expected_days);
    return row.actor === actor && row.request_kind === dto.kind
      && String(row.valid_from).slice(0, 10) === range.validFrom
      && String(row.valid_through_exclusive).slice(0, 10) === range.throughExclusive
      && (row.rate == null ? null : String(row.rate)) === rate && row.source_reference === source
      && stored.length === expected.length && stored.every((day, index) => day.date === expected[index].date
        && (day.quoteRevision ?? null) === expected[index].quoteRevision
        && (day.decisionVersion ?? null) === expected[index].decisionVersion);
  }

  private actor(): ManualActor {
    const user = this.cls.get<Record<string, unknown> | undefined>('user');
    return {
      userId: String(user?.userId ?? user?.id ?? ''),
      permissions: Array.isArray(user?.permissions) ? user.permissions.filter((value): value is string => typeof value === 'string') : [],
      shadow: Boolean(user?.impersonatedBy),
    };
  }

  private permissionState(permissions: string[], shadow: boolean) {
    return {
      canSubmit: !shadow && hasPerm(permissions, 'MENU_FIN2_AR', 'E') && hasPerm(permissions, 'MENU_FIN2_AR_LEDGER', 'E'),
      canDecide: !shadow && hasPerm(permissions, 'MENU_FIN2_AR', 'A') && hasPerm(permissions, 'MENU_FIN2_AR_LEDGER', 'E'),
    };
  }

  private assertCanRead() {
    const actor = this.actor();
    if (!hasPerm(actor.permissions, 'MENU_FIN2_AR', 'V')
      || !hasPerm(actor.permissions, 'MENU_FIN2_AR_LEDGER', 'V')) {
      throw new ForbiddenException('查看人工汇率须有应收与应收总账查看权限');
    }
  }

  private assertCanSubmit(actor: ManualActor) {
    if (!actor.userId || !this.permissionState(actor.permissions, actor.shadow).canSubmit) {
      throw new ForbiddenException('提交人工汇率须由有应收及应收总账编辑权限的财务本人办理');
    }
  }

  private assertCanDecide(actor: ManualActor) {
    if (!actor.userId || !this.permissionState(actor.permissions, actor.shadow).canDecide) {
      throw new ForbiddenException('审批人工汇率须由有应收审批及应收总账编辑权限的财务本人办理');
    }
  }

  private normalizeRate(input?: string) {
    if (!input || !/^\d{1,10}(?:\.\d{1,8})?$/.test(input) || !/[1-9]/.test(input)) {
      throw new BadRequestException('汇率须为正数，最多八位小数');
    }
    const [whole, fraction = ''] = input.split('.');
    return `${whole.replace(/^0+(?=\d)/, '')}.${fraction.padEnd(8, '0')}`;
  }

  private requireReference(input: string, message: string) {
    const source = String(input ?? '').trim();
    if (!source || source.length > 250) throw new BadRequestException(message);
    return source;
  }

  private isSyntheticReference(input: string) {
    return input.replace(/\s+/g, '').toUpperCase() === SYNTHETIC_REFERENCE;
  }

  private requireDate(value: string) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(`${value}T00:00:00Z`))
      || new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value) {
      throw new BadRequestException('日期须为有效的 YYYY-MM-DD');
    }
  }

  private addDays(date: string, amount: number) {
    const value = new Date(`${date}T00:00:00Z`);
    value.setUTCDate(value.getUTCDate() + amount);
    return value.toISOString().slice(0, 10);
  }

  private inclusiveThrough(exclusive: string) {
    return this.addDays(exclusive, -1);
  }

  private parseId(value: string) {
    if (!/^\d{1,19}$/.test(value) || BigInt(value) < 1n || BigInt(value) > 9223372036854775807n) {
      throw new BadRequestException('汇率申请编号无效');
    }
    return value;
  }
}
