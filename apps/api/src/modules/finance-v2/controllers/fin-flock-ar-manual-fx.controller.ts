import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { MenuGuard, RequireMenu } from '../../../common/guards/menu.guard';
import { DataScopeGuard } from '../../org/guards/data-scope.guard';
import {
  DecideFlockArManualFxRangeDto,
  PreviewFlockArManualFxRangeDto,
  ReadFlockArManualFxRequestsDto,
  SubmitFlockArManualFxRangeDto,
} from '../dto/flock-ar-manual-fx.dto';
import { FlockArManualFxService } from '../services/flock-ar-manual-fx.service';

@Controller('api/v2/finance/ar/manual-fx')
@UseGuards(MenuGuard, DataScopeGuard)
export class FinFlockArManualFxController {
  constructor(private readonly manualFx: FlockArManualFxService) {}

  @Get('requests')
  @RequireMenu('MENU_FIN2_AR_LEDGER', 'V')
  list(@Query() dto: ReadFlockArManualFxRequestsDto) {
    return this.manualFx.list(dto);
  }

  @Get('preview')
  @RequireMenu('MENU_FIN2_AR_LEDGER', 'V')
  preview(@Query() dto: PreviewFlockArManualFxRangeDto) {
    return this.manualFx.preview(dto);
  }

  @Post('requests')
  @RequireMenu('MENU_FIN2_AR_LEDGER', 'E')
  submit(@Body() dto: SubmitFlockArManualFxRangeDto) {
    return this.manualFx.submit(dto);
  }

  @Post('requests/:id/decisions')
  @RequireMenu('MENU_FIN2_AR_LEDGER', 'E')
  decide(@Param('id') id: string, @Body() dto: DecideFlockArManualFxRangeDto) {
    return this.manualFx.decide(id, dto);
  }
}
