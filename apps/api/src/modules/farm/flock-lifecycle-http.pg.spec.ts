import {freezeOwnedFlockClock} from '../../test-fixtures/flock-business-clock';
import {FlockReportCorrection1794903000000} from '../../database/migrations/1794903000000-FlockReportCorrection';
import {GenericCrudController} from '../generic-crud/generic-crud.controller';
import {GenericCrudService} from '../generic-crud/generic-crud.service';
import {WmsService} from '../wms/wms.service';
import { randomUUID } from 'crypto';
import { FinArController } from '../finance-v2/controllers/fin-ar.controller';
import { ArInvoicesService } from '../finance-v2/services/ar-invoices.service';
import { ArReceiptsService } from '../finance-v2/services/ar-receipts.service';
import { CashAccountsService } from '../finance-v2/services/cash-accounts.service';
import { CashTransactionsService } from '../finance-v2/services/cash-transactions.service';
import * as companyPolicy from '../finance-v2/services/flock-ar-company-policy';
import { RestoreFinanceSourceTypeChecks1787304000000 } from '../../database/migrations/1787304000000-RestoreFinanceSourceTypeChecks';
import 'reflect-metadata';
import {Body,Controller,Get,INestApplication,Post,Req,UseGuards} from '@nestjs/common';
import {Test} from '@nestjs/testing';
import {getRepositoryToken} from '@nestjs/typeorm';
import {AuthGuard,PassportModule,PassportStrategy} from '@nestjs/passport';
import {ExtractJwt,Strategy} from 'passport-jwt';
import {sign} from 'jsonwebtoken';
import {ClsModule,ClsService} from 'nestjs-cls';
import {DataSource,EntityManager} from 'typeorm';
import request = require('supertest');
import {readFileSync} from 'fs';
import {resolve} from 'path';
import {FlockLifecycleController} from './flock-lifecycle.controller';
import {FlockLifecycleService} from './flock-lifecycle.service';
import {UploadController} from '../upload/upload.controller';
import {FileAccessService} from '../file/file-access.service';
import {FileMetadataEntity} from '../file/entities/file-metadata.entity';
import {DataScopeService} from '../org/services/data-scope.service';
import {OrgOwnershipService} from '../org/services/org-ownership.service';
import {SysDataScopeEntity} from '../org/entities/sys-data-scope.entity';
import {SysOrganizationEntity} from '../org/entities/sys-organization.entity';
import {SysUserOrgEntity} from '../org/entities/sys-user-org.entity';
import {SysUserProjectScopeEntity} from '../org/entities/sys-user-project-scope.entity';
import {SysUserWarehouseScopeEntity} from '../org/entities/sys-user-warehouse-scope.entity';
import {SysUserFarmScopeEntity} from '../org/entities/sys-user-farm-scope.entity';
import {FlockLifecycleLedger1794900000000} from '../../database/migrations/1794900000000-FlockLifecycleLedger';
import {FlockProductionProvenance1794901000000} from '../../database/migrations/1794901000000-FlockProductionProvenance';
import {FlockActivitySources1794902000000} from '../../database/migrations/1794902000000-FlockActivitySources';
import {hydrateMenuRegistry} from '../../common/guards/menu-registry.service';
const url=process.env.FLOCK_HTTP_PG_URL;const suite=url?describe:describe.skip;
const secret='owned-flock-http-fixture-jwt';
suite('flock lifecycle real JWT, persisted roles, DataScope, uploads and PostgreSQL',()=>{
 let releaseBusinessClock:(()=>void)|undefined;
 let db:DataSource,app:INestApplication,scopeService:DataScopeService;let seq=0;
 const token=(id:number,impersonatedBy?:{id:number;username:string})=>sign({sub:id,impersonatedBy},secret,{expiresIn:'1h'});
 const api=(id:number,method:'get'|'post',path:string)=>request(app.getHttpServer())[method]('/api/v3/farm/flock-lifecycle'+path).auth(token(id),{type:'bearer'});
 const finance=(id:number,method:'get'|'post',path:string)=>request(app.getHttpServer())[method]('/api/v2/finance/ar'+path).auth(token(id),{type:'bearer'});
 const payload=(extra:Record<string,unknown>={})=>({kind:'BASELINE',sourceKey:`http-${++seq}`,houseCode:'HA',flockNo:'FA',businessDate:'2026-11-10',quantity:100,expectedLegacyQty:100,expectedVersion:0,reason:'actual fixture physical count',responsible:'keeper',differenceReceipt:'SIGNED-COUNT',...extra});
 const upload=(id=1,house='HA',company='CA',site='SA')=>request(app.getHttpServer()).post('/api/upload/contract').auth(token(id),{type:'bearer'})
   .field('moduleCode','FLOCK_LIFECYCLE').field('ownerType','HOUSE').field('ownerId',house).field('companyCode',company).field('storeCode',site)
   .attach('file',Buffer.from('%PDF-1.4\nsynthetic owned test evidence\n%%EOF'),{filename:'count.pdf',contentType:'application/pdf'});
 beforeAll(async()=>{
  const u=new URL(url!);if(u.hostname!=='127.0.0.1'||u.pathname!=='/phoenix_flock_http')throw Error('Owned loopback HTTP fixture required');
  db=await new DataSource({type:'postgres',url,synchronize:false,migrationsRun:false,installExtensions:false,
    entities:[SysDataScopeEntity,SysOrganizationEntity,SysUserOrgEntity,SysUserProjectScopeEntity,SysUserWarehouseScopeEntity,SysUserFarmScopeEntity,FileMetadataEntity]}).initialize();
  releaseBusinessClock=freezeOwnedFlockClock(url!,process.env.FLOCK_HTTP_HOLD==='1');
  const sql=readFileSync(resolve(__dirname,'../../../ddl/19_seed_sys_dict.sql'),'utf8');const at=sql.indexOf('CREATE TABLE IF NOT EXISTS sys_dict');await db.query(sql.slice(at,sql.indexOf(');',at)+2));
  await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS http_dict_identity ON sys_dict(dict_type,dict_code);
   CREATE TABLE IF NOT EXISTS sys_organizations(id bigint PRIMARY KEY,org_code text,org_name text,org_type text,level int,status text,company_code text,project_code text,warehouse_code text,parent_id bigint,site_code text,sort_order int);
   CREATE TABLE IF NOT EXISTS sys_user_orgs(id bigserial PRIMARY KEY,user_id bigint,org_id bigint,is_primary boolean,data_scope_level text,is_manager boolean,UNIQUE(user_id,org_id));
   CREATE TABLE IF NOT EXISTS sys_role(role_code text PRIMARY KEY,status text);
   CREATE TABLE IF NOT EXISTS sys_data_scopes(id bigserial PRIMARY KEY,role_code text,module_code text,scope_type text,enabled boolean,created_at timestamptz DEFAULT now(),UNIQUE(role_code,module_code));
   CREATE TABLE IF NOT EXISTS sys_user_project_scopes(id bigserial PRIMARY KEY,user_id bigint,project_code text,created_at timestamptz);
   CREATE TABLE IF NOT EXISTS sys_user_warehouse_scopes(id bigserial PRIMARY KEY,user_id bigint,warehouse_code text,created_at timestamptz);
   CREATE TABLE IF NOT EXISTS sys_user_farm_scopes(id bigserial PRIMARY KEY,user_id bigint,farm_code text,created_at timestamptz);
   CREATE TABLE IF NOT EXISTS sys_menu(menu_id bigserial PRIMARY KEY,menu_code text UNIQUE,menu_name_zh text,domain text,parent_code text,route text,sort_order int);
   CREATE TABLE IF NOT EXISTS sys_audit_log(log_id bigserial PRIMARY KEY,user_id bigint NOT NULL,user_name varchar(64) NOT NULL,
    action varchar(32) NOT NULL,entity_type varchar(64),entity_id varchar(128),before_value jsonb,after_value jsonb,created_at timestamp DEFAULT now());
   CREATE TABLE IF NOT EXISTS fixture_users(id int PRIMARY KEY,username text,role text);
   CREATE TABLE IF NOT EXISTS fixture_permissions(role text,permission text,PRIMARY KEY(role,permission));
   CREATE TABLE IF NOT EXISTS brd_farms(farm_code text PRIMARY KEY,farm_name text,company_code text,mapped_site_code text,status text);
   CREATE TABLE IF NOT EXISTS brd_houses(house_code text PRIMARY KEY,house_name text,farm_code text,max_capacity int,status text);
   ALTER TABLE brd_houses ADD COLUMN IF NOT EXISTS capacity int;
   CREATE TABLE IF NOT EXISTS brd_flocks(flock_no text PRIMARY KEY,house_code text,farm_code text,company_code text,site_code text,breed_code text,strain text,breed_type text,start_date date,placement_date date,placement_age int,initial_qty int,current_qty int,status text,elimination_date date,current_lay_rate numeric,updated_at timestamptz DEFAULT now());
   CREATE TABLE IF NOT EXISTS brd_daily_logs(id serial PRIMARY KEY,flock_no text,house_code text,log_date date,shift text);
   CREATE TABLE IF NOT EXISTS brd_medication_records(flock_no text,status text,end_date date,withdraw_until date);
   ALTER TABLE brd_daily_logs ADD COLUMN IF NOT EXISTS mortality_qty integer DEFAULT 0,ADD COLUMN IF NOT EXISTS elimination_qty integer DEFAULT 0,
    ADD COLUMN IF NOT EXISTS opening_qty integer,ADD COLUMN IF NOT EXISTS closing_qty integer,ADD COLUMN IF NOT EXISTS eggs_produced integer DEFAULT 0,ADD COLUMN IF NOT EXISTS lay_rate numeric,ADD COLUMN IF NOT EXISTS eggs_by_grade jsonb,ADD COLUMN IF NOT EXISTS feed_consumed numeric,ADD COLUMN IF NOT EXISTS water_consumed numeric,ADD COLUMN IF NOT EXISTS note text,ADD COLUMN IF NOT EXISTS dirty_eggs integer,ADD COLUMN IF NOT EXISTS broken_eggs integer,ADD COLUMN IF NOT EXISTS farm_code text,ADD COLUMN IF NOT EXISTS company_code text,ADD COLUMN IF NOT EXISTS site_code text,ADD COLUMN IF NOT EXISTS business_date date,ADD COLUMN IF NOT EXISTS operator text;
   ALTER TABLE brd_flocks ADD COLUMN IF NOT EXISTS farm_name text,ADD COLUMN IF NOT EXISTS source_farm text,ADD COLUMN IF NOT EXISTS cost numeric,ADD COLUMN IF NOT EXISTS target_weeks int,ADD COLUMN IF NOT EXISTS peak_lay_rate numeric,ADD COLUMN IF NOT EXISTS feed_conversion_ratio numeric;
   CREATE TABLE IF NOT EXISTS product_grades(grade_code text PRIMARY KEY,grade_name text,is_saleable boolean,status text);
   INSERT INTO product_grades VALUES('GRADE_1','一级',true,'ACTIVE'),('DIRTY','脏蛋',false,'ACTIVE'),('BROKEN','破损蛋',false,'ACTIVE') ON CONFLICT DO NOTHING;
   CREATE TABLE IF NOT EXISTS inv_batches(batch_no text PRIMARY KEY,quality_grade text);
   CREATE TABLE IF NOT EXISTS file_metadata(id bigserial PRIMARY KEY,file_id text UNIQUE,original_name text,stored_name text,storage_path text,mime_type text,size_bytes bigint,checksum text,module_code text,owner_type text,owner_id text,company_code text,store_code text,uploaded_by text,status text,visibility text,created_at timestamptz DEFAULT now(),updated_at timestamptz DEFAULT now(),deleted_at timestamptz);
   INSERT INTO brd_farms VALUES('A','farm A','CA','SA','ACTIVE'),('A2','farm A2','CA','SA2','ACTIVE'),('B','farm B','CB','SB','ACTIVE') ON CONFLICT DO NOTHING;
   INSERT INTO brd_houses(house_code,house_name,farm_code,max_capacity,status) VALUES('HA','house A','A',200,'ACTIVE'),('HX','house same company other farm','A2',200,'ACTIVE'),('HNEW','new fixture house','A',200,'ACTIVE'),('HB','house B','B',200,'ACTIVE') ON CONFLICT DO NOTHING;
   INSERT INTO sys_organizations(id,org_code,org_name,org_type,level,status,company_code,parent_id,sort_order) VALUES
    (1,'CA','Company A','COMPANY',2,'ACTIVE','CA',NULL,0),(2,'CB','Company B','COMPANY',2,'ACTIVE','CB',NULL,0),
    (3,'SA','Site A','SITE',3,'ACTIVE','CA',1,0),(4,'SA2','Site A2','SITE',3,'ACTIVE','CA',1,0),(5,'SB','Site B','SITE',3,'ACTIVE','CB',2,0) ON CONFLICT DO NOTHING;
   INSERT INTO sys_role VALUES('ROLE_KEEPER','ACTIVE'),('ROLE_REVIEWER','ACTIVE'),('ROLE_POSTER','ACTIVE'),('ROLE_VIEWER','ACTIVE'),('ROLE_ADMIN','ACTIVE') ON CONFLICT DO NOTHING;
   INSERT INTO fixture_users VALUES(1,'keeper','ROLE_KEEPER'),(2,'reviewer','ROLE_REVIEWER'),(3,'poster','ROLE_POSTER'),(4,'other_farm','ROLE_KEEPER'),(5,'unbound','ROLE_KEEPER'),(6,'admin','ROLE_ADMIN'),(7,'foreign','ROLE_KEEPER'),(8,'viewer','ROLE_VIEWER') ON CONFLICT DO NOTHING;
   INSERT INTO sys_user_farm_scopes(user_id,farm_code) SELECT id,'A' FROM fixture_users WHERE id IN(1,2,3,8) AND NOT EXISTS(SELECT 1 FROM sys_user_farm_scopes s WHERE s.user_id=fixture_users.id);
   INSERT INTO sys_user_farm_scopes(user_id,farm_code) SELECT id,CASE WHEN id=4 THEN 'A2' ELSE 'B' END FROM fixture_users WHERE id IN(4,7) AND NOT EXISTS(SELECT 1 FROM sys_user_farm_scopes s WHERE s.user_id=fixture_users.id);
   INSERT INTO fixture_permissions VALUES('ROLE_KEEPER','MENU_FARM_DATA:V'),('ROLE_KEEPER','MENU_FLOCK_CREATE:E'),('ROLE_KEEPER','MENU_FLOCK_BASELINE:A'),
    ('ROLE_REVIEWER','MENU_FARM_DATA:V'),('ROLE_REVIEWER','MENU_FLOCK_APPROVE:A'),('ROLE_REVIEWER','MENU_FLOCK_BASELINE:A'),
    ('ROLE_VIEWER','MENU_FARM_DATA:V'),('ROLE_POSTER','MENU_FARM_DATA:V'),('ROLE_POSTER','MENU_FLOCK_POST:E'),('ROLE_POSTER','MENU_FLOCK_BASELINE:A'),('ROLE_ADMIN','*'),('ROLE_KEEPER','MENU_FLOCK_CLOSE:A'),('ROLE_REVIEWER','MENU_FLOCK_CLOSE:A'),('ROLE_POSTER','MENU_FLOCK_CLOSE:A'),('ROLE_KEEPER','MENU_FLOCK_REPORT:A'),('ROLE_REVIEWER','MENU_FLOCK_REPORT:A'),('ROLE_POSTER','MENU_FLOCK_REPORT:A'),('ROLE_KEEPER','MENU_FLOCK_CLEAN:A'),('ROLE_REVIEWER','MENU_FLOCK_CLEAN:A'),('ROLE_POSTER','MENU_FLOCK_CLEAN:A') ON CONFLICT DO NOTHING;
   INSERT INTO sys_dict(dict_type,dict_code,dict_label_zh,status) VALUES
    ('BRD_BREED','BREED','approved breed','ACTIVE'),('BRD_BREED','OTHER','another breed','ACTIVE'),('BRD_BREED','RETIRED_BREED','retired breed','INACTIVE') ON CONFLICT DO NOTHING;
   INSERT INTO sys_menu(menu_code,menu_name_zh,domain) VALUES('MENU_FARM_DATA','Flock data','FARM'),('MENU_PRC2_ORDER','Purchase order','PRC') ON CONFLICT DO NOTHING;`);
  const q=db.createQueryRunner();await new FlockLifecycleLedger1794900000000().up(q);await new FlockProductionProvenance1794901000000().up(q);await new FlockActivitySources1794902000000().up(q);await new FlockReportCorrection1794903000000().up(q);await q.release();
  await db.query(readFileSync(resolve(__dirname,'../../../ddl/22_finance_v2_tables.sql'),'utf8'));
  const financeRunner=db.createQueryRunner();
  try { await new RestoreFinanceSourceTypeChecks1787304000000().up(financeRunner); } finally { await financeRunner.release(); }
  await db.query(`CREATE TABLE IF NOT EXISTS sal_customers(customer_no text PRIMARY KEY,company_code text,customer_name text,status text);
    INSERT INTO sal_customers VALUES('HTTP-665','CA','Fixture 665 customer','ACTIVE') ON CONFLICT DO NOTHING;
    INSERT INTO sys_dict(dict_type,dict_code,dict_label_zh,status) VALUES('SYS_CURRENCY','LAK','LAK','ACTIVE'),('SYS_CURRENCY','CNY','CNY','ACTIVE') ON CONFLICT DO NOTHING;
    INSERT INTO sys_menu(menu_code,menu_name_zh,domain) VALUES('MENU_FIN2_AR','Receivables','FIN') ON CONFLICT DO NOTHING;
    INSERT INTO sys_role VALUES('ROLE_FIN_665','ACTIVE'),('ROLE_FIN_VIEW_665','ACTIVE') ON CONFLICT DO NOTHING;
    INSERT INTO fixture_users VALUES(9,'finance665','ROLE_FIN_665'),(10,'finance665viewer','ROLE_FIN_VIEW_665'),
      (11,'finance665foreign','ROLE_FIN_665') ON CONFLICT DO NOTHING;
    DELETE FROM fixture_permissions WHERE role='ROLE_FIN_665';
    INSERT INTO fixture_permissions VALUES('ROLE_FIN_665','MENU_FIN2_AR:V,E,A'),('ROLE_FIN_VIEW_665','MENU_FIN2_AR:V') ON CONFLICT DO NOTHING;
    INSERT INTO sys_user_orgs(user_id,org_id,data_scope_level,is_primary)
      VALUES(9,1,'COMPANY',true),(10,1,'COMPANY',true),(11,2,'COMPANY',true) ON CONFLICT DO NOTHING;
    INSERT INTO fin_cash_accounts(account_code,account_name,company_code,currency_code)
      VALUES('HTTP-665-CASH','Fixture account','CA','CNY') ON CONFLICT DO NOTHING;`);
  class FixtureJwt extends PassportStrategy(Strategy){
   constructor(){super({jwtFromRequest:ExtractJwt.fromAuthHeaderAsBearerToken(),secretOrKey:secret});}
   async validate(p:{sub:number;impersonatedBy?:{id:number;username:string}}){const [u]=await db.query('SELECT * FROM fixture_users WHERE id=$1',[p.sub]);if(!u)return null;
    return {userId:String(u.id),username:u.username,roles:[u.role],role:u.role,impersonatedBy:p.impersonatedBy,permissions:(await db.query('SELECT permission FROM fixture_permissions WHERE role=$1',[u.role])).map((r:any)=>r.permission)};}
  }
  @Controller('api/auth') class FixtureLogin{
   @Post('login')async login(@Body() b:{username:string;password:string}){if(b.password!=='owned-fixture')return {code:401};const [u]=await db.query('SELECT * FROM fixture_users WHERE username=$1',[b.username]);if(!u)return {code:401};const info={userId:String(u.id),username:u.username,realNameZh:u.username,roles:[u.role],role:u.role,permissions:(await db.query('SELECT permission FROM fixture_permissions WHERE role=$1',[u.role])).map((r:any)=>r.permission)};return {code:200,token:token(u.id),user_info:info,user:{userId:String(u.id),username:u.username,roles:[u.role],role:u.role,permissions:(await db.query('SELECT permission FROM fixture_permissions WHERE role=$1',[u.role])).map((r:any)=>r.permission)}};}
  }
  @Controller('api/lookup') @UseGuards(AuthGuard('jwt')) class FixtureLookups {
    @Get('users')async users(){return {code:200,data:(await db.query('SELECT id,username FROM fixture_users WHERE id IN (1,2,3,6)')).map((u:any)=>({code:u.username,username:u.username,id:u.id,name:u.username,realNameZh:u.username,storeCode:'ALL',status:'ACTIVE'}))};}
    @Get('product-grades')async grades(){return {code:200,data:await db.query("SELECT grade_code,grade_name,is_saleable,status FROM product_grades WHERE status='ACTIVE'")};}
    @Get('suppliers')async suppliers(){return {code:200,data:[]};}
    @Get('farms')async farms(){return {code:200,data:[{farmCode:'A',farmNameZh:'farm A',farmName:'farm A',status:'ACTIVE'}]};}
  }
  const mod=await Test.createTestingModule({imports:[PassportModule,ClsModule.forRoot({global:true,middleware:{mount:true}})],
   controllers:[FlockLifecycleController,GenericCrudController,FixtureLookups,UploadController,FixtureLogin,FinArController],providers:[FixtureJwt,FlockLifecycleService,GenericCrudService,FileAccessService,OrgOwnershipService,ArInvoicesService,ArReceiptsService,
    {provide:CashAccountsService,inject:[ClsService],useFactory:(cls:ClsService)=>new CashAccountsService({} as never,db,cls)},
    {provide:CashTransactionsService,useFactory:()=>new CashTransactionsService({} as never,db)},
    {provide:WmsService,useValue:{}},
    {provide:EntityManager,useValue:db.manager},{provide:DataSource,useValue:db},{provide:getRepositoryToken(FileMetadataEntity),useValue:db.getRepository(FileMetadataEntity)},
    {provide:DataScopeService,inject:[ClsService,OrgOwnershipService],useFactory:(cls:ClsService,own:OrgOwnershipService)=>new DataScopeService(db.getRepository(SysDataScopeEntity),db.getRepository(SysUserOrgEntity),db.getRepository(SysUserProjectScopeEntity),db.getRepository(SysUserWarehouseScopeEntity),db.getRepository(SysUserFarmScopeEntity),db.getRepository(SysOrganizationEntity),cls,own)}]}).compile();
  app=mod.createNestApplication();await app.init();if(process.env.FLOCK_HTTP_PORT)await app.listen(Number(process.env.FLOCK_HTTP_PORT),'127.0.0.1');scopeService=app.get(DataScopeService);
  await app.get(FlockLifecycleService).provisionActions({id:'admin',admin:true});await hydrateMenuRegistry(db.manager);
 },30000);
 beforeEach(async()=>{
  await db.query(`TRUNCATE brd_flock_admission_receipts,brd_flock_activity_sources,brd_flock_sales_settlements,inv_flock_source_links,brd_egg_source_receipts,brd_egg_day_routes,brd_flock_events,brd_flock_document_audits,brd_flock_daily_balances,brd_flock_held_balances,brd_flock_house_states,brd_flock_balances,brd_flock_occupancies,brd_flock_documents,brd_daily_logs,brd_flocks CASCADE;
    TRUNCATE brd_medication_records;
    DELETE FROM sys_audit_log WHERE action='CONFIRM_BREED';
    INSERT INTO brd_flocks(flock_no,house_code,farm_code,company_code,site_code,breed_code,start_date,placement_date,initial_qty,current_qty,status) VALUES('FA','HA','A','CA','SA','BREED','2026-01-01','2026-01-01',100,100,'LAYING');`);
  for(let id=1;id<=8;id++)scopeService.invalidate(String(id));
 });
 afterAll(async()=>{
  if(process.env.FLOCK_HTTP_HOLD==='1'){console.log('Owned HTTP/browser fixture ready');await new Promise<void>(done=>process.once('SIGUSR2',done));}
  await app?.close();await db?.destroy();releaseBusinessClock?.();
 },process.env.FLOCK_HTTP_HOLD==='1'?21600000:30000);
 it('hands two partial deliveries to finance and reconciles two payments and a reversal over authenticated HTTP',async()=>{
  const activation=jest.replaceProperty(companyPolicy,'flockArCompanyPolicies',[{
    companyCode:'CA',functionalCurrency:'CNY',from:'2026-11-10',through:'2026-11-30',
    directSale:true,enabled:true,approvalReference:'synthetic-known-functional-currency',
  }]);
  const file=(await upload().expect(201)).body.fileId;
  const make=async(extra:Record<string,unknown>)=>{
    let doc=(await api(1,'post','/documents').send(payload({evidence:[file],...extra})).expect(201)).body.data;
    for(const [actor,action] of [[1,'submit'],[2,'approve'],[3,'post']] as const) {
      doc=(await api(actor,'post',`/documents/${doc.id}/${action}`).send({version:doc.version}).expect(201)).body.data;
    }
    return doc;
  };
  try {
    await db.query("UPDATE brd_houses SET max_capacity=6000 WHERE house_code='HA'; UPDATE brd_flocks SET initial_qty=5000,current_qty=5000 WHERE flock_no='FA'");
    await make({quantity:5000,expectedLegacyQty:5000});
    const previous=await make({kind:'CULL',quantity:500,positionCode:'STORE',expectedVersion:0,businessDate:'2026-11-11'});
    const cull=await make({kind:'CULL',quantity:700,positionCode:'PEN',expectedVersion:1,businessDate:'2026-11-11'});
    const held=(await api(1,'get','/documents/'+cull.id).expect(200)).body.data.held_batch;
    const sale={kind:'SELL_HELD',heldId:held.id,customerCode:'HTTP-665',currencyCode:'CNY',unitPrice:10,
      receiver:'signed customer',businessDate:'2026-11-12'};
    const first=await make({...sale,quantity:500,salesRef:'HTTP-SIGNED-1',expectedVersion:2,expectedHeldVersion:0});
    expect((await api(1,'get','/documents/'+cull.id).expect(200)).body.data.held_batch.quantity).toBe(200);
    const second=await make({...sale,quantity:200,salesRef:'HTTP-SIGNED-2',expectedVersion:3,expectedHeldVersion:1});
    const deliveries=(await api(1,'get','/documents/search').query({heldId:held.id}).expect(200)).body.data.items;
    expect(deliveries.map((doc:{id:string})=>doc.id).sort()).toEqual([first.id,second.id].sort());
    expect((await api(1,'get','/documents/'+cull.id).expect(200)).body.data.held_batch.quantity).toBe(0);
    expect((await api(1,'get','/documents/'+previous.id).expect(200)).body.data.held_batch.quantity).toBe(500);

    // A later delivery in LAK is valid as a flock fact, but the CNY-only
    // company policy must keep it out of dedicated AR. Preview is additive:
    // legacy calls without currencyCode keep their old response shape.
    const lakCull=await make({kind:'CULL',quantity:500,positionCode:'LAK-STORE',expectedVersion:4,businessDate:'2026-11-12'});
    const lakHeld=(await api(1,'get','/documents/'+lakCull.id).expect(200)).body.data.held_batch;
    const blockersPath=`/held/${lakHeld.id}/delivery-blockers`;
    const legacyBlockers=(await api(1,'get',blockersPath).query({businessDate:'2026-11-13'}).expect(200)).body.data;
    expect(legacyBlockers).not.toHaveProperty('financePreview');
    expect((await api(1,'get',blockersPath).query({businessDate:'2026-11-13',currencyCode:'CNY'}).expect(200)).body.data)
      .toMatchObject({financePreview:{status:'SUPPORTED',reasonCode:null,allowedCurrencyCodes:['CNY']}});
    expect((await api(1,'get',blockersPath).query({businessDate:'2026-11-13',currencyCode:'LAK'}).expect(200)).body.data)
      .toMatchObject({financePreview:{status:'OUT_OF_SCOPE',reasonCode:'CURRENCY_MISMATCH',allowedCurrencyCodes:['CNY']}});
    await api(1,'get',blockersPath).query({businessDate:'2026-11-13',currencyCode:'invalid'}).expect(400);
    await api(4,'get',blockersPath).query({businessDate:'2026-11-13',currencyCode:'LAK'}).expect(404);
    await api(9,'get',blockersPath).query({businessDate:'2026-11-13',currencyCode:'LAK'}).expect(403);
    expect((await api(1,'get',blockersPath).query({businessDate:'2026-11-13',currencyCode:'USD'}).expect(200)).body.data)
      .toMatchObject({financePreview:{status:'OUT_OF_SCOPE',reasonCode:'CURRENCY_INACTIVE',allowedCurrencyCodes:['CNY']}});
    expect((await api(1,'get',blockersPath).query({businessDate:'2026-12-01',currencyCode:'CNY'}).expect(200)).body.data)
      .toEqual({blocked:false,reason:null,financePreview:{status:'OUT_OF_SCOPE',reasonCode:'POLICY_MISSING'}});
    await db.query("INSERT INTO brd_medication_records VALUES('FA','COMPLETED','2026-11-12','2026-11-14')");
    expect((await api(1,'get',blockersPath).query({businessDate:'2026-11-13',currencyCode:'LAK'}).expect(200)).body.data)
      .toEqual({blocked:true,reason:'FLOCK_WITHDRAWAL_HOLD'});
    await db.query("DELETE FROM brd_medication_records WHERE flock_no='FA'");
    const lakDelivery=await make({kind:'SELL_HELD',heldId:lakHeld.id,customerCode:'HTTP-665',currencyCode:'LAK',unitPrice:1000,
      receiver:'signed LAK customer',businessDate:'2026-11-13',quantity:500,salesRef:'HTTP-LAK-500K',expectedVersion:5,expectedHeldVersion:0});
    const lakSettlementPath='/flock-settlements/'+lakDelivery.id;
    const lakSettlementBefore=await db.query('SELECT * FROM brd_flock_sales_settlements WHERE document_id=$1',[lakDelivery.id]);
    expect(lakSettlementBefore).toHaveLength(1);
    expect(lakSettlementBefore[0]).toMatchObject({currency_code:'LAK',quantity:500,unit_price:'1000.000000',amount:'500000.00',receipt_reference:'HTTP-LAK-500K'});
    expect((await api(1,'get','/documents/'+lakCull.id).expect(200)).body.data.held_batch.quantity).toBe(0);
    await finance(1,'get',lakSettlementPath).expect(403);
    await finance(11,'get',lakSettlementPath).expect(404);
    const lakFinance=(await finance(10,'get',lakSettlementPath).expect(200)).body;
    expect(lakFinance).not.toHaveProperty('financePreview');
    expect(lakFinance).not.toHaveProperty('invoice_id');
    expect(lakFinance).toMatchObject({creation_status:'OUT_OF_SCOPE',reason_code:'CURRENCY_MISMATCH',allowed_currency_codes:['CNY'],
      quantity:500,settlement_amount:'500000.00',receipt_reference:'HTTP-LAK-500K'});
    const invoicesBeforeLak=(await db.query('SELECT COUNT(*)::int AS n FROM fin_ar_invoices'))[0].n;
    const cashBeforeLak=(await db.query('SELECT COUNT(*)::int AS n FROM fin_cash_transactions'))[0].n;
    const accountBeforeLak=await db.query('SELECT current_balance FROM fin_cash_accounts ORDER BY id');
    const allocationsBeforeLak=(await db.query('SELECT COUNT(*)::int AS n FROM fin_ar_receipt_allocations'))[0].n;
    await finance(9,'post',lakSettlementPath+'?workbench=true').send({}).expect(409);
    await finance(9,'post',lakSettlementPath).send({}).expect(409);
    expect((await db.query('SELECT COUNT(*)::int AS n FROM fin_ar_invoices'))[0].n).toBe(invoicesBeforeLak);
    expect((await db.query('SELECT COUNT(*)::int AS n FROM fin_cash_transactions'))[0].n).toBe(cashBeforeLak);
    expect(await db.query('SELECT current_balance FROM fin_cash_accounts ORDER BY id')).toEqual(accountBeforeLak);
    expect((await db.query('SELECT COUNT(*)::int AS n FROM fin_ar_receipt_allocations'))[0].n).toBe(allocationsBeforeLak);
    expect(await db.query('SELECT * FROM brd_flock_sales_settlements WHERE document_id=$1',[lakDelivery.id])).toEqual(lakSettlementBefore);

    const settlement='/flock-settlements/'+first.id;
    await finance(1,'get',settlement).expect(403);
    await finance(11,'get',settlement).expect(404);
    await finance(10,'post',settlement+'?workbench=true').expect(403);
    expect((await finance(10,'get',settlement).expect(200)).body).toMatchObject({
      creation_status:'READY',quantity:500,settlement_amount:'5000.00',receipt_reference:'HTTP-SIGNED-1',
    });
    const summaryBefore=(await finance(9,'get','/summary').expect(200)).body;
    const invoice=(await finance(9,'post',settlement+'?workbench=true').send({}).expect(201)).body;
    expect((await finance(9,'post',settlement).send({}).expect(201)).body.invoice_id).toBe(invoice.invoice_id);
    const listed=(await finance(9,'get','/invoices').query({keyword:first.id}).expect(200)).body;
    expect(listed).toMatchObject({total:1});
    expect(listed.items[0]).toMatchObject({id:invoice.invoice_id,ar_no:invoice.ar_no,amount_original:'5000.00',currency_code:'CNY'});
    expect((await finance(9,'get',`/invoices/${invoice.invoice_id}`).expect(200)).body)
      .toMatchObject({id:invoice.invoice_id,amount_original:'5000.00',currency_code:'CNY'});
    const summaryAfter=(await finance(9,'get','/summary').expect(200)).body;
    expect(Number(summaryAfter.total_invoices)-Number(summaryBefore.total_invoices)).toBe(1);
    expect(Number(summaryAfter.balance_amount_original)-Number(summaryBefore.balance_amount_original)).toBe(5000);
    expect((await finance(10,'get','/invoices').query({keyword:first.id}).expect(200)).body.total).toBe(1);
    expect((await finance(11,'get','/invoices').query({keyword:first.id}).expect(200)).body.total).toBe(0);
    const payments:number[]=[];
    for (const amount of [1000,4000]) {
      const receipt=(await finance(9,'post','/receipts').send({flockInvoiceId:invoice.invoice_id,paymentKey:randomUUID(),
        companyCode:'CA',customerCode:'HTTP-665',customerName:'Fixture 665 customer',currencyCode:'CNY',baseCurrency:'CNY',
        amountOriginal:amount,receiptDate:'2026-11-13',receivedAccountCode:'HTTP-665-CASH'}).expect(201)).body;
      payments.push(receipt.id);
      await finance(9,'post',`/receipts/${receipt.id}/confirm`).send({
        allocations:[{arInvoiceId:invoice.invoice_id,allocatedAmountOriginal:amount}],
      }).expect(201);
      expect((await finance(10,'get',settlement).expect(200)).body.outstanding_amount).toBe(amount===1000?'4000.00':'0.00');
      expect((await finance(9,'get',`/invoices/${invoice.invoice_id}`).expect(200)).body.balance_amount_original)
        .toBe(amount===1000?'4000.00':'0.00');
    }
    await finance(9,'post',`/receipts/${payments[0]}/reverse-flock`).send({reason:'Owned fixture reversal'}).expect(201);
    expect((await finance(10,'get',settlement).expect(200)).body).toMatchObject({received_amount:'4000.00',outstanding_amount:'1000.00'});
    expect((await finance(9,'get',`/invoices/${invoice.invoice_id}`).expect(200)).body.balance_amount_original).toBe('1000.00');
    expect(await db.query('SELECT quantity FROM brd_flock_balances')).toEqual([{quantity:3300}]);
    expect((await db.query(`SELECT direction FROM fin_cash_transactions WHERE source_type='AR_RECEIPT'
      AND source_id=ANY($1::bigint[]) ORDER BY id`,[payments])).map((row:{direction:string})=>row.direction)).toEqual(['IN','IN','OUT']);
  } finally {
    activation.restore();
    await db.query("UPDATE brd_houses SET max_capacity=200 WHERE house_code='HA'");
  }
 },30000);
 it('registers actions without auto grants, denying ordinary-user provisioning',async()=>{
  await api(1,'post','/provision-actions').send({}).expect(403);
  const r=await api(6,'post','/provision-actions').send({}).expect(201);expect(r.body.data.rolesGranted).toBe(false);
 });
 it('non-admin uploads real protected metadata, creates, submits, independent reviewer approves, poster posts',async()=>{
  const file=await upload().expect(201);expect(file.body.fileId).toMatch(/^FILE-/);
  const r=await api(1,'post','/documents').send(payload({evidence:[file.body.fileId]})).expect(201);let d=r.body.data;
  await api(4,'get',`/documents/${d.id}`).expect(403);await api(5,'get',`/documents/${d.id}`).expect(403);
  d=(await api(1,'post',`/documents/${d.id}/submit`).send({version:0}).expect(201)).body.data;
  await api(1,'post',`/documents/${d.id}/approve`).send({version:1}).expect(403);
  d=(await api(2,'post',`/documents/${d.id}/approve`).send({version:d.version}).expect(201)).body.data;
  await api(1,'post',`/documents/${d.id}/post`).send({version:d.version}).expect(403);
  d=(await api(3,'post',`/documents/${d.id}/post`).send({version:d.version}).expect(201)).body.data;
  expect(d.status).toBe('POSTED');expect(d.business_date).toBe('2026-11-10');
  const detail=(await api(2,'get',`/documents/${d.id}`).expect(200)).body.data;expect(detail.business_date).toBe('2026-11-10');expect(detail.events[0].business_date).toBe('2026-11-10');
  const balances=(await api(1,'get','/balances').expect(200)).body.data;expect(balances[0].baseline_on).toBe('2026-11-10');expect((await db.query('SELECT quantity FROM brd_flock_balances'))[0].quantity).toBe(100);
  await api(2,'get',`/documents/${d.id}/evidence/${file.body.fileId}`).expect(200);

  let loss=(await api(1,'post','/documents').send(payload({
    kind:'MORTALITY',businessDate:'2026-11-11',quantity:4,expectedVersion:balances[0].version,
    disposalMethod:'verified disposal',receiver:'fixture vet',evidence:[file.body.fileId],
  })).expect(201)).body.data;
  const current=(actor:number)=>api(actor,'get',`/documents/${loss.id}`).expect(200);
  expect((await current(1)).body.data).toMatchObject({allowedActions:['submit','cancel'],blockers:[]});
  loss=(await api(1,'post',`/documents/${loss.id}/submit`).send({version:loss.version}).expect(201)).body.data;
  expect((await current(2)).body.data).toMatchObject({allowedActions:['approve'],blockers:[]});
  loss=(await api(2,'post',`/documents/${loss.id}/approve`).send({version:loss.version}).expect(201)).body.data;
  expect((await current(3)).body.data).toMatchObject({allowedActions:['post'],blockers:[]});
  await api(3,'post',`/documents/${loss.id}/post`).send({version:loss.version}).expect(201);
  expect((await db.query('SELECT quantity FROM brd_flock_balances'))[0].quantity).toBe(96);
 });
 it('binds close creation to the current zero preview, and keeps post-only checks separate from the next action',async()=>{
  const evidence=[(await upload().expect(201)).body.fileId];
  const submit=(id:string)=>api(1,'post',`/documents/${id}/submit`).send({version:0}).expect(201);
  const approve=(id:string)=>api(2,'post',`/documents/${id}/approve`).send({version:1}).expect(201);
  const post=(id:string)=>api(3,'post',`/documents/${id}/post`).send({version:2});
  const reachPost=async(id:string)=>{await submit(id);await approve(id);await post(id).expect(201);};
  const baseline=await api(1,'post','/documents').send(payload({evidence})).expect(201);
  await reachPost(baseline.body.data.id);
  const [occ]=await db.query("SELECT id FROM brd_flock_occupancies WHERE flock_no='FA'");
  const businessDate='2026-11-11';
  const url=`/occupancies/${occ.id}/close-preview`;
  const preview=(mode='REPORTED')=>api(1,'get',url).query({businessDate,finalProductionStatus:mode}).expect(200);
  const intent=payload({kind:'CLOSE',evidence,businessDate,finalProductionStatus:'REPORTED'});
  const draft=(extra:Record<string,unknown>)=>api(1,'post','/documents').send({...intent,...extra});
  expect((await preview()).body.data).toMatchObject({occupancyId:occ.id,businessDate,quantity:100,balanceVersion:0,
    createBlockers:['FLOCK_CLOSE_NONZERO_BALANCE'],postCheck:{status:'pending',reasons:[]}});
  await api(4,'get',url).query({businessDate}).expect(404);
  expect((await draft({houseVacatedConfirmed:true}).expect(400)).body.code).toBe('FLOCK_CLOSE_NONZERO_BALANCE');
  const cull=await api(1,'post','/documents').send(payload({kind:'CULL',evidence,businessDate,quantity:100,positionCode:'SEPARATE-HOLD'})).expect(201);
  await reachPost(cull.body.data.id);
  const zero=(await preview()).body.data;
  expect(zero).toMatchObject({quantity:0,balanceVersion:1,createBlockers:[],postCheck:{status:'blocked',reasons:['FLOCK_CLOSE_REPORT_REQUIRED']}});
  expect((await preview('CONFIRMED_ZERO')).body.data.postCheck).toEqual({status:'clear',reasons:[]});
  const viewOnly=(await api(8,'get',url).query({businessDate}).expect(200)).body.data;
  expect(viewOnly).toMatchObject({quantity:0,createBlockers:[],postCheck:{status:'pending',reasons:[]}});
  for (const confirmation of [undefined,false,'true',1]) {
    expect((await draft({expectedVersion:zero.balanceVersion,houseVacatedConfirmed:confirmation}).expect(400)).body.code)
      .toBe('FLOCK_HOUSE_VACATED_UNCONFIRMED');
  }
  expect((await draft({houseVacatedConfirmed:true}).expect(409)).body.code).toBe('FLOCK_STALE_BALANCE');
  const d=(await draft({expectedVersion:zero.balanceVersion,houseVacatedConfirmed:true}).expect(201)).body.data;
  expect((await preview()).body.data).toMatchObject({createBlockers:['FLOCK_CLOSE_DUPLICATE'],postCheck:{status:'pending'}});
  const detail=(actor:number)=>api(actor,'get',`/documents/${d.id}`).expect(200);
  expect((await detail(1)).body.data).toMatchObject({blockers:[],nextAction:'submit',payload:{houseVacatedConfirmed:true,originalOccupancyId:occ.id},
    postCheck:{status:'blocked',reasons:['FLOCK_CLOSE_REPORT_REQUIRED']}});
  expect((await detail(8)).body.data).toMatchObject({allowedActions:[],postCheck:{status:'pending',reasons:[]}});
  await submit(d.id);
  expect((await detail(2)).body.data).toMatchObject({blockers:[],nextAction:'approve'});
  await approve(d.id);
  expect((await detail(3)).body.data).toMatchObject({nextAction:'post',blockers:['FLOCK_CLOSE_REPORT_REQUIRED']});
  expect((await post(d.id).expect(400)).body.code).toBe('FLOCK_CLOSE_REPORT_REQUIRED');
 });
 it('guides first placement before submission and keeps a legacy approval intact until real inspection',async()=>{
  const evidence=(await upload(1,'HNEW').expect(201)).body.fileId;
  const house=async()=> (await api(1,'get','/houses').expect(200)).body.data.find((h:any)=>h.house_code==='HNEW');
  const place=(version:number,sourceReceipt='NEW-HOUSE-DELIVERY')=>payload({kind:'ADMIT',houseCode:'HNEW',expectedHouseVersion:version,
    sourceKind:'INTERNAL',sourceFarmCode:'A',sourceReceipt,breedCode:'BREED',placementAge:80,evidence:[evidence]});
  const createDocument=async(body:Record<string,unknown>)=>(await api(1,'post','/documents').send(body).expect(201)).body.data;
  const act=(d:any,id:number,action:string)=>api(id,'post',`/documents/${d.id}/${action}`).send({version:d.version});
  const approve=async(d:any)=>{
    const submitted=(await act(d,1,'submit').expect(201)).body.data;
    return (await act(submitted,2,'approve').expect(201)).body.data;
  };
  const post=async(d:any)=>(await act(await approve(d),3,'post').expect(201)).body.data;

  expect(await house()).toMatchObject({entry_readiness:'FIRST_CLEAN',state:null,legacy_flocks:0});
  const legacy=await createDocument(place(0));
  expect((await act(legacy,1,'submit').expect(400)).body.message).toContain('首次清洗');
  // Recreate the statuses the previous application admitted before checking cleaning at posting.
  await db.query("UPDATE brd_flock_documents SET status='SUBMITTED',version=1 WHERE id=$1",[legacy.id]);
  expect((await act({...legacy,version:1},2,'approve').expect(400)).body.message).toContain('首次清洗');
  await db.query("UPDATE brd_flock_documents SET status='APPROVED',version=2,approved_by='admin' WHERE id=$1",[legacy.id]);
  const oldApproved={...legacy,version:2};
  expect((await act(oldApproved,6,'post').expect(400)).body.message).toContain('首次清洗');
  expect(await db.query('SELECT * FROM brd_flock_admission_receipts')).toEqual([]);
  expect(await db.query('SELECT * FROM brd_flock_occupancies')).toEqual([]);

  await post(await createDocument(payload({kind:'CLEAN_START',houseCode:'HNEW',expectedHouseVersion:0})));
  expect(await house()).toMatchObject({entry_readiness:'CLEANING',house_version:0});
  expect((await act(oldApproved,6,'post').expect(400)).body.message).toContain('完成清舍验收');
  await post(await createDocument(payload({kind:'CLEAN_ACCEPT',houseCode:'HNEW',expectedHouseVersion:0,evidence:[evidence]})));
  expect(await house()).toMatchObject({entry_readiness:'READY',house_version:1,last_acceptance_on:'2026-11-10'});
  expect((await act(oldApproved,6,'post').expect(409)).body.message).toContain('重新制单审核');
  expect((await api(6,'get',`/documents/${legacy.id}`).expect(200)).body.data).toMatchObject({status:'APPROVED',version:2,events:[]});
  await act(oldApproved,6,'cancel').expect(201);

  const ready=await approve(await createDocument(place(1)));
  const competing=await approve(await createDocument(place(1,'SECOND-DELIVERY')));
  const results=await Promise.all([act(ready,3,'post'),act(competing,3,'post')]);
  expect(results.map(r=>r.status).sort()).toEqual([201,400]);
  const winner=results.find(r=>r.status===201)!.body.data;
  expect((await act(winner,3,'post').expect(201)).body.data.id).toBe(winner.id);
  expect(await house()).toMatchObject({entry_readiness:'OCCUPIED',quantity:100,last_acceptance_on:'2026-11-10'});
  expect(await db.query("SELECT kind FROM brd_flock_events WHERE kind='ADMIT'")).toEqual([{kind:'ADMIT'}]);
  expect(await db.query('SELECT quantity FROM brd_flock_admission_receipts')).toEqual([{quantity:100}]);
  expect(await db.query('SELECT house_code FROM brd_flock_occupancies')).toEqual([{house_code:'HNEW'}]);
 });
 const confirmBody={houseCode:'HA',breedCode:'BREED',basis:'Original supplier statement F-881'};
 const confirmRoute='/flocks/FA/breed-confirmation';
 it('recovers an already approved baseline on the original version after confirming the legacy name',async()=>{
  const evidence=(await upload().expect(201)).body.fileId;
  const made=(await api(1,'post','/documents').send(payload({evidence:[evidence]})).expect(201)).body.data;
  await api(1,'post',`/documents/${made.id}/submit`).send({version:0}).expect(201);
  const approved=(await api(2,'post',`/documents/${made.id}/approve`).send({version:1}).expect(201)).body.data;
  // Simulate the persisted older approval with the missing code and only the historic display text.
  await db.query("UPDATE brd_flocks SET breed_code=NULL,strain='approved breed',breed_type=' approved breed ' WHERE flock_no='FA'");
  const action=`/documents/${made.id}/post`;
  expect((await api(3,'post',action).send({version:approved.version}).expect(400)).body.message).toContain('品种核对');
  expect((await api(2,'get','/documents').expect(200)).body.data[0]).toMatchObject({status:'APPROVED',version:approved.version,breed_confirmation_required:true});
  expect((await db.query("SELECT COUNT(*)::int AS n FROM brd_flock_events"))[0].n).toBe(0);
  expect((await api(2,'get',confirmRoute).expect(200)).body.data).toMatchObject({status:'MISSING',historicalNames:['approved breed']});
  await api(2,'post',confirmRoute).send({...confirmBody,breedCode:'OTHER'}).expect(409);
  const confirmed=(await api(2,'post',confirmRoute).send(confirmBody).expect(201)).body.data;
  expect(confirmed).toMatchObject({breedCode:'BREED',changed:true,receiptId:expect.any(String)});
  expect((await api(2,'get','/documents').expect(200)).body.data[0].breed_confirmation_required).toBe(false);
  expect((await api(3,'post',action).send({version:approved.version}).expect(201)).body.data.status).toBe('POSTED');
  expect(await db.query("SELECT strain,breed_type FROM brd_flocks WHERE flock_no='FA'")).toEqual([{strain:'approved breed',breed_type:' approved breed '}]);
  const [audit]=await db.query("SELECT user_name,before_value,after_value FROM sys_audit_log WHERE log_id=$1",[confirmed.receiptId]);
  expect(audit).toMatchObject({user_name:'reviewer',before_value:{breedCode:null,breedType:' approved breed '},after_value:{breedCode:'BREED',basis:confirmBody.basis,houseCode:'HA'}});
 });
 it('flags a missing code on drafts before submission rather than after approval',async()=>{
  await db.query("UPDATE brd_flocks SET breed_code=NULL WHERE flock_no='FA'");
  const evidence=(await upload().expect(201)).body.fileId;
  const made=(await api(1,'post','/documents').send(payload({evidence:[evidence]})).expect(201)).body.data;
  expect((await api(1,'post',`/documents/${made.id}/submit`).send({version:0}).expect(400)).body.message).toContain('品种核对');
  expect((await api(2,'get','/documents').expect(200)).body.data[0]).toMatchObject({status:'DRAFT',version:0,breed_confirmation_required:true});
 });
 it('confirms an empty breed with existing daily reports exactly once and preserves production facts',async()=>{
  await db.query("UPDATE brd_flocks SET breed_code=' ',strain=NULL,breed_type=NULL WHERE flock_no='FA'");
  await db.query("INSERT INTO brd_daily_logs(flock_no,house_code,log_date,shift,eggs_produced,note) VALUES('FA','HA','2026-11-09','DAILY',12,'historical')");
  const day=await db.query("SELECT row_to_json(d) AS fact FROM brd_daily_logs d WHERE flock_no='FA'");
  expect((await api(1,'get',confirmRoute).expect(200)).body.data).toMatchObject({status:'MISSING',historicalNames:[],hasReports:true});
  await api(1,'post',confirmRoute).send(confirmBody).expect(403);
  await api(4,'get',confirmRoute).expect(403);
  await api(4,'post',confirmRoute).send(confirmBody).expect(403);
  await api(2,'post',confirmRoute).send({...confirmBody,startDate:'2026-01-02'}).expect(400);
  await api(2,'post',confirmRoute).send({...confirmBody,breedCode:'RETIRED_BREED'}).expect(400);
  await api(2,'post',confirmRoute).send({...confirmBody,basis:' '}).expect(400);
  const concurrent=await Promise.all([api(2,'post',confirmRoute).send(confirmBody),api(6,'post',confirmRoute).send({...confirmBody,breedCode:'OTHER'})]);
  expect(concurrent.map(r=>r.status).sort()).toEqual([201,409]);
  const {breedCode:active,receiptId}=concurrent.find(r=>r.status===201)!.body.data;
  expect((await api(2,'post',confirmRoute).send({...confirmBody,breedCode:active}).expect(201)).body.data).toMatchObject({changed:false,breedCode:active,receiptId});
  expect((await api(2,'get',confirmRoute).expect(200)).body.data).toMatchObject({status:'CONFIRMED',breedCode:active,receiptId});
  expect(await db.query("SELECT row_to_json(d) AS fact FROM brd_daily_logs d WHERE flock_no='FA'")).toEqual(day);
  expect(await db.query("SELECT breed_code,strain,breed_type,current_qty,start_date::text FROM brd_flocks WHERE flock_no='FA'"))
   .toEqual([{breed_code:active,strain:null,breed_type:null,current_qty:100,start_date:'2026-01-01'}]);
  expect(await db.query("SELECT entity_id FROM sys_audit_log WHERE action='CONFIRM_BREED'")).toEqual([{entity_id:'FA'}]);
 });
 it('keeps shadow initiation attributable and rejects generic tampering with the audit receipt',async()=>{
  await db.query("UPDATE brd_flocks SET breed_code=NULL WHERE flock_no='FA'");
  const result=(await request(app.getHttpServer()).post('/api/v3/farm/flock-lifecycle'+confirmRoute)
   .auth(token(2,{id:6,username:'admin'}),{type:'bearer'}).send(confirmBody).expect(201)).body.data;
  const [audit]=await db.query("SELECT user_name,after_value FROM sys_audit_log WHERE log_id=$1",[result.receiptId]);
  expect(audit).toMatchObject({user_name:'reviewer',after_value:{impersonatedBy:{id:6,username:'admin'}}});
  await request(app.getHttpServer()).put(`/api/crud/sys_audit_log/log_id/${result.receiptId}`).auth(token(6),{type:'bearer'}).send({action:'EDITED'}).expect(403);
  await request(app.getHttpServer()).delete(`/api/crud/sys_audit_log/log_id/${result.receiptId}`).auth(token(6),{type:'bearer'}).expect(403);
 });
 it('denies inconsistent legacy ownership even for the house’s authorized user',async()=>{
  await db.query("UPDATE brd_flocks SET breed_code=NULL,farm_code='B',company_code='CB',site_code='SB' WHERE flock_no='FA'");
  await api(2,'get',confirmRoute).expect(409);
  await api(2,'post',confirmRoute).send(confirmBody).expect(409);
  expect(await db.query("SELECT breed_code FROM brd_flocks WHERE flock_no='FA'")).toEqual([{breed_code:null}]);
 });
 it('rolls back the code assignment if the same transaction cannot persist an audit receipt',async()=>{
  await db.query("UPDATE brd_flocks SET breed_code=NULL WHERE flock_no='FA'");
  await db.query("ALTER TABLE sys_audit_log ADD CONSTRAINT fixture_reject_confirmation CHECK (action <> 'CONFIRM_BREED')");
  try {
   await api(2,'post',confirmRoute).send(confirmBody).expect(500);
   expect(await db.query("SELECT breed_code FROM brd_flocks WHERE flock_no='FA'")).toEqual([{breed_code:null}]);
  } finally {
   await db.query('ALTER TABLE sys_audit_log DROP CONSTRAINT fixture_reject_confirmation');
  }
 });
 it('keeps conflicting aliases and preexisting unavailable codes out of the one-time fill path',async()=>{
  await db.query("UPDATE brd_flocks SET breed_code=NULL,strain='approved breed',breed_type='another breed' WHERE flock_no='FA'");
  await api(2,'post',confirmRoute).send(confirmBody).expect(409);
  await db.query("UPDATE brd_flocks SET breed_code='RETIRED_BREED' WHERE flock_no='FA'");
  expect((await api(2,'get',confirmRoute).expect(200)).body.data.status).toBe('CATALOG_REVIEW');
  await api(2,'post',confirmRoute).send(confirmBody).expect(409);
  expect(await db.query("SELECT entity_id FROM sys_audit_log WHERE action='CONFIRM_BREED'")).toEqual([]);
 });
 it('rejects spoofed house/company/site, same-company foreign farm and unbound users at upload/create',async()=>{
  await upload(1,'HB','CB','SB').expect(400);await upload(1,'HA','CB','SA').expect(400);await upload(1,'HX','CA','SA2').expect(400);await upload(5).expect(400);
  const validEvidence=(await upload().expect(201)).body.fileId;
  for(const id of [4,7,5])await api(id,'post','/documents').send(payload({evidence:[validEvidence]})).expect(403);
  expect((await db.query('SELECT COUNT(*)::int AS n FROM brd_flock_documents'))[0].n).toBe(0);
  for(const id of [4,5,7])expect((await api(id,'get','/documents').expect(200)).body.data).toHaveLength(0);
 });
 it('retains controlled historical evidence upload for disabled masters without widening scope',async()=>{
  await db.query("UPDATE brd_houses SET status='INACTIVE' WHERE house_code='HA'");
  try {
   const file=await upload(1).expect(201);expect(file.body.fileId).toMatch(/^FILE-/);
   await db.query("UPDATE brd_farms SET status='INACTIVE' WHERE farm_code='A'");
   // Explicit farm grants retain their existing ACTIVE eligibility. A current
   // company grant can authorize controlled historical evidence for that company.
   scopeService.invalidate('1');await upload(1).expect(400);
   await db.query("INSERT INTO sys_user_orgs(user_id,org_id,data_scope_level,is_primary) VALUES(1,1,'COMPANY',true)");scopeService.invalidate('1');
   await upload(1).expect(201);
   for(const id of [4,5,7])await upload(id).expect(400);
   await upload(1,'HA','CB','SA').expect(400);
   await upload(1,'HA','CA','FORGED').expect(400);
  } finally {await db.query("DELETE FROM sys_user_orgs WHERE user_id=1 AND org_id=1;UPDATE brd_houses SET status='ACTIVE' WHERE house_code='HA';UPDATE brd_farms SET status='ACTIVE' WHERE farm_code='A'");scopeService.invalidate('1');}
 });
 it('rejects fake, pending, disabled, foreign-owner and other-uploader evidence',async()=>{
  const f=(await upload().expect(201)).body.fileId;
  await api(1,'post','/documents').send(payload({evidence:['FILE-forged']})).expect(400);
  for(const status of ['PENDING','DISABLED']){await db.query('UPDATE file_metadata SET status=$2 WHERE file_id=$1',[f,status]);await api(1,'post','/documents').send(payload({evidence:[f]})).expect(400);}
  await db.query("UPDATE file_metadata SET status='ACTIVE',uploaded_by='reviewer' WHERE file_id=$1",[f]);await api(1,'post','/documents').send(payload({evidence:[f]})).expect(400);
 });
 it('finds older pending documents after 550 drafts while preserving the legacy array and workbench scope',async()=>{
  const oldest='10000000-0000-0000-0000-000000000001';
  const approved='10000000-0000-0000-0000-000000000002';
  const own='10000000-0000-0000-0000-000000000003';
  await db.query(`INSERT INTO brd_flock_documents(id,source_key,content_hash,kind,company_code,farm_code,site_code,house_code,flock_no,business_date,payload,status,created_by,created_at)
    VALUES ($1,'oldest','hash','REPORT_CORRECTION','CA','A','SA','HA','FA','2026-11-10','{"evidence":["FILE-hidden"],"originalReport":{"notes":"detail only"}}','SUBMITTED','keeper','2026-11-10T01:00:00Z'),
      ($2,'approved','hash','REPORT_CORRECTION','CA','A','SA','HA','FA','2026-11-10','{}','APPROVED','keeper','2026-11-10T02:00:00Z'),
      ($3,'own','hash','REPORT_CORRECTION','CA','A','SA','HA','FA','2026-11-10','{}','SUBMITTED','reviewer','2026-11-10T03:00:00Z'),
      ('10000000-0000-0000-0000-000000000004','other-kind','hash','MORTALITY','CA','A','SA','HA','FA','2026-11-10','{}','SUBMITTED','reviewer','2026-11-10T04:00:00Z'),
      ('10000000-0000-0000-0000-000000000005','other-day','hash','REPORT_CORRECTION','CA','A','SA','HA','FA','2026-11-09','{}','SUBMITTED','reviewer','2026-11-10T04:00:00Z'),
      ('10000000-0000-0000-0000-000000000006','other-house','hash','CLOSE','CA','A2','SA2','HX','FX','2026-11-10','{}','SUBMITTED','keeper','2026-11-10T04:00:00Z');
    `,[oldest,approved,own]);
  await db.query(`INSERT INTO brd_flock_documents(id,source_key,content_hash,kind,company_code,farm_code,site_code,house_code,flock_no,business_date,payload,created_by,created_at)
    SELECT '20000000-0000-0000-0000-'||lpad(i::text,12,'0'),'draft-'||i,'hash','MORTALITY','CA','A','SA','HA','FA','2026-11-11','{}','keeper','2026-11-11T01:00:00Z'
    FROM generate_series(1,550) i`);
  const legacy=(await api(2,'get','/documents').expect(200)).body.data;
  expect(legacy).toHaveLength(500);
  expect(legacy.some((row:{id:string})=>row.id===oldest)).toBe(false);
  const pending=(await api(2,'get','/inbox').query({action:'approve',kinds:'REPORT_CORRECTION',houseCode:'HA',dateFrom:'2026-11-10',dateTo:'2026-11-10'}).expect(200)).body.data;
  expect(pending.nextCursor).toBeNull();
  expect(pending.items).toMatchObject([{id:oldest,nextAction:'approve'}]);
  expect(pending.items[0].payload).not.toHaveProperty('evidence');
  expect(pending.items[0].payload).not.toHaveProperty('originalReport');
  expect((await api(2,'get',`/documents/${oldest}`).expect(200)).body.data)
    .toMatchObject({allowedActions:['approve'],blockers:['FLOCK_EVIDENCE_UNAVAILABLE']});
  const workbench={review:'pending',houseCode:'HA',date:'2026-11-10'};
  const review=(await api(2,'get','/documents/search').query(workbench).expect(200)).body.data;
  expect(review.items.map((row:{id:string})=>row.id)).toEqual([own,approved,oldest]);
  expect((await api(4,'get','/documents/search').query(workbench).expect(200)).body.data.items).toEqual([]);
  expect((await api(2,'get',`/documents/${approved}`).expect(200)).body.data).toMatchObject({allowedActions:[],nextAction:'post'});
  expect((await api(2,'get',`/documents/${own}`).expect(200)).body.data).toMatchObject({allowedActions:[],blockers:['FLOCK_SELF_APPROVAL']});
 });
 it('paginates same-timestamp and same-millisecond documents without leaking sibling scope or action eligibility',async()=>{
  const ids=Array.from({length:11},(_,i)=>`30000000-0000-0000-0000-${String(i+1).padStart(12,'0')}`);
  await db.query(`INSERT INTO brd_flock_documents(id,source_key,content_hash,kind,company_code,farm_code,site_code,house_code,flock_no,business_date,payload,status,created_by,created_at)
    VALUES ($1,'same-ts-1','hash','MORTALITY','CA','A','SA','HA','FA','2026-11-10','{}','SUBMITTED','keeper','2026-11-11T01:00:00.123452Z'),
      ($2,'same-ts-2','hash','MORTALITY','CA','A','SA','HA','FA','2026-11-10','{}','SUBMITTED','keeper','2026-11-11T01:00:00.123453Z'),
      ($3,'high','hash','MORTALITY','CA','A','SA','HA','FA','2026-11-10','{}','SUBMITTED','keeper','2026-11-11T01:00:00.123453Z'),
      ($4,'sibling','hash','MORTALITY','CA','A2','SA2','HX','FX','2026-11-10','{}','SUBMITTED','keeper','2026-11-11T01:00:00.123454Z'),
      ($5,'transfer','hash','TRANSFER','CA','A','SA','HA','FA','2026-11-10','{"targetHouseCode":"HX"}','SUBMITTED','keeper','2026-11-11T01:00:00.123455Z'),
      ($6,'special','hash','ADJUST','CA','A','SA','HA','FA','2026-11-10','{}','SUBMITTED','keeper','2026-11-11T01:00:00.123456Z'),
      ($7,'post-current','hash','REPORT_CORRECTION','CA','A','SA','HA','FA','2026-11-10','{}','APPROVED','keeper','2026-11-11T01:00:00.123456Z'),
      ($8,'submit-foreign','hash','MORTALITY','CA','A','SA','HA','FA','2026-11-10','{}','DRAFT','reviewer','2026-11-11T01:00:00.123456Z'),
      ($9,'ordinary-post-after-transfer','hash','MORTALITY','CA','A','SA','HA','FA','2026-11-10','{"quantity":120,"expectedVersion":99}','APPROVED','keeper','2026-11-11T01:00:00.123457Z'),
      ($10,'admit-origin-post','hash','ADMIT','CA','A','SA','HA','F10','2026-11-10','{"sourceKind":"INTERNAL","sourceFarmCode":"A2"}','APPROVED','keeper','2026-11-11T01:00:00.123458Z'),
      ($11,'admit-origin-approve','hash','ADMIT','CA','A','SA','HA','F11','2026-11-10','{"sourceKind":"INTERNAL","sourceFarmCode":"A2"}','SUBMITTED','keeper','2026-11-11T01:00:00.123459Z')`,ids);
  await db.query(`INSERT INTO brd_flock_balances(flock_no,company_code,farm_code,site_code,house_code,quantity,baseline_on,last_business_date)
    VALUES('FA','CA','A2','SA2','HX',100,'2026-11-10','2026-11-10')`);
  const filters={kind:'MORTALITY',status:'SUBMITTED',houseCode:'HA',limit:1};
  const getPage=async(cursor?:string)=>(await api(2,'get','/documents/search').query({...filters,...(cursor?{cursor}:{})}).expect(200)).body.data;
  const first=await getPage();
  const second=await getPage(first.nextCursor);
  const third=await getPage(second.nextCursor);
  expect([first,second,third].map(page=>page.items[0].id)).toEqual([ids[2],ids[1],ids[0]]);
  expect(third.nextCursor).toBeNull();
  await api(2,'get','/documents/search').query({...filters,houseCode:'HX',cursor:first.nextCursor}).expect(400);
  await api(2,'get','/documents/search').query({id:'partial'}).expect(400);
  const sourceView=await api(2,'get','/documents/search').query({id:ids[4],targetHouseCode:'HX'}).expect(200);
  expect(sourceView.body.data.items).toMatchObject([{id:ids[4],payload:{targetHouseCode:'HX'}}]);
  expect((await api(4,'get','/documents/search').query({id:ids[4],targetHouseCode:'HX'}).expect(200)).body.data.items).toEqual([]);
  await api(4,'get',`/documents/${ids[4]}`).expect(403);
  expect((await api(2,'get','/inbox').query({action:'approve'}).expect(200)).body.data.items.map((row:{id:string})=>row.id)).toEqual([ids[10],ids[2],ids[1],ids[0]]);
  expect((await api(3,'get','/inbox').query({action:'post',kind:'ADMIT'}).expect(200)).body.data.items).toEqual([]);
  expect((await api(6,'get','/inbox').query({action:'post',kind:'ADMIT'}).expect(200)).body.data.items).toMatchObject([{id:ids[9],nextAction:'post'}]);
  expect((await api(3,'get',`/documents/${ids[9]}`).expect(200)).body.data).toMatchObject({allowedActions:[],blockers:['FLOCK_REQUIRED_HOUSE_SCOPE']});
  expect((await api(2,'get','/inbox').query({action:'approve',mine:true}).expect(200)).body.data.items).toEqual([]);
  expect((await api(3,'get','/inbox').query({action:'post',kind:'REPORT_CORRECTION'}).expect(200)).body.data.items).toEqual([]);
  const outsideBalance=(await api(3,'get','/inbox').query({action:'post',kind:'MORTALITY'}).expect(200)).body.data.items;
  expect(outsideBalance).toMatchObject([{id:ids[8],blockers:['FLOCK_OWNERSHIP_CHANGED']}]);
  expect((await api(3,'get',`/documents/${ids[8]}`).expect(200)).body.data).toMatchObject({blockers:['FLOCK_OWNERSHIP_CHANGED']});
  await db.query("UPDATE brd_flock_balances SET quantity=150,version=99,closed_on=NULL WHERE flock_no='FA'");
  expect((await api(3,'get',`/documents/${ids[8]}`).expect(200)).body.data).toMatchObject({blockers:['FLOCK_OWNERSHIP_CHANGED']});
  expect((await api(3,'get',`/documents/${ids[6]}`).expect(200)).body.data).toMatchObject({allowedActions:[],blockers:['FLOCK_REQUIRED_HOUSE_SCOPE']});
  expect((await api(1,'get','/inbox').query({action:'submit'}).expect(200)).body.data.items).toMatchObject([{id:ids[7]}]);
  expect((await api(5,'get','/inbox').expect(200)).body.data.items).toEqual([]);
 });
 it('looks up a report beyond the legacy window and binds checksums to the exact historical occupancy and shift',async()=>{
  const oa='40000000-0000-0000-0000-000000000001';
  const ox='40000000-0000-0000-0000-000000000002';
  const open='40000000-0000-0000-0000-000000000003';
  await db.query(`INSERT INTO brd_flock_documents(id,source_key,content_hash,kind,company_code,farm_code,site_code,house_code,flock_no,business_date,payload,status,created_by)
    VALUES($1,'opening','hash','BASELINE','CA','A','SA','HA','FA','2025-01-01','{}','POSTED','keeper')`,[open]);
  const transfer='40000000-0000-0000-0000-000000000005';
  await db.query(`INSERT INTO brd_flock_documents(id,source_key,content_hash,kind,company_code,farm_code,site_code,house_code,flock_no,business_date,payload,status,created_by)
    VALUES($1,'transfer','hash','TRANSFER','CA','A','SA','HA','FA','2026-11-10','{"targetHouseCode":"HX"}','POSTED','keeper')`,[transfer]);
  await db.query(`INSERT INTO brd_flock_occupancies(id,flock_no,house_code,company_code,farm_code,site_code,began_on,ended_on,opened_document_id,capacity_snapshot)
    VALUES($1,'FA','HA','CA','A','SA','2025-01-01','2026-11-10',$3,200),($2,'FA','HX','CA','A2','SA2','2026-11-10',NULL,$4,200)`,[oa,ox,open,transfer]);
  const [old]=await db.query(`INSERT INTO brd_daily_logs(flock_no,house_code,log_date,shift,occupancy_id)
    VALUES('FA','HA','2025-01-01','EARLY',$1) RETURNING id`,[oa]);
  await db.query(`INSERT INTO brd_daily_logs(flock_no,house_code,log_date,shift,occupancy_id)
    SELECT 'FA','HA','2025-01-01'::date+i,'DAILY',$1 FROM generate_series(1,505) i`,[oa]);
  await db.query(`INSERT INTO brd_daily_logs(flock_no,house_code,log_date,shift,occupancy_id)
    VALUES('FA','HA','2025-01-01','LATE',$1),('FA','HX','2026-11-11','DAILY',NULL)`,[oa]);
  const legacy=(await api(1,'get','/reports').expect(200)).body.data;
  expect(legacy).toHaveLength(500);
  expect(legacy.some((row:{id:number})=>row.id===old.id)).toBe(false);
  const exact={houseCode:'HA',date:'2025-01-01',flockNo:'FA',shift:'EARLY',occupancyId:oa,id:old.id};
  const result=(await api(1,'get','/reports/search').query(exact).expect(200)).body.data;
  expect(result).toMatchObject({nextCursor:null,hasHouseDayReports:true,items:[{id:old.id,shift:'EARLY',occupancy_id:oa,report_hash:expect.stringMatching(/^[a-f0-9]{64}$/)}]});
  const daily={houseCode:'HA',date:'2025-01-01',limit:1};
  const page=(await api(1,'get','/reports/search').query(daily).expect(200)).body.data;
  expect(page.items[0].shift).toBe('LATE');
  expect((await api(1,'get','/reports/search').query({...daily,cursor:page.nextCursor}).expect(200)).body.data.items).toEqual(result.items);
  expect((await api(4,'get','/reports/search').query(exact).expect(200)).body.data).toEqual({items:[],nextCursor:null});
  expect((await api(4,'get','/reports/search').query({houseCode:'HX',date:'2026-11-11'}).expect(200)).body.data).toEqual({items:[],nextCursor:null,hasHouseDayReports:true});
  expect((await api(1,'get','/occupancies/search').query({flockNo:'FA',date:'2026-11-09'}).expect(200)).body.data.items).toMatchObject([{occupancy_id:oa}]);
  expect((await api(1,'get','/occupancies/search').query({flockNo:'FA',date:'2026-11-10'}).expect(200)).body.data.items).toEqual([]);
  expect((await api(4,'get','/occupancies/search').query({id:ox,date:'2026-11-10'}).expect(200)).body.data.items).toMatchObject([{occupancy_id:ox}]);
  const held='40000000-0000-0000-0000-000000000004';
  expect((await api(4,'get',`/occupancies/${ox}/close-preview`).query({businessDate:'2026-11-11'}).expect(200)).body.data)
    .toMatchObject({quantity:null,balanceVersion:null,createBlockers:['FLOCK_BASELINE_REQUIRED'],postCheck:{status:'pending',reasons:[]}});
  await db.query(`INSERT INTO brd_flock_balances(flock_no,company_code,farm_code,site_code,house_code,quantity,baseline_on,last_business_date)
    VALUES('FA','CA','A2','SA2','HX',10,'2025-01-01','2026-11-10')`);
  await db.query(`INSERT INTO brd_flock_held_balances(id,flock_no,company_code,farm_code,house_code,position_code,quantity,document_id)
    VALUES($1,'FA','CA','A','HA','fixture-position',10,$2)`,[held,open]);
  await db.query("UPDATE brd_flocks SET house_code='HX',farm_code='A2',site_code='SA2' WHERE flock_no='FA'");
  await db.query("INSERT INTO brd_flock_house_states(house_code,state,document_id) VALUES('HX','OCCUPIED',$1)",[transfer]);
  const closeFromOldHouse=()=>api(1,'get',`/occupancies/${oa}/close-preview`).query({businessDate:'2026-11-09'}).expect(200);
  expect((await closeFromOldHouse()).body.data).toMatchObject({quantity:null,balanceVersion:null,createBlockers:['FLOCK_OWNERSHIP_CHANGED'],postCheck:{status:'pending',reasons:[]}});
  expect((await api(4,'get',`/occupancies/${ox}/close-preview`).query({businessDate:'2026-11-11'}).expect(200)).body.data)
    .toMatchObject({quantity:10,balanceVersion:0,createBlockers:['FLOCK_CLOSE_NONZERO_BALANCE'],postCheck:{status:'pending',reasons:[]}});
  await db.query("UPDATE brd_flock_balances SET quantity=0,closed_on='2026-11-11' WHERE flock_no='FA'");
  expect((await closeFromOldHouse()).body.data).toMatchObject({quantity:null,balanceVersion:null,createBlockers:['FLOCK_OWNERSHIP_CHANGED'],postCheck:{status:'pending',reasons:[]}});
  const delivery=`/held/${held}/delivery-blockers`;
  expect((await api(1,'get',delivery).query({businessDate:'2026-11-11'}).expect(200)).body.data)
    .toEqual({blocked:true,reason:'FLOCK_REQUIRED_HOUSE_SCOPE'});
  expect((await api(1,'get',delivery).query({businessDate:'2026-11-11',currencyCode:'LAK'}).expect(200)).body.data)
    .toEqual({blocked:true,reason:'FLOCK_REQUIRED_HOUSE_SCOPE'});
  await api(4,'get',delivery).query({businessDate:'2026-11-11',currencyCode:'LAK'}).expect(404);
 });
});
