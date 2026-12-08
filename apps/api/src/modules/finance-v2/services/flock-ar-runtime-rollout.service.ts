import { BadRequestException, ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { ClsService } from 'nestjs-cls';
import { DataSource, EntityManager } from 'typeorm';
import { hasPerm } from '../../../auth/permissions.util';
import type { ActOnFlockArRuntimeRolloutDto, ReadFlockArRuntimeRolloutDto } from '../dto/flock-ar-runtime-rollout.dto';
import { FlockArCurrencyPoliciesService } from './flock-ar-currency-policies.service';
import { findFlockFxQuote, flockFxToday, lockFlockFxQuote, readFlockFxPeriod } from './flock-ar-fx';

type RuntimeEvent = {
  event_version: number;
  action: 'ACTIVATED' | 'HOLD';
  effective_from: string;
  policy_approval_version: number | null;
  source_reference: string;
  actor: string;
};

@Injectable()
export class FlockArRuntimeRolloutService {
  constructor(
    @InjectDataSource() private readonly ds: DataSource,
    private readonly cls: ClsService,
    private readonly policies: FlockArCurrencyPoliciesService,
  ) {}

  async read(dto: ReadFlockArRuntimeRolloutDto) {
    await this.policies.assertCompanyScope(dto.companyCode);
    const day = flockFxToday();
    const key = [dto.companyCode, dto.currencyCode];
    const latest = await this.latest(this.ds.manager, key);
    const prerequisites = await this.prerequisites(this.ds.manager, dto, day);
    return {
      company_code: dto.companyCode,
      currency_code: dto.currencyCode,
      finance_date: day,
      current_version: latest?.event_version ?? 0,
      event: latest ?? null,
      can_manage: !!this.actor(),
      ...prerequisites,
    };
  }

  async act(dto: ActOnFlockArRuntimeRolloutDto) {
    const userId = this.actor();
    if (!userId) throw new ForbiddenException('切换须由有对应公司权限的财务本人办理');
    await this.policies.assertCompanyScope(dto.companyCode);
    const reference = dto.sourceReference.trim();
    if (!reference) throw new BadRequestException('请填写上线或暂停依据');
    const key = [dto.companyCode, dto.currencyCode];
    return this.ds.transaction(async manager => {
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))',
        [`flock-ar-currency-policy:${dto.companyCode}:${dto.currencyCode}`]);
      const day = flockFxToday();
      if (dto.expectedFinanceDate !== day) throw new ConflictException('老挝业务日期已变化，请重新核对');
      const latest = await this.latest(manager, key);
      const version = latest?.event_version ?? 0;
      if (latest?.action === dto.action && latest.effective_from === day
        && latest.actor === userId && latest.source_reference === reference
        && [version, version - 1].includes(dto.expectedVersion)) return latest;
      if (dto.expectedVersion !== version) throw new ConflictException('切换版本已变化，请刷新后重试');
      if (latest?.action === dto.action || (!latest && dto.action === 'HOLD')) {
        throw new ConflictException('当前切换状态不允许本次操作');
      }
      let approvedVersion: number | null = null;
      if (dto.action === 'ACTIVATED') {
        const status = await this.prerequisites(manager, dto, day, true);
        if (!status.ready) {
          throw new ConflictException({ message: '尚有公司币种启用条件未满足', blockers: status.blockers });
        }
        approvedVersion = status.policy_approval_version;
      }
      const [record] = await manager.query(`
        INSERT INTO fin_flock_ar_currency_runtime_events
          (company_code,currency_code,event_version,action,effective_from,policy_approval_version,source_reference,actor)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
        RETURNING event_version,action,effective_from::text,policy_approval_version,source_reference,actor
      `, [...key, version + 1, dto.action, day, approvedVersion, reference, userId]) as RuntimeEvent[];
      return record;
    });
  }

  private async prerequisites(manager: EntityManager, dto: ReadFlockArRuntimeRolloutDto, day: string, writing = false) {
    const [facts] = await manager.query(`SELECT
      EXISTS(SELECT 1 FROM sys_organizations WHERE org_code=$1 AND org_type='COMPANY' AND status='ACTIVE') AS company_active,
      EXISTS(SELECT 1 FROM sys_dict WHERE dict_type='SYS_CURRENCY' AND dict_code=$2 AND status='ACTIVE') AS currency_active,
      EXISTS(SELECT 1 FROM fin_cash_accounts WHERE company_code=$1 AND currency_code=$2 AND status='ACTIVE') AS account_active,
      (SELECT approval.event_version FROM fin_flock_ar_currency_policy_events approval
        JOIN fin_flock_ar_currency_policy_events submission ON submission.company_code=approval.company_code
          AND submission.currency_code=approval.currency_code AND submission.event_version=approval.target_version
          AND submission.event_type='SUBMITTED'
        WHERE approval.company_code=$1 AND approval.currency_code=$2 AND approval.event_type='APPROVED'
          AND submission.valid_from<=$3::date AND $3::date<submission.valid_through_exclusive
          AND NOT EXISTS (SELECT 1 FROM fin_flock_ar_currency_policy_events suspension
            WHERE suspension.company_code=approval.company_code AND suspension.currency_code=approval.currency_code
              AND suspension.event_type='SUSPENDED' AND suspension.target_version=submission.event_version
              AND suspension.effective_date<=$3::date)
        ORDER BY approval.event_version DESC LIMIT 1) AS policy_approval_version`, [dto.companyCode, dto.currencyCode, day]);
    const periodOpen = (await readFlockFxPeriod(manager, dto.companyCode, day, writing, true))?.state === 'OPEN';
    let quoteReady = true;
    if (dto.currencyCode === 'LAK') {
      if (writing && periodOpen) await lockFlockFxQuote(manager, dto.companyCode, day);
      quoteReady = periodOpen && !!await findFlockFxQuote(manager, dto.companyCode, day, true);
    }
    const blockers = [
      !facts.company_active && 'ROLLOUT_COMPANY_UNAVAILABLE',
      !facts.currency_active && 'CURRENCY_INACTIVE',
      !facts.policy_approval_version && 'POLICY_MISSING',
      !facts.account_active && 'ROLLOUT_ACCOUNT_UNAVAILABLE',
      !periodOpen && 'ROLLOUT_PERIOD_NOT_OPEN',
      !quoteReady && 'FX_QUOTE_MISSING',
    ].filter(Boolean);
    return { ready: blockers.length === 0, blockers, policy_approval_version: facts.policy_approval_version };
  }

  private async latest(manager: EntityManager, key: string[]) {
    const [latest] = await manager.query(`SELECT event_version,action,effective_from::text,
        policy_approval_version,source_reference,actor
      FROM fin_flock_ar_currency_runtime_events WHERE company_code=$1 AND currency_code=$2
      ORDER BY event_version DESC LIMIT 1`, key) as RuntimeEvent[];
    return latest;
  }

  private actor() {
    const actor = this.cls.get<{ userId?: string; id?: string; permissions?: string[]; impersonatedBy?: unknown }>('user');
    if (!actor || actor.impersonatedBy
      || !hasPerm(actor.permissions, 'MENU_FIN2_AR_LEDGER', 'E') || !hasPerm(actor.permissions, 'MENU_FIN2_AR', 'A')) return null;
    return String(actor.userId ?? actor.id ?? '').trim() || null;
  }
}
