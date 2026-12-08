import { BadRequestException, ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import { ClsService } from 'nestjs-cls';
import { hasPerm } from '../../../auth/permissions.util';
import { readFlockArCompanyEligibility, resolveFlockArCompanyEligibility, flockArCompanyPolicies } from './flock-ar-company-policy';
import { usesFlockRuntimeControls } from './flock-ar-fx';
import type { DataScopeContext } from '../../org/services/data-scope.service';
import { DataScopeService } from '../../org/services/data-scope.service';
import type {
  ApproveFlockArCurrencyPolicyDto,
  FlockArCurrency,
  RejectFlockArCurrencyPolicyDto,
  SubmitFlockArCurrencyPolicyDto,
  SuspendFlockArCurrencyPolicyDto,
} from '../dto/flock-ar-currency-policy.dto';

type PolicyEvent = {
  company_code: string;
  currency_code: FlockArCurrency;
  event_version: number;
  event_type: 'SUBMITTED' | 'APPROVED' | 'REJECTED' | 'SUSPENDED';
  valid_from: string | null;
  valid_through_exclusive: string | null;
  approval_reference: string;
  request_key: string;
  target_version: number | null;
  effective_date: string | null;
  submitted_by: string;
  actor: string;
  decision_reference: string;
  created_at: string;
};

const functionalCurrency = 'CNY';
const financeTimeZone = 'Asia/Vientiane';

@Injectable()
export class FlockArCurrencyPoliciesService {
  constructor(
    @InjectDataSource() private readonly ds: DataSource,
    private readonly cls: ClsService,
    private readonly dataScopeService: DataScopeService,
  ) {}

  async list(companyCode?: string, currencyCode?: FlockArCurrency) {
    this.validateCurrency(currencyCode);
    const companies = await this.visibleCompanies(companyCode);
    if (!companies.length) return { items: [], functional_currency: functionalCurrency, finance_time_zone: financeTimeZone };
    const rows = await this.ds.query(`
      SELECT s.company_code, s.currency_code, s.functional_currency,
        s.event_version AS request_version, s.valid_from::text, s.valid_through_exclusive::text,
        s.approval_reference, s.request_key, s.submitted_by,
        decision.event_type AS decision, decision.actor AS decided_by,
        decision.decision_reference, decision.event_version AS decision_version,
        suspension.event_version AS suspension_version, suspension.effective_date::text AS suspended_effective_date,
        suspension.decision_reference AS suspension_reference,
        (now() AT TIME ZONE 'Asia/Vientiane')::date::text AS finance_business_date,
        approval.event_version AS approval_version,
        s.created_at::text AS submitted_at,
        CASE WHEN suspension.event_version IS NOT NULL
              AND suspension.effective_date <= (now() AT TIME ZONE 'Asia/Vientiane')::date THEN 'SUSPENDED'
          WHEN suspension.event_version IS NOT NULL THEN 'SUSPENSION_SCHEDULED'
          WHEN decision.event_type='APPROVED' THEN 'APPROVED'
          WHEN decision.event_type='REJECTED' THEN 'REJECTED'
          ELSE 'PENDING_APPROVAL' END AS status
      FROM fin_flock_ar_currency_policy_events s
      LEFT JOIN LATERAL (
        SELECT e.event_type, e.actor, e.decision_reference, e.event_version
        FROM fin_flock_ar_currency_policy_events e
        WHERE e.company_code=s.company_code AND e.currency_code=s.currency_code
          AND e.target_version=s.event_version AND e.event_type IN ('APPROVED','REJECTED')
        ORDER BY e.event_version DESC LIMIT 1
      ) decision ON true
      LEFT JOIN LATERAL (
        SELECT e.event_version, e.effective_date, e.decision_reference
        FROM fin_flock_ar_currency_policy_events e
        WHERE e.company_code=s.company_code AND e.currency_code=s.currency_code
          AND e.target_version=s.event_version AND e.event_type='SUSPENDED'
        ORDER BY e.event_version DESC LIMIT 1
      ) suspension ON true
      LEFT JOIN LATERAL (
        SELECT e.event_version FROM fin_flock_ar_currency_policy_events e
        WHERE e.company_code=s.company_code AND e.currency_code=s.currency_code
          AND e.target_version=s.event_version AND e.event_type='APPROVED'
        ORDER BY e.event_version DESC LIMIT 1
      ) approval ON true
      WHERE s.event_type='SUBMITTED' AND s.company_code=ANY($1::text[])
        AND ($2::text IS NULL OR s.currency_code=$2)
      ORDER BY s.company_code,s.currency_code,s.event_version DESC`, [companies, currencyCode ?? null]);
    const actor = this.actor();
    const canSubmit = this.hasLedgerPermission('E') && hasPerm(actor.permissions, 'MENU_FIN2_AR', 'E') && !actor.shadow;
    const canDecide = this.hasLedgerPermission('E') && hasPerm(actor.permissions, 'MENU_FIN2_AR', 'A') && !actor.shadow;
    const selectedCompany = companyCode ?? (companies.length === 1 ? companies[0] : undefined);
    const currentVersion = selectedCompany && currencyCode
      ? await this.currentVersion(this.ds.manager, selectedCompany, currencyCode) : null;
    const canManageSelected = Boolean(selectedCompany && companies.includes(selectedCompany));
    return {
      items: rows.map((row: Record<string, unknown>) => ({
        ...row,
        can_submit: canSubmit,
        can_decide: canDecide && row.submitted_by !== actor.userId && row.status === 'PENDING_APPROVAL',
        can_suspend: canDecide && row.status === 'APPROVED',
      })),
      functional_currency: functionalCurrency,
      finance_time_zone: financeTimeZone,
      current_version: currentVersion,
      can_submit: canManageSelected && canSubmit,
      can_decide: canManageSelected && canDecide,
    };
  }

  async submit(dto: SubmitFlockArCurrencyPolicyDto) {
    this.validateCurrency(dto.currencyCode);
    this.requireDate(dto.validFrom);
    this.requireDate(dto.validThroughExclusive);
    if (dto.validFrom >= dto.validThroughExclusive) {
      throw new BadRequestException('有效期结束日为不含日期，须晚于生效日');
    }
    const reference = dto.approvalReference.trim();
    const requestKey = dto.requestKey.trim();
    if (!reference || !requestKey) throw new BadRequestException('请填写审批依据和请求编号');
    const actor = this.actor();
    if (!this.hasLedgerPermission('E') || !hasPerm(actor.permissions, 'MENU_FIN2_AR', 'E') || actor.shadow) {
      throw new ForbiddenException('提交公司币种资格须由公司范围财务本人办理');
    }
    await this.assertCompanyScope(dto.companyCode);
    return this.ds.transaction(async manager => {
      await this.lockCurrency(manager, dto.companyCode, dto.currencyCode);
      await this.assertCompanyAndCurrencyActive(manager, dto.companyCode, dto.currencyCode);
      const [existing] = await manager.query(`SELECT *,valid_from::text,valid_through_exclusive::text,effective_date::text,created_at::text FROM fin_flock_ar_currency_policy_events
        WHERE company_code=$1 AND currency_code=$2 AND request_key=$3`,
      [dto.companyCode, dto.currencyCode, requestKey]) as PolicyEvent[];
      if (existing) {
        if (existing.event_type === 'SUBMITTED' && String(existing.valid_from).slice(0, 10) === dto.validFrom
          && String(existing.valid_through_exclusive).slice(0, 10) === dto.validThroughExclusive
          && existing.approval_reference === reference && existing.submitted_by === actor.userId) return existing;
        throw new ConflictException('请求编号已用于其他资格申请');
      }
      await this.assertExpectedVersion(manager, dto.companyCode, dto.currencyCode, dto.expectedVersion);
      const version = dto.expectedVersion + 1;
      const [row] = await manager.query(`INSERT INTO fin_flock_ar_currency_policy_events
        (company_code,currency_code,functional_currency,event_version,event_type,valid_from,
         valid_through_exclusive,approval_reference,request_key,submitted_by,actor)
        VALUES($1,$2,$3,$4,'SUBMITTED',$5,$6,$7,$8,$9,$9)
        RETURNING *,valid_from::text,valid_through_exclusive::text,created_at::text`,
      [dto.companyCode, dto.currencyCode, functionalCurrency, version, dto.validFrom, dto.validThroughExclusive,
        reference, requestKey, actor.userId]) as PolicyEvent[];
      return row;
    });
  }

  async approve(requestVersion: number, dto: ApproveFlockArCurrencyPolicyDto) {
    this.validateDecisionInput(requestVersion, dto);
    const actor = this.actor();
    this.assertCanDecide(actor.permissions, actor.shadow);
    await this.assertCompanyScope(dto.companyCode);
    return this.ds.transaction(async manager => {
      await this.lockCurrency(manager, dto.companyCode, dto.currencyCode);
      return this.decide(manager, 'APPROVED', requestVersion, dto, actor.userId);
    });
  }

  async reject(requestVersion: number, dto: RejectFlockArCurrencyPolicyDto) {
    this.validateDecisionInput(requestVersion, dto);
    const reference = dto.decisionReference.trim();
    if (!reference) throw new BadRequestException('拒绝申请须填写原因或审批凭据');
    const actor = this.actor();
    this.assertCanDecide(actor.permissions, actor.shadow);
    await this.assertCompanyScope(dto.companyCode);
    return this.ds.transaction(async manager => {
      await this.lockCurrency(manager, dto.companyCode, dto.currencyCode);
      return this.decide(manager, 'REJECTED', requestVersion, dto, actor.userId, reference);
    });
  }

  async suspend(approvalVersion: number, dto: SuspendFlockArCurrencyPolicyDto) {
    this.validateDecisionInput(approvalVersion, dto);
    this.requireDate(dto.effectiveDate);
    const reference = dto.decisionReference.trim();
    if (!reference) throw new BadRequestException('暂停资格须填写依据');
    const actor = this.actor();
    this.assertCanDecide(actor.permissions, actor.shadow);
    await this.assertCompanyScope(dto.companyCode);
    return this.ds.transaction(async manager => {
      await this.lockCurrency(manager, dto.companyCode, dto.currencyCode);
      const latestVersion = await this.currentVersion(manager, dto.companyCode, dto.currencyCode);
      const [targetApproval] = await manager.query(`SELECT target_version FROM fin_flock_ar_currency_policy_events
        WHERE company_code=$1 AND currency_code=$2 AND event_version=$3 AND event_type='APPROVED'`,
      [dto.companyCode, dto.currencyCode, approvalVersion]);
      if (!targetApproval) throw new ConflictException('找不到可暂停的批准版本');
      const requestVersion = Number(targetApproval.target_version);
      const [approvalRange] = await manager.query(`SELECT s.valid_from::text,s.valid_through_exclusive::text
        FROM fin_flock_ar_currency_policy_events s
        WHERE s.company_code=$1 AND s.currency_code=$2 AND s.event_version=$3 AND s.event_type='SUBMITTED'`,
      [dto.companyCode, dto.currencyCode, requestVersion]);
      if (!approvalRange || dto.effectiveDate < approvalRange.valid_from
        || dto.effectiveDate >= approvalRange.valid_through_exclusive) {
        throw new BadRequestException('暂停生效日须落在批准有效期内');
      }
      const [existing] = await manager.query(`SELECT *,valid_from::text,valid_through_exclusive::text,effective_date::text,created_at::text FROM fin_flock_ar_currency_policy_events
        WHERE company_code=$1 AND currency_code=$2 AND target_version=$3 AND event_type='SUSPENDED'
        ORDER BY event_version DESC LIMIT 1`, [dto.companyCode, dto.currencyCode, requestVersion]) as PolicyEvent[];
      if (existing) {
        if (existing.actor === actor.userId && String(existing.effective_date).slice(0, 10) === dto.effectiveDate
          && existing.decision_reference === reference) return existing;
        throw new ConflictException('该批准版本已暂停');
      }
      if (latestVersion !== dto.expectedVersion) throw new ConflictException('资格版本已变化，请刷新后重试');
      const [approval] = await manager.query(`SELECT s.submitted_by,s.valid_from::text,s.valid_through_exclusive::text
        FROM fin_flock_ar_currency_policy_events s
        JOIN fin_flock_ar_currency_policy_events a ON a.company_code=s.company_code
          AND a.currency_code=s.currency_code AND a.target_version=s.event_version AND a.event_type='APPROVED'
        WHERE s.company_code=$1 AND s.currency_code=$2 AND s.event_version=$3 AND s.event_type='SUBMITTED'
        LIMIT 1`, [dto.companyCode, dto.currencyCode, requestVersion]);
      if (!approval) throw new ConflictException('找不到可暂停的已批准资格');
      const [row] = await manager.query(`INSERT INTO fin_flock_ar_currency_policy_events
        (company_code,currency_code,functional_currency,event_version,event_type,target_version,
         effective_date,submitted_by,actor,decision_reference)
        VALUES($1,$2,$3,$4,'SUSPENDED',$5,$6,$7,$8,$9)
        RETURNING *,effective_date::text,created_at::text`,
      [dto.companyCode, dto.currencyCode, functionalCurrency, latestVersion + 1, requestVersion,
        dto.effectiveDate, approval.submitted_by, actor.userId, reference]) as PolicyEvent[];
      return row;
    });
  }

  async preview(companyCode: string, currencyCode: FlockArCurrency, businessDate: string) {
    if (currencyCode !== 'CNY' && currencyCode !== 'LAK') {
      throw new BadRequestException('请选择 CNY 或 LAK 原币');
    }
    this.requireDate(businessDate);
    await this.assertCompanyScope(companyCode);
    const [approved] = await this.ds.query(`SELECT s.event_version AS request_version,
        s.valid_from::text,s.valid_through_exclusive::text,s.approval_reference,
        a.event_version AS approval_version,a.actor AS approved_by,a.created_at::text AS approved_at
      FROM fin_flock_ar_currency_policy_events s
      JOIN fin_flock_ar_currency_policy_events a ON a.company_code=s.company_code
        AND a.currency_code=s.currency_code AND a.target_version=s.event_version AND a.event_type='APPROVED'
      WHERE s.company_code=$1 AND s.currency_code=$2 AND s.event_type='SUBMITTED'
        AND s.valid_from <= $3::date AND $3::date < s.valid_through_exclusive
        AND NOT EXISTS (SELECT 1 FROM fin_flock_ar_currency_policy_events stop
          WHERE stop.company_code=s.company_code AND stop.currency_code=s.currency_code
            AND stop.event_type='SUSPENDED' AND stop.target_version=s.event_version
            AND stop.effective_date <= $3::date)
      ORDER BY a.event_version DESC LIMIT 1`, [companyCode, currencyCode, businessDate]);
    const [pending] = approved ? [] : await this.ds.query(`SELECT s.event_version AS request_version,
        s.valid_from::text,s.valid_through_exclusive::text,s.approval_reference,s.submitted_by
      FROM fin_flock_ar_currency_policy_events s
      WHERE s.company_code=$1 AND s.currency_code=$2 AND s.event_type='SUBMITTED'
        AND s.valid_from <= $3::date AND $3::date < s.valid_through_exclusive
        AND NOT EXISTS (SELECT 1 FROM fin_flock_ar_currency_policy_events decision
          WHERE decision.company_code=s.company_code AND decision.currency_code=s.currency_code
            AND decision.target_version=s.event_version AND decision.event_type IN ('APPROVED','REJECTED'))
      ORDER BY s.event_version DESC LIMIT 1`, [companyCode, currencyCode, businessDate]);
    const legacy = await readFlockArCompanyEligibility(this.ds.manager, flockArCompanyPolicies,
      companyCode, businessDate, currencyCode, 'finance');
    const legacyAllowed = legacy.reason === null;
    const approvedAllowed = Boolean(approved);
    const managed = await usesFlockRuntimeControls(this.ds.manager, companyCode, currencyCode);
    const runtimeDecision = managed
      ? await resolveFlockArCompanyEligibility(this.ds.manager, flockArCompanyPolicies, companyCode, businessDate, currencyCode, 'finance')
      : legacy;
    return {
      company_code: companyCode,
      currency_code: currencyCode,
      functional_currency: functionalCurrency,
      finance_time_zone: financeTimeZone,
      business_date: businessDate,
      status: approvedAllowed ? 'APPROVED' : pending ? 'PENDING_APPROVAL' : 'NOT_ENABLED',
      policy: approved ?? pending ?? null,
      current_version: await this.currentVersion(this.ds.manager, companyCode, currencyCode),
      legacy: { allowed: legacyAllowed, reason: legacy.reason ?? null },
      comparison: approvedAllowed === legacyAllowed ? 'MATCH' : 'DIFFERENT',
      runtime: managed ? 'CONFIGURED' : 'LEGACY',
      runtime_eligibility: { allowed: runtimeDecision.reason === null, reason: runtimeDecision.reason },
    };
  }

  private async decide(manager: EntityManager, decision: 'APPROVED' | 'REJECTED', requestVersion: number,
    dto: ApproveFlockArCurrencyPolicyDto, actorId: string, decisionReference = '') {
    const [prior] = await manager.query(`SELECT * FROM fin_flock_ar_currency_policy_events
      WHERE company_code=$1 AND currency_code=$2 AND target_version=$3 AND event_type IN ('APPROVED','REJECTED')
      ORDER BY event_version DESC LIMIT 1`, [dto.companyCode, dto.currencyCode, requestVersion]) as PolicyEvent[];
    if (prior) {
      if (prior.event_type === decision && prior.actor === actorId
        && (decision !== 'REJECTED' || prior.decision_reference === decisionReference)) return prior;
      throw new ConflictException('申请已经由其他操作处理');
    }
    const latestVersion = await this.currentVersion(manager, dto.companyCode, dto.currencyCode);
    if (latestVersion !== dto.expectedVersion) throw new ConflictException('资格版本已变化，请刷新后重试');
    const [submission] = await manager.query(`SELECT s.* FROM fin_flock_ar_currency_policy_events s
      WHERE s.company_code=$1 AND s.currency_code=$2 AND s.event_version=$3 AND s.event_type='SUBMITTED'`,
    [dto.companyCode, dto.currencyCode, requestVersion]) as PolicyEvent[];
    if (!submission) throw new ConflictException('找不到待审批的公司币种申请');
    if (submission.submitted_by === actorId) throw new ForbiddenException('资格申请须由不同的公司范围财务人员审批');
    if (decision === 'APPROVED') {
      await this.assertCompanyAndCurrencyActive(manager, dto.companyCode, dto.currencyCode);
      const [overlap] = await manager.query(`SELECT s.event_version
        FROM fin_flock_ar_currency_policy_events s
        JOIN fin_flock_ar_currency_policy_events a ON a.company_code=s.company_code
          AND a.currency_code=s.currency_code AND a.target_version=s.event_version AND a.event_type='APPROVED'
        LEFT JOIN LATERAL (
          SELECT MIN(stop.effective_date) AS effective_through
          FROM fin_flock_ar_currency_policy_events stop
          WHERE stop.company_code=s.company_code AND stop.currency_code=s.currency_code
            AND stop.event_type='SUSPENDED' AND stop.target_version=s.event_version
        ) suspension ON true
        WHERE s.company_code=$1 AND s.currency_code=$2 AND s.event_type='SUBMITTED'
          AND s.valid_from < $4::date
          AND $3::date < COALESCE(LEAST(s.valid_through_exclusive,suspension.effective_through),s.valid_through_exclusive)
        LIMIT 1`, [dto.companyCode, dto.currencyCode, submission.valid_from, submission.valid_through_exclusive]);
      if (overlap) throw new ConflictException('该公司币种的批准有效期与现有资格重叠');
    }
    const [row] = await manager.query(`INSERT INTO fin_flock_ar_currency_policy_events
      (company_code,currency_code,functional_currency,event_version,event_type,target_version,
       submitted_by,actor,decision_reference)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *,created_at::text`,
    [dto.companyCode, dto.currencyCode, functionalCurrency, latestVersion + 1,
      decision, requestVersion, submission.submitted_by, actorId, decisionReference]) as PolicyEvent[];
    return row;
  }

  private async lockCurrency(manager: EntityManager, companyCode: string, currencyCode: FlockArCurrency) {
    await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`flock-ar-currency-policy:${companyCode}:${currencyCode}`]);
  }

  private async assertExpectedVersion(manager: EntityManager, companyCode: string, currencyCode: FlockArCurrency,
    expectedVersion: number) {
    const current = await this.currentVersion(manager, companyCode, currencyCode);
    if (current !== expectedVersion) throw new ConflictException('资格版本已变化，请刷新后重试');
  }

  private async currentVersion(manager: EntityManager, companyCode: string, currencyCode: FlockArCurrency) {
    const [row] = await manager.query(`SELECT COALESCE(MAX(event_version),0)::int AS version
      FROM fin_flock_ar_currency_policy_events WHERE company_code=$1 AND currency_code=$2`,
    [companyCode, currencyCode]);
    return Number(row?.version ?? 0);
  }

  private async assertCompanyAndCurrencyActive(manager: EntityManager, companyCode: string, currencyCode: FlockArCurrency) {
    const [row] = await manager.query(`SELECT EXISTS(SELECT 1 FROM sys_organizations
        WHERE org_code=$1 AND org_type='COMPANY' AND status='ACTIVE') AS company_active,
      EXISTS(SELECT 1 FROM sys_dict WHERE dict_type='SYS_CURRENCY' AND dict_code=$2 AND status='ACTIVE') AS currency_active`,
    [companyCode, currencyCode]);
    if (!row?.company_active) throw new ConflictException('公司不存在或未启用');
    if (!row?.currency_active) throw new ConflictException('币种字典未启用');
  }

  private validateDecisionInput(requestVersion: number, dto: ApproveFlockArCurrencyPolicyDto) {
    this.validateCurrency(dto.currencyCode);
    if (!Number.isSafeInteger(requestVersion) || requestVersion < 1) throw new BadRequestException('申请版本无效');
    if (!Number.isSafeInteger(dto.expectedVersion) || dto.expectedVersion < 0) throw new BadRequestException('当前版本无效');
    if (!dto.companyCode.trim()) throw new BadRequestException('公司编码不能为空');
  }

  private validateCurrency(currencyCode?: string): asserts currencyCode is FlockArCurrency | undefined {
    if (currencyCode !== undefined && currencyCode !== 'CNY' && currencyCode !== 'LAK') {
      throw new BadRequestException('鸡群应收试运行仅支持 CNY、LAK');
    }
  }

  private requireDate(value: string) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(new Date(value).valueOf())
      || new Date(value).toISOString().slice(0, 10) !== value) {
      throw new BadRequestException('日期须为有效的 YYYY-MM-DD');
    }
  }

  private async visibleCompanies(companyCode?: string) {
    if (companyCode) {
      await this.assertCompanyScope(companyCode);
      return [companyCode];
    }
    return this.permittedCompanyCodes();
  }

  async assertCompanyScope(companyCode: string) {
    if (typeof companyCode !== 'string' || !companyCode.trim()) throw new BadRequestException('缺少公司编码');
    const companies = await this.permittedCompanyCodes();
    if (!companies.includes(companyCode)) throw new ForbiddenException('无权办理该公司的币种资格');
  }

  private async permittedCompanyCodes(): Promise<string[]> {
    const actor = this.actor();
    if (!actor.userId || !actor.roles.length) throw new ForbiddenException('公司范围财务身份未配置');
    const ledgerScope = this.scope();
    const arScope = await this.dataScopeService.resolve(actor.userId, actor.roles, 'MENU_FIN2_AR', actor.permsVersion);
    if (ledgerScope.isGlobal && arScope.isGlobal) return this.activeCompanyCodes();
    if (ledgerScope.isGlobal) return this.companyCodesForScope(arScope);
    if (arScope.isGlobal) return this.companyCodesForScope(ledgerScope);
    const allowedAr = new Set(this.companyCodesForScope(arScope));
    return this.companyCodesForScope(ledgerScope).filter(code => allowedAr.has(code));
  }

  private companyCodesForScope(scope: DataScopeContext): string[] {
    if (!['COMPANY', 'REGION', 'GROUP'].includes(scope.scopeLevel)) return [];
    const grants = scope.scopeLevel === 'COMPANY'
      ? scope.allowedExplicitBreedingCompanyCodes ?? []
      : scope.allowedBreedingCompanyCodes ?? [];
    const allowed = new Set(scope.allowedCompanyCodes);
    return grants.filter(code => allowed.has(code));
  }

  private async activeCompanyCodes(): Promise<string[]> {
    const rows = await this.ds.query(`SELECT org_code FROM sys_organizations
      WHERE org_type='COMPANY' AND status='ACTIVE' ORDER BY org_code`);
    return rows.map((row: { org_code: string }) => row.org_code);
  }

  private scope() {
    const scope = this.cls.get<DataScopeContext | undefined>('dataScope');
    if (!scope) throw new ForbiddenException('公司数据范围未配置');
    return scope;
  }

  private actor(): { userId: string; permissions: string[]; shadow: boolean; roles: string[]; permsVersion?: number } {
    const user = this.cls.get<Record<string, unknown> | undefined>('user');
    return {
      userId: String(user?.userId ?? user?.id ?? ''),
      permissions: Array.isArray(user?.permissions) ? user.permissions.filter((item): item is string => typeof item === 'string') : [],
      shadow: Boolean(user?.impersonatedBy),
      roles: Array.isArray(user?.roles) ? user.roles.filter((item): item is string => typeof item === 'string')
        : typeof user?.role === 'string' ? [user.role] : [],
      permsVersion: Number.isFinite(Number(user?.perms_version)) ? Number(user?.perms_version) : undefined,
    };
  }

  private hasLedgerPermission(action: 'E' | 'A') {
    return hasPerm(this.actor().permissions, 'MENU_FIN2_AR_LEDGER', action);
  }

  private assertCanDecide(permissions: readonly string[], shadow: boolean) {
    if (!hasPerm(permissions, 'MENU_FIN2_AR', 'A') || !hasPerm(permissions, 'MENU_FIN2_AR_LEDGER', 'E') || shadow) {
      throw new ForbiddenException('批准或暂停资格须由公司范围财务本人办理');
    }
  }
}
