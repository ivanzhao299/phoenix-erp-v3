import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { PATH_METADATA } from '@nestjs/common/constants';
import { firstSiteHouse, requireFirstSiteHouse } from './first-site-policy';

export const ADMISSIONS = 'api/v2/inventory/production-admissions';

/** Only install the pilot setting on the dedicated entry point. Use Nest's
 * matched route metadata so spelling, query strings and aliases cannot reopen a writer. */
@Injectable()
export class FirstSiteGuard implements CanActivate {
  canActivate(ctx: ExecutionContext) {
    const controller = Reflect.getMetadata(PATH_METADATA, ctx.getClass());
    const path = Reflect.getMetadata(PATH_METADATA, ctx.getHandler());
    const house = firstSiteHouse();
    if (!house) return controller !== ADMISSIONS;
    const req = ctx.switchToHttp().getRequest();
    if (controller === 'api/v2/inventory/production-cutovers' ||
        controller === 'api/product-master/egg-sources' && /^(?:history|retirement-verification)(?:\/|$)/.test(path)) {
      throw new ForbiddenException('FIRST_SITE_LEGACY_CLOSED');
    }
    if (['GET','HEAD','OPTIONS'].includes(req.method)) return true;
    if (controller === 'api/v3/farm' && path === 'daily-logs' && req.method === 'POST') {
      requireFirstSiteHouse(req.body?.house_code);
      return true;
    }
    if (controller === 'api/v2/inventory/production-inbound-documents') {
      if (path === 'posting-period') throw new ForbiddenException('FIRST_SITE_PERIOD_READ_ONLY');
      if (req.body?.rawCollectionSourceId) throw new ForbiddenException('FIRST_SITE_TEMP_ONLY');
      if (req.body?.houseCode !== undefined) requireFirstSiteHouse(req.body.houseCode);
      return true;
    }
    if (controller === ADMISSIONS ||
        controller === 'api/auth' && ['login','logout','refresh'].includes(path) ||
        controller === 'api/upload' && path === 'contract' ||
        controller === 'api/product-master/egg-sources') return true;
    throw new ForbiddenException('FIRST_SITE_WRITER_CLOSED');
  }
}
