import { deriveOrgScope } from '../farm/farm.service';
import { DataScopeGuard } from '../org/guards/data-scope.guard';
import { Req, Controller, Get, Query, UseGuards, ForbiddenException } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { MenuGuard, RequireMenu } from '../../common/guards/menu.guard';
import { GroupAnalyticsService } from './services/group-analytics.service';
import { FinanceAnalyticsService } from './services/finance-analytics.service';
import { SalesAnalyticsAggregatorService } from './services/sales-analytics-aggregator.service';
import { InventoryAnalyticsService } from './services/inventory-analytics.service';
import { ProductionAnalyticsService } from './services/production-analytics.service';
import { ShareholderAnalyticsService } from './services/shareholder-analytics.service';
import { ExceptionAnalyticsService } from './services/exception-analytics.service';
import { ForecastAnalyticsService } from './services/forecast-analytics.service';

/**
 * G6 经营分析中心 — 统一对外入口
 *
 * 所有端点支持可选过滤：
 *   ?companyCode=...     单公司过滤
 *   ?projectCode=...     项目过滤
 *   ?dateFrom=YYYY-MM-DD ?dateTo=YYYY-MM-DD
 */
@Controller('api/v2/analytics')
@UseGuards(AuthGuard('jwt'), MenuGuard)
@RequireMenu('MENU_DASHBOARD', 'V', ['MENU_ANALYTICS'])
export class AnalyticsController {
  constructor(
    private readonly group:        GroupAnalyticsService,
    private readonly finance:      FinanceAnalyticsService,
    private readonly sales:        SalesAnalyticsAggregatorService,
    private readonly inventory:    InventoryAnalyticsService,
    private readonly production:   ProductionAnalyticsService,
    private readonly shareholders: ShareholderAnalyticsService,
    private readonly exceptions:   ExceptionAnalyticsService,
    private readonly forecast:     ForecastAnalyticsService,
  ) {}

  @Get('group') @UseGuards(DataScopeGuard) group_(@Query() q: any,@Req() req:any) { return this.group.compute(q,req.dataScope); }
  @Get('finance') @UseGuards(DataScopeGuard) finance_(@Query() q: any, @Req() req:any) { return this.finance.compute(q,req.dataScope); }
  @Get('sales')         sales_(@Query() q: any) { return this.sales.compute(q); }
  @Get('inventory') @UseGuards(DataScopeGuard)
  inventory_(@Query() q: any, @Req() req: any) { return this.inventory.compute(q, req.dataScope); }
  @Get('production') @UseGuards(DataScopeGuard) production_(@Query() q: any, @Req() req: any) { return this.production.compute(q, deriveOrgScope(req)); }
  // Legacy contributions have no enforceable holder/project intersection. Keep the URL fail-closed.
  @Get('shareholders') shareholders_(): never {
    throw new ForbiddenException('旧股东汇总已停用，请使用经授权的股东权益表');
  }
  @Get('exceptions')    exceptions_() { return this.exceptions.list(); }
  @Get('forecast')      forecast_(@Query() q: any) { return this.forecast.compute(q); }
}
