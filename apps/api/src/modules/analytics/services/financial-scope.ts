import { ForbiddenException } from '@nestjs/common';
import type { DataScopeContext } from '../../org/services/data-scope.service';

/** Both dashboards expose company financials. A site projection alone cannot grant them. */
export function financialCompanies(scope: DataScopeContext, requested?: string): string[] | null {
  if (scope.isGlobal) return requested ? [requested] : null;
  const allowed = (scope.allowedFinancialCompanyCodes ?? []).filter(code => scope.allowedCompanyCodes.includes(code));
  if (!['COMPANY', 'REGION'].includes(scope.scopeLevel) || !allowed.length || (requested && !allowed.includes(requested))) {
    throw new ForbiddenException('公司超出财务权限');
  }
  return requested ? [requested] : [...new Set(allowed)];
}
