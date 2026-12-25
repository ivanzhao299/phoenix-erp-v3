import 'reflect-metadata';
import type { ExecutionContext } from '@nestjs/common';
import { InventorySourceController } from '../sales-v2/controllers/inventory-source.controller';
import { ProductionInboundDocumentsController } from '../sales-v2/controllers/production-inbound-documents.controller';
import { InventoryController } from './inventory.controller';
import { FirstSiteGuard } from './first-site.guard';

describe('first-site duplicate writer controls',()=>{
  const saved=process.env.PHOENIX_FIRST_SITE_HOUSE;
  afterEach(()=>{
    if(saved===undefined) delete process.env.PHOENIX_FIRST_SITE_HOUSE;
    else process.env.PHOENIX_FIRST_SITE_HOUSE=saved;
  });
  const check=(controller:unknown,handler:unknown,body:Record<string,string>={})=>new FirstSiteGuard().canActivate({
    getClass:()=>controller,getHandler:()=>handler,switchToHttp:()=>({getRequest:()=>({method:'POST',body})}),
  } as unknown as ExecutionContext);
  it('keeps 017 and 039 blocked in the pilot, independently of the standard purchase workflow',()=>{
    process.env.PHOENIX_FIRST_SITE_HOUSE='HOUSE-A';
    expect(()=>check(InventorySourceController,InventorySourceController.prototype.productionInbound)).toThrow('FIRST_SITE_WRITER_CLOSED');
    expect(()=>check(InventoryController,InventoryController.prototype.confirmReceivingOrder)).toThrow('FIRST_SITE_WRITER_CLOSED');
    delete process.env.PHOENIX_FIRST_SITE_HOUSE;
    expect(check(InventoryController,InventoryController.prototype.confirmReceivingOrder)).toBe(true);
  });
  it('020 requires the configured house and excludes parallel packaging submissions',()=>{
    process.env.PHOENIX_FIRST_SITE_HOUSE='HOUSE-A';
    const submit=(body:Record<string,string>)=>check(ProductionInboundDocumentsController,ProductionInboundDocumentsController.prototype.createHandover,body);
    expect(submit({houseCode:'HOUSE-A'})).toBe(true);
    expect(()=>submit({houseCode:'HOUSE-B'})).toThrow('FIRST_SITE_HOUSE_REQUIRED');
    expect(()=>submit({houseCode:'HOUSE-A',rawCollectionSourceId:'1'})).toThrow('FIRST_SITE_TEMP_ONLY');
  });
});
