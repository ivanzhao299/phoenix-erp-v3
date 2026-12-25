import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { hasPerm } from '../../auth/permissions.util';
import { MenuRequirement, REQUIRE_MENU_KEY } from '../../common/guards/menu.guard';
import { isMenuRegistered } from '../../common/guards/menu-registry.service';
import { ClsService } from 'nestjs-cls';
import { EntityManager } from 'typeorm';
import { loadPermissionSources } from '../../auth/permission-sources';
import { parseCodes } from '../../auth/permissions-resolver';
import { DataScopeContext, DataScopeService } from '../org/services/data-scope.service';

// Operational duties do not independently authorize consolidated financial statements.
// A separate effective grant can still support a legitimate dual assignment.
const operationalRoles = new Set([
  'ROLE_FARM_CASHIER', 'ROLE_WMS_OP', 'ROLE_WAREHOUSE_MASTER_MGR', 'ROLE_FARM_QC_INSPECTOR',
]);

// These keys describe financial fields, not additional ways to enter the route.
const dashboardFields = [
  'MENU_FIN2_AP', 'MENU_FIN2_CASH_VIEW', 'MENU_FIN2_CASH_TXN', 'MENU_FIN2_CASH_TRANSFER',
  'MENU_FIN2_SHAREHOLDER', 'MENU_FIN2_EXPENSE', 'MENU_FIN2_REIMBURSE',
] as const;
export type DashboardField = typeof dashboardFields[number];
export type DashboardScopes = Partial<Record<DashboardField, DataScopeContext>>;

type Session = { userId?: string | number; roles?: string[]; role?: string; permissions?: string[] };

@Injectable()
export class FinancialReportGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly manager: EntityManager,
    private readonly scopes: DataScopeService,
    private readonly cls: ClsService,
  ) {}

  async canActivate(context: ExecutionContext) {
    const user = this.cls.get<Session>('user');
    const id = String(user?.userId ?? '');
    if (!/^[1-9][0-9]*$/.test(id) || !Number.isSafeInteger(Number(id))) {
      throw new ForbiddenException('财务报表需要有效账号');
    }
    const claimed = new Set(user?.roles ?? (user?.role ? [user.role] : []));
    const requirement = this.reflector.get<MenuRequirement>(REQUIRE_MENU_KEY, context.getHandler());
    if (!requirement || requirement.perm !== 'V') throw new ForbiddenException('财务报表授权配置无效');
    const candidates = [requirement.menu, ...(requirement.altMenus ?? [])].filter(code =>
      isMenuRegistered(code) && hasPerm(user?.permissions, code, 'V'));
    const prior = this.cls.get<DataScopeContext | undefined>('dataScope');
    // Recheck account, permission provenance and active organization tree in one snapshot.
    // A stale session must never retain a revoked company, role, or permission set.
    const decision = await this.manager.transaction('REPEATABLE READ', async manager => {
      const rows: Array<{ role_code: string | null }> = await manager.query(`
        SELECT r.role_code FROM sys_user u
        LEFT JOIN sys_user_role ur ON ur.user_id=u.user_id AND ur.is_visible IS NOT FALSE
        LEFT JOIN sys_role r ON r.role_id=ur.role_id AND r.status='ACTIVE'
        WHERE u.user_id=$1 AND u.status=1`, [id]);
      if (!rows.length) throw new ForbiddenException('账号已停用');
      const roles = rows.flatMap(({ role_code: role }) =>
        role && claimed.has(role) && !operationalRoles.has(role) ? [role] : []);
      const resolver = this.scopes.withManager(manager);
      const fields: DashboardScopes = {};
      const dashboard = requirement.menu === 'MENU_FIN2_DASHBOARD';
      if (roles.includes('ROLE_ADMIN')) {
        const scope = await resolver.resolve(id, roles, requirement.menu);
        if (dashboard) for (const field of dashboardFields) fields[field] = scope;
        return { scope, fields };
      }
      const sources = await loadPermissionSources(manager, id, { activeRolesOnly: true });
      const denied = (menu: string) => sources.some(row =>
        row.menu_code === menu && parseCodes(row.deny_codes).has('V'));
      if (denied(requirement.menu)) throw new ForbiddenException('财务报表查看权限已撤销');
      const authorized = async (menu: string): Promise<DataScopeContext | undefined> => {
        if (denied(menu) || !isMenuRegistered(menu) || !hasPerm(user?.permissions, menu, 'V')) return;
        const granted = sources.some(row => row.menu_code === menu && parseCodes(row.perm_codes).has('V')
          && !row.scope_type && !row.scope_value
          && (row.source === 'user_set' || (row.role_code && roles.includes(row.role_code))));
        if (!granted) return;
        const current = await resolver.resolve(id, roles, menu);
        if (current.isGlobal) return !prior || prior.isGlobal ? current : undefined;
        const companies = (current.reportCompanyCodes ?? []).filter(code =>
          current.allowedCompanyCodes.includes(code) && current.allowedFinancialCompanyCodes?.includes(code)
          && (!prior || prior.isGlobal || prior.allowedCompanyCodes.includes(code)));
        if (companies.length) return { ...current, allowedCompanyCodes: companies };
      };

      for (const menu of candidates) {
        const scope = await authorized(menu);
        if (!scope) continue;
        if (dashboard) {
          // Both the main menu and its alternatives only open the route. Never reuse one module's company list for another.
          for (const field of dashboardFields) {
            if (denied(field)) continue;
            const own = field === menu ? scope : await authorized(field);
            if (!own) continue;
            if (scope.isGlobal) fields[field] = own;
            else if (own.isGlobal) fields[field] = scope;
            else {
              const common = own.allowedCompanyCodes.filter(c => scope.allowedCompanyCodes.includes(c));
              if (common.length) fields[field] = { ...own, allowedCompanyCodes: common };
            }
          }
        }
        return { scope, fields };
      }
      throw new ForbiddenException('缺少独立财务报表查看授权或公司范围');
    });
    const { scope, fields } = decision;
    this.cls.set('financeDashboardScopes', fields);
    this.cls.set('dataScope', scope);
    context.switchToHttp().getRequest().dataScope = scope;
    return true;
  }
}
