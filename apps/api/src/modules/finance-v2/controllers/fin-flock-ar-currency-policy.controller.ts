import { Body, Controller, Get, Param, ParseIntPipe, Post, Query, UseGuards } from '@nestjs/common';
import { MenuGuard, RequireMenu } from '../../../common/guards/menu.guard';
import { DataScopeGuard } from '../../org/guards/data-scope.guard';
import {
  ApproveFlockArCurrencyPolicyDto,
  RejectFlockArCurrencyPolicyDto,
  SubmitFlockArCurrencyPolicyDto,
  SuspendFlockArCurrencyPolicyDto,
} from '../dto/flock-ar-currency-policy.dto';
import { FlockArCurrencyPoliciesService } from '../services/flock-ar-currency-policies.service';

@Controller('api/v2/finance/ar/flock-policies')
@UseGuards(MenuGuard, DataScopeGuard)
export class FinFlockArCurrencyPolicyController {
  constructor(private readonly policies: FlockArCurrencyPoliciesService) {}

  @Get()
  @RequireMenu('MENU_FIN2_AR_LEDGER', 'V')
  list(@Query('companyCode') companyCode?: string, @Query('currencyCode') currencyCode?: 'CNY' | 'LAK') {
    return this.policies.list(companyCode, currencyCode);
  }

  @Get('preview')
  @RequireMenu('MENU_FIN2_AR_LEDGER', 'V')
  preview(
    @Query('companyCode') companyCode: string,
    @Query('currencyCode') currencyCode: 'CNY' | 'LAK',
    @Query('businessDate') businessDate: string,
  ) {
    return this.policies.preview(companyCode, currencyCode, businessDate);
  }

  @Post('requests')
  @RequireMenu('MENU_FIN2_AR_LEDGER', 'E')
  submit(@Body() dto: SubmitFlockArCurrencyPolicyDto) {
    return this.policies.submit(dto);
  }

  @Post('requests/:version/approve')
  @RequireMenu('MENU_FIN2_AR_LEDGER', 'E')
  approve(@Param('version', ParseIntPipe) version: number, @Body() dto: ApproveFlockArCurrencyPolicyDto) {
    return this.policies.approve(version, dto);
  }

  @Post('requests/:version/reject')
  @RequireMenu('MENU_FIN2_AR_LEDGER', 'E')
  reject(@Param('version', ParseIntPipe) version: number, @Body() dto: RejectFlockArCurrencyPolicyDto) {
    return this.policies.reject(version, dto);
  }

  @Post('approvals/:version/suspend')
  @RequireMenu('MENU_FIN2_AR_LEDGER', 'E')
  suspend(@Param('version', ParseIntPipe) version: number, @Body() dto: SuspendFlockArCurrencyPolicyDto) {
    return this.policies.suspend(version, dto);
  }
}
