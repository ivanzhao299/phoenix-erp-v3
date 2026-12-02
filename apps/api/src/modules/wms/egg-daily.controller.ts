import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { MenuGuard, RequireMenu } from '../../common/guards/menu.guard';
import { DataScopeGuard } from '../org/guards/data-scope.guard';
import { EggDailyService } from './egg-daily.service';

@Controller('api/inventory/egg-daily')
@UseGuards(MenuGuard, DataScopeGuard)
@RequireMenu('MENU_WMS_VIEW', 'V')
export class EggDailyController {
  constructor(private readonly reports: EggDailyService) {}
  @Get('options') options() {
    return this.reports.options();
  }
  @Get('details') details(
    @Query('farmCode') farm: string,
    @Query('date') date: string,
    @Query('version') version: string,
    @Query('key') key: string,
    @Query('metric') metric: string,
    @Query('offset') offset?: string,
  ) {
    return this.reports.details(farm, date, version, key, metric, offset);
  }
  @Get() report(@Query('farmCode') farm: string, @Query('date') date: string) {
    return this.reports.report(farm, date);
  }
}
