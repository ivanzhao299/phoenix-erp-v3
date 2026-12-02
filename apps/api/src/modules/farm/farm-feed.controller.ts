import { Controller, Get, Post, Body, Query, UseGuards, Req, ForbiddenException, Optional, BadRequestException, GoneException } from '@nestjs/common';
import { FarmFeedService } from './farm-feed.service';
import { MenuGuard, RequireMenu } from '../../common/guards/menu.guard';
import { DataScopeGuard } from '../org/guards/data-scope.guard';
import { hasPerm } from '../../auth/permissions.util';
import { DataScopeService } from '../org/services/data-scope.service';
import { deriveOrgScope } from './farm.service';
import { feedBusinessDate, legacyFeedWritable } from './feed-cutover';

function actor(req: any): string {
  const id = req.user?.userId ?? req.user?.id ?? req.user?.sub;
  return id == null || req.user?.impersonatedBy ? '' : String(id);
}

function namedAccess(req: any, key: string): boolean {
  const id = actor(req);
  return Boolean(id && req.dataScope?.isGlobal &&
    process.env[key]?.split(',').map(value => value.trim()).includes(id));
}

function legacyAccess(req: any, action: 'V' | 'E'): boolean {
  return hasPerm(req.user?.permissions, 'MENU_FARM_FEED', action) &&
    namedAccess(req, action === 'V' ? 'FARM_FEED_HISTORY_READERS' : 'FARM_FEED_HISTORY_WRITERS');
}

// [Fix Pack 1 — HIGH-2] 替换 AuthGuard → MenuGuard，添加 RequireMenu
// [Phase R1 — HIGH-3] 添加 DataScopeGuard
@Controller('api/farm/feed')
@UseGuards(MenuGuard, DataScopeGuard)
@RequireMenu('MENU_BREEDING', 'V')
export class FarmFeedController {
  constructor(private readonly feedService: FarmFeedService, @Optional() private readonly dataScopes?: DataScopeService) {}

  private warehouseScope(req: any) {
    const user = req.user;
    const viewMenu = ['MENU_WMS_ISSUE', 'MENU_WMS_INOUT', 'MENU_WMS_VIEW'].find(menu => hasPerm(user?.permissions,menu,'V'));
    if (!this.dataScopes || !user || !viewMenu) return { isGlobal: false, allowedWarehouseCodes: [] };
    const userId = String(user.userId ?? user.id ?? user.sub ?? '');
    if (!userId) return { isGlobal: false, allowedWarehouseCodes: [] };
    return this.dataScopes.resolve(userId, user.roles ?? (user.role ? [user.role] : []), viewMenu, user.perms_version);
  }

  @Get('scoped/rollout')
  async scopedRollout(@Req() req: any) {
    const control = await this.feedService.getControl();
    return { code: 200, data: {
      phase: control?.state === 'OPEN' ? 'ACTIVE' : 'LEGACY',
      canReadLegacy: !control?.legacy_retired && legacyAccess(req, 'V'),
      canWriteLegacy: legacyAccess(req, 'V') && legacyAccess(req, 'E') && legacyFeedWritable(control),
    } };
  }

  @Get('scoped/farms')
  async scopedFarms(@Req() req: any) {
    const [control, farms] = await Promise.all([this.feedService.getControl(), this.feedService.scopedFarms(req.dataScope)]);
    return { code: 200, data: farms.map(farm => ({
      ...farm, canWrite: !!actor(req) && farm.status === 'ACTIVE' && control?.state === 'OPEN' &&
        hasPerm(req.user?.permissions, 'MENU_BREEDING', 'E') &&
        control.farms.some(key => key.companyCode === farm.company_code && key.farmCode === farm.farm_code),
    })) };
  }

  @Get('scoped/day')
  async scopedDay(@Query() query: Record<string, unknown>, @Req() req: any) {
    const editable = !!actor(req) && hasPerm(req.user?.permissions, 'MENU_BREEDING', 'E');
    return { code: 200, data: await this.feedService.scopedDay(req.dataScope, query, await this.warehouseScope(req), editable) };
  }

  @Post('scoped/day')
  @RequireMenu('MENU_BREEDING','E')
  async saveScopedDay(@Body() body: Record<string, unknown>, @Req() req: any) {
    const operator = actor(req);
    if (!operator) throw new ForbiddenException('缺少有效的会话经办人');
    return { code: 200, data: await this.feedService.saveScopedDay(req.dataScope, body ?? {}, operator, await this.warehouseScope(req)) };
  }

