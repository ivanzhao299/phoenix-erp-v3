import { financeReviewEditors } from '../../wms/production-finance-review';
import { StrictBodyGuard } from '../../../common/guards/strict-body.guard';
import { Body, Controller, Get, Param, Patch, Post, Query, Res, UseGuards } from '@nestjs/common';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Response } from 'express';
import type { StockBatchFilter } from '../services/production-stock-trace';
import { AuthGuard } from '@nestjs/passport';
import { MenuGuard, RequireAnyMenu, RequireMenu } from '../../../common/guards/menu.guard';
import { DataScopeGuard } from '../../org/guards/data-scope.guard';
import { ProductionInboundDocumentsService } from '../services/production-inbound-documents.service';
import { StartCustodyDto, AcceptCustodyDto, ReturnCustodyDto, CloseCustodyDto, CreateProductionInboundDto, EditProductionInboundDto, PostProductionInboundDto,
  ProductionDocumentIdDto, ProductionDocumentVersionDto, ReadyProductionInboundDto,
  CreateProductionReversalDto, ReissueProductionDocumentDto, ApproveProductionReversalDto, RecordProductionFinancialClearanceDto,
  CreatePhysicalHandoverDto, ConfirmPhysicalHandoverDto, CancelPhysicalHandoverDto, ProductionPostingPeriodDto } from '../dto/production-inbound-document.dto';

