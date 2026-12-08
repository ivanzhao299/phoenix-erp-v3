import { Body, Controller, Get, Post, Query, UseGuards } from '@nestjs/common';
import { MenuGuard, RequireMenu } from '../../../common/guards/menu.guard';
import { DataScopeGuard } from '../../org/guards/data-scope.guard';
import {
  ApproveFlockArCompanyFxQuoteDto,
  OpenFlockArCompanyFxPeriodDto,
  ReadFlockArCompanyFxControlsDto,
} from '../dto/flock-ar-company-fx-controls.dto';
import { ActOnFlockArRuntimeRolloutDto, ReadFlockArRuntimeRolloutDto } from '../dto/flock-ar-runtime-rollout.dto';
import { FlockArCompanyFxControlsService } from '../services/flock-ar-company-fx-controls.service';
import { FlockArCurrencyPoliciesService } from '../services/flock-ar-currency-policies.service';
import { FlockArRuntimeRolloutService } from '../services/flock-ar-runtime-rollout.service';
import { FlockArCloseReconciliationService } from '../services/flock-ar-close-reconciliation.service';

@Controller('api/v2/finance/ar/company-flock-fx')
@UseGuards(MenuGuard, DataScopeGuard)
export class FinFlockArCompanyFxController {
  constructor(
    private readonly controls: FlockArCompanyFxControlsService,
    private readonly policies: FlockArCurrencyPoliciesService,
    private readonly rollout: FlockArRuntimeRolloutService,
    private readonly closeReconciliation: FlockArCloseReconciliationService,
  ) {}

  @Get('controls')
  @RequireMenu('MENU_FIN2_AR_LEDGER', 'V')
  async read(@Query() dto: ReadFlockArCompanyFxControlsDto) {
    await this.policies.assertCompanyScope(dto.companyCode);
    return this.controls.read(dto);
  }

  @Post('quotes')
  @RequireMenu('MENU_FIN2_AR_LEDGER', 'E')
  async approveQuote(@Body() dto: ApproveFlockArCompanyFxQuoteDto) {
    await this.policies.assertCompanyScope(dto.companyCode);
    return this.controls.approveQuote(dto);
  }

  @Post('periods')
  @RequireMenu('MENU_FIN2_AR_LEDGER', 'E')
  async openPeriod(@Body() dto: OpenFlockArCompanyFxPeriodDto) {
    await this.policies.assertCompanyScope(dto.companyCode);
    return this.controls.openPeriod(dto);
  }

  @Get('runtime')
  @RequireMenu('MENU_FIN2_AR_LEDGER', 'V')
  async readRollout(@Query() dto: ReadFlockArRuntimeRolloutDto) {
    return this.rollout.read(dto);
  }

  @Post('runtime-events')
  @RequireMenu('MENU_FIN2_AR_LEDGER', 'E')
  async changeRollout(@Body() dto: ActOnFlockArRuntimeRolloutDto) {
    return this.rollout.act(dto);
  }

  @Get('close-preflight')
  @RequireMenu('MENU_FIN2_AR_LEDGER', 'V')
  async readClosePreflight(@Query('companyCode') companyCode: string, @Query('periodMonth') periodMonth: string) {
    await this.policies.assertCompanyScope(companyCode);
    return this.closeReconciliation.preflight(companyCode, periodMonth);
  }
}