  @Get('cutover')
  @RequireMenu('MENU_BREEDING', 'E')
  async getCutover(@Req() req: any) {
    if (!namedAccess(req, 'FARM_FEED_CUTOVER_OPERATORS')) throw new ForbiddenException('需要饲料账切换经办资格');
    return { code: 200, data: await this.feedService.getControl() };
  }

  @Post('cutover')
  @RequireMenu('MENU_BREEDING','E')
  async changeCutover(@Body() body: Record<string, unknown>, @Req() req: any) {
    if (!namedAccess(req, 'FARM_FEED_CUTOVER_OPERATORS')) throw new ForbiddenException('需要饲料账切换经办资格');
    return { code: 200, data: await this.feedService.changeControl(body ?? {}, actor(req)) };
  }

  @Get('ledger')
  async getLedger(@Query('date') date: string, @Req() req: any) {
    if (!legacyAccess(req, 'V')) throw new ForbiddenException('旧饲料账仅向获权历史经办人开放');
    const control = await this.feedService.getControl();
    if (control?.legacy_retired) throw new GoneException('旧版试验饲料账已退役，请打开新版按场台账');
    const day = feedBusinessDate(date || control?.today ||
      new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Singapore' }).format(new Date()));
    return this.feedService.getLedger(day, legacyAccess(req, 'E') && legacyFeedWritable(control) && day <= control!.today);
  }

  @Post('ledger')
  @RequireMenu('MENU_BREEDING', 'E')
  async saveLedger(@Body() body: Record<string, unknown>, @Req() req: any) {
    if (!legacyAccess(req, 'E')) throw new ForbiddenException('需要旧饲料账登记经办资格');
    const items = Array.isArray(body?.items) ? body.items : body?.rows;
    const date = feedBusinessDate(body?.date);
    if (!Array.isArray(items) || !items.length) throw new BadRequestException('缺少旧账保存明细');
    return this.feedService.saveLedger(date, items, actor(req));
  }

  @Get('ledger-range')
  async getLedgerRange(@Query('start') start: string, @Query('end') end: string, @Req() req: any) {
    if (!legacyAccess(req, 'V')) throw new ForbiddenException('旧饲料账仅向获权历史经办人开放');
    if ((await this.feedService.getControl())?.legacy_retired) {
      throw new GoneException('旧版试验饲料账已退役，请打开新版按场台账');
    }
    const first = feedBusinessDate(start);
    const last = feedBusinessDate(end);
    if (last < first) throw new BadRequestException('截止日期不能早于起始日期');
    return this.feedService.getLedgerRange(first, last);
  }

  /** GET /api/farm/feed/houses — 返回当前用户所属农场/场区的栋舍列表
   *   G16-2：storeCode 可能是 LPH_*（farm）或 SITE-*（site），过去一律
   *           当 farm_code 比较 → SITE 用户拿不到任何鸡舍，fallback 写错。
   */
  @Get('houses')
  async getHouses(@Req() req: any) {
    const scope = deriveOrgScope(req);
    if (scope.isGlobal) return this.feedService.getHouses();
    const farmCodes = scope.farmCodes ?? [];
    const siteCodes = scope.siteCodes ?? [];
    const companyCodes = scope.companyCodes ?? [];
    if (farmCodes.length === 0 && siteCodes.length === 0 && companyCodes.length === 0) {
      return { code: 200, data: [] };
    }
    return this.feedService.getHouses(farmCodes, siteCodes, companyCodes);
  }

  /**
   * POST /api/farm/feed/houses — G109 场长新建本场鸡舍
   *   farm/site/company 由场长 scope 自动派生（不可指定农场）。
   *   新建动作使用 C；优先使用养殖主档权限，兼容已有的养殖数据创建权限。
   */
  @Post('houses')
  @RequireMenu('MENU_FARM_MASTER', 'C', ['MENU_FARM_DATA'])
  async createHouse(@Body() body: any, @Req() req: any) {
    try {
      return await this.feedService.createHouse(body, deriveOrgScope(req), {
        userId: req.user?.userId ?? req.user?.id ?? req.user?.sub,
        roles: Array.isArray(req.user?.roles) ? req.user.roles : [],
      });
    } catch (e: any) {
      return { code: 400, msg: e?.message || '建鸡舍失败' };
    }
  }
}