@Controller('api/v2/inventory/production-inbound-documents')
@UseGuards(AuthGuard('jwt'),MenuGuard,DataScopeGuard)
export class ProductionInboundDocumentsController {
  constructor(private readonly documents: ProductionInboundDocumentsService) {}
  @Get('context') @RequireMenu('MENU_PROD_INBOUND','V',['MENU_FARM_DAILY'])
  context(@Query('companyCode') company:string,@Query('houseCode') house:string) { return this.documents.context(company,house); }
  @Get('locations') @RequireMenu('MENU_PROD_INBOUND','V')
  locations(@Query('companyCode') company:string,@Query('houseCode') house:string,@Query('warehouseCode') warehouse:string) {
    return this.documents.locations(company,house,warehouse);
  }
  @Get('posting-period') @RequireMenu('MENU_FIN2_AR_LEDGER','E')
  postingPeriod(@Query('companyCode') company:string,@Query('periodMonth') month:string) { return this.documents.postingPeriod(company,month); }
  @Get('handovers/:id/evidence/:fileId') @RequireMenu('MENU_PROD_INBOUND','V')
  async handoverEvidence(@Param('id') id:string,@Param('fileId') file:string,@Res({passthrough:true}) response:any) {
    const result=await this.documents.evidence('handover',id,file);response.setHeader('Content-Type',result.mimeType);
    response.setHeader('Content-Disposition',result.disposition);return result.stream;
  }
  @Get(':id/evidence/:fileId') @RequireMenu('MENU_PROD_INBOUND','V')
  async documentEvidence(@Param('id') id:string,@Param('fileId') file:string,@Res({passthrough:true}) response:any) {
    const result=await this.documents.evidence('document',id,file);response.setHeader('Content-Type',result.mimeType);
    response.setHeader('Content-Disposition',result.disposition);return result.stream;
  }
  @Get('balance') @RequireMenu('MENU_PROD_INBOUND','V')
  balance(@Query('companyCode') company: string,@Query('houseCode') house: string,
    @Query('eggDate') day: string,@Query('warehouseCode') warehouse: string,@Query('diagnostics') diagnostics?: string) {
    return this.documents.balance(company,house,day,warehouse,diagnostics==='1');
  }
  @Get('stock-batches') @RequireMenu('MENU_PROD_INBOUND','V')
  stockBatches(@Query() q:StockBatchFilter & {companyCode:string;houseCode:string;eggDate:string;warehouseCode:string}) {
    return this.documents.stockBatches(q.companyCode,q.houseCode,q.eggDate,q.warehouseCode,q);
  }
  @Get('stock-batches/export') @RequireMenu('MENU_PROD_INBOUND','V')
  async exportStockBatches(@Query() q:StockBatchFilter & {companyCode:string;houseCode:string;eggDate:string;warehouseCode:string},
    @Res() response:Response) {
    await this.documents.exportStockBatches(q.companyCode,q.houseCode,q.eggDate,q.warehouseCode,q,async lines=>{
      response.setHeader('Content-Type','text/csv; charset=utf-8');
      response.setHeader('Content-Disposition','attachment; filename="production-stock.csv"');
      await pipeline(Readable.from(lines),response);
    });
  }
  @Get('recover') @RequireMenu('MENU_PROD_INBOUND','V')
  recover(@Query('companyCode') company: string,@Query('intentKey') intent?: string,@Query('handoverRef') handover?: string,@Query('documentNo') documentNo?:string) {
    return this.documents.recover(company,intent,handover,documentNo);
  }
  @Get('handovers') @RequireMenu('MENU_PROD_INBOUND','V')
  handovers(@Query('companyCode') company:string,@Query('houseCode') house:string,@Query('eggDate') day:string) {
    return this.documents.handovers(company,house,day);
  }
  @Post('handovers') @RequireMenu('MENU_PROD_INBOUND','C')
  @UseGuards(new StrictBodyGuard(CreatePhysicalHandoverDto))
  createHandover(@Body() body:CreatePhysicalHandoverDto) { return this.documents.createPhysicalHandover(body); }
  @Post('handovers/:id/confirm') @RequireMenu('MENU_PROD_INBOUND','E')
  @UseGuards(new StrictBodyGuard(ConfirmPhysicalHandoverDto))
  confirmHandover(@Param() p:ProductionDocumentIdDto,@Body() body:ConfirmPhysicalHandoverDto) {
    return this.documents.confirmPhysicalHandover(p.id,body.version,body.contentHash);
  }
  @Get('handovers/:id/custody') @RequireMenu('MENU_PROD_INBOUND','V')
  custody(@Param() p:ProductionDocumentIdDto) { return this.documents.custody(p.id); }
  @Post('handovers/:id/custody/start') @RequireMenu('MENU_PROD_INBOUND','E')
  @UseGuards(new StrictBodyGuard(StartCustodyDto))
  startCustody(@Param() p:ProductionDocumentIdDto,@Body() body:StartCustodyDto) {
    return this.documents.custody(p.id,{...body,stage:'STARTED'});
  }
  @Post('handovers/:id/custody/accept') @RequireMenu('MENU_PROD_INBOUND','C')
  @UseGuards(new StrictBodyGuard(AcceptCustodyDto))
  acceptCustody(@Param() p:ProductionDocumentIdDto,@Body() body:AcceptCustodyDto) {
    return this.documents.custody(p.id,{...body,stage:'ACCEPTED'});
  }
  @Post('handovers/:id/custody/return') @RequireMenu('MENU_PROD_INBOUND','E')
  @UseGuards(new StrictBodyGuard(ReturnCustodyDto))
  returnCustody(@Param() p:ProductionDocumentIdDto,@Body() body:ReturnCustodyDto) {
    return this.documents.custody(p.id,{...body,stage:'RETURNED'});
  }
  @Post('handovers/:id/custody/close') @RequireMenu('MENU_PROD_INBOUND','A')
  @UseGuards(new StrictBodyGuard(CloseCustodyDto))
  closeCustody(@Param() p:ProductionDocumentIdDto,@Body() body:CloseCustodyDto) {
    return this.documents.custody(p.id,{...body,stage:'CLOSED'});
  }
  @Post('handovers/:id/cancel') @RequireMenu('MENU_PROD_INBOUND','V')
  @UseGuards(new StrictBodyGuard(CancelPhysicalHandoverDto))
  cancelHandover(@Param() p:ProductionDocumentIdDto,@Body() body:CancelPhysicalHandoverDto) {
    return this.documents.cancelPhysicalHandover(p.id,body.version,body.reason,body.evidenceFileIds);
  }
  @Post('posting-period') @RequireMenu('MENU_FIN2_AR_LEDGER','E')
  @UseGuards(new StrictBodyGuard(ProductionPostingPeriodDto))
  setPostingPeriod(@Body() body:ProductionPostingPeriodDto) { return this.documents.setPostingPeriod(body); }
  @Get() @RequireMenu('MENU_PROD_INBOUND','V')
  list(@Query('companyCode') company: string,@Query('houseCode') house: string,@Query('eggDate') day: string) {
    return this.documents.list(company,house,day);
  }
  @Get(':id') @RequireMenu('MENU_PROD_INBOUND','V')
  get(@Param() p: ProductionDocumentIdDto) { return this.documents.get(p.id); }
  @Post() @RequireMenu('MENU_PROD_INBOUND','C')
  @UseGuards(new StrictBodyGuard(CreateProductionInboundDto))
  create(@Body() body: CreateProductionInboundDto) { return this.documents.create(body); }
  @Patch(':id') @RequireMenu('MENU_PROD_INBOUND','E')
  @UseGuards(new StrictBodyGuard(EditProductionInboundDto))
  edit(@Param() p: ProductionDocumentIdDto,@Body() body: EditProductionInboundDto) { return this.documents.edit(p.id,body.version,body); }
  @Post(':id/ready') @RequireMenu('MENU_PROD_INBOUND','E')
  @UseGuards(new StrictBodyGuard(ReadyProductionInboundDto))
  ready(@Param() p: ProductionDocumentIdDto,@Body() body: ReadyProductionInboundDto) { return this.documents.ready(p.id,body.version,body.submitKey); }
  @Post(':id/post') @RequireMenu('MENU_PROD_INBOUND','V')
  @UseGuards(new StrictBodyGuard(PostProductionInboundDto))
  post(@Param() p: ProductionDocumentIdDto,@Body() body: PostProductionInboundDto) { return this.documents.post(p.id,body.submitKey,body.contentHash); }
  @Post(':id/cancel') @RequireMenu('MENU_PROD_INBOUND','E')
  @UseGuards(new StrictBodyGuard(ProductionDocumentVersionDto))
  cancel(@Param() p: ProductionDocumentIdDto,@Body() body: ProductionDocumentVersionDto) { return this.documents.cancel(p.id,body.version); }
  @Post(':id/reissue') @RequireMenu('MENU_PROD_INBOUND','V')
  @UseGuards(new StrictBodyGuard(ReissueProductionDocumentDto))
  reissue(@Param() p:ProductionDocumentIdDto,@Body() body:ReissueProductionDocumentDto) {
    return this.documents.reissue(p.id,body.version,body.intentKey);
  }
  @Post(':id/reversals') @RequireMenu('MENU_PROD_INBOUND','C')
  @UseGuards(new StrictBodyGuard(CreateProductionReversalDto))
  createReversal(@Param() p: ProductionDocumentIdDto,@Body() body: CreateProductionReversalDto) { return this.documents.createReversal(p.id,body); }
  @Post(':id/approve') @RequireMenu('MENU_PROD_INBOUND','A')
  @UseGuards(new StrictBodyGuard(ApproveProductionReversalDto))
  approveReversal(@Param() p: ProductionDocumentIdDto,@Body() body: ApproveProductionReversalDto) {
    return this.documents.approveReversal(p.id,body.version,body.contentHash,body.financialClearanceId);
  }
  @Post(':id/financial-clearance') @RequireAnyMenu(financeReviewEditors)
  @UseGuards(new StrictBodyGuard(RecordProductionFinancialClearanceDto))
  recordFinancialClearance(@Param() p: ProductionDocumentIdDto,@Body() body: RecordProductionFinancialClearanceDto) {
    return this.documents.recordFinancialClearance(p.id,body);
  }
}
