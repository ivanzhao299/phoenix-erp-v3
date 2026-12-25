import { installSyntheticFarmNames } from '../../farm/synthetic-names.fixture';
import { seedSyntheticDomain } from './production-domain.pg-fixture';
import { EggInventoryDaily1796130000000 } from '../../../database/migrations/1796130000000-EggInventoryDaily';
import { WarehouseDailyCloseCapture1795658600000 } from '../../../database/migrations/1795658600000-WarehouseDailyCloseCapture';
import { ProductionFinanceReview1795400200000 } from '../../../database/migrations/1795400200000-ProductionFinanceReview';
import { ProductionCutoverEvidenceBarriers1795025712607 } from '../../../database/migrations/1795025712607-ProductionCutoverEvidenceBarriers';
import { OfficialRawCollectionReceipts1795005390930 } from '../../../database/migrations/1795005390930-OfficialRawCollectionReceipts';
import { OfficialInventoryConversions1795011331222 } from '../../../database/migrations/1795011331222-OfficialInventoryConversions';
import { AddWmsDefectDisposition1794405000000 } from '../../../database/migrations/1794405000000-AddWmsDefectDisposition';
import { installManagedSalesFixture } from './production-managed-sales.pg-fixture';
import { TransferCostEvidence1795658700000 } from '../../../database/migrations/1795658700000-TransferCostEvidence';
import { AlignWmsTransactionForms1787731200000 } from '../../../database/migrations/1787731200000-AlignWmsTransactionForms';
import { UpgradeWmsTransferLifecycle1787965200000 } from '../../../database/migrations/1787965200000-UpgradeWmsTransferLifecycle';
import { ProductionDocumentContinuations1795400100000 } from '../../../database/migrations/1795400100000-ProductionDocumentContinuations';
import { installEmptyCutoverClosureFixture } from './production-cutover-closure.pg-fixture';
import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import { installProductionInboundFixture } from './production-inbound.pg-fixture';

// Shared by HTTP integration tests and the local business trial. Only use on a new, owned schema.
export async function installInboundHttpSchema(db: DataSource) {
    await installProductionInboundFixture(db,['GRADE_0','GRADE_1','GRADE_2','GRADE_3','GRADE_4','GRADE_5','DIRTY','BROKEN']);
    await db.query(`ALTER TABLE sys_organizations ADD COLUMN id bigserial UNIQUE,ADD COLUMN org_name text,ADD COLUMN level int DEFAULT 2,
        ADD COLUMN project_code text,ADD COLUMN warehouse_code text,ADD COLUMN parent_id bigint,ADD COLUMN site_code text,ADD COLUMN sort_order int DEFAULT 0;
      CREATE TABLE sys_user_orgs(id bigserial PRIMARY KEY,user_id bigint,org_id bigint,is_primary boolean DEFAULT true,data_scope_level text,is_manager boolean DEFAULT false);
      CREATE TABLE sys_role(role_code text PRIMARY KEY,status text,role_id bigserial UNIQUE);
      CREATE TABLE sys_user_role(user_id bigint,role_id bigint,is_visible boolean);
      CREATE TABLE sys_data_scopes(id bigserial PRIMARY KEY,role_code text,module_code text,scope_type text,enabled boolean,created_at timestamptz DEFAULT now());
      CREATE TABLE sys_user_project_scopes(id bigserial PRIMARY KEY,user_id bigint,project_code text,created_at timestamptz);
      CREATE TABLE sys_user_warehouse_scopes(id bigserial PRIMARY KEY,user_id bigint,warehouse_code text,created_at timestamptz);
      CREATE TABLE sys_user_farm_scopes(id bigserial PRIMARY KEY,user_id bigint,farm_code text,created_at timestamptz);
      CREATE TABLE sys_menu(menu_code text PRIMARY KEY,menu_name_zh text,menu_name_lo text,domain text,sort_order int,route text);
      CREATE TABLE sys_user(user_id int PRIMARY KEY,username text,status int DEFAULT 1,role_code text);
      -- The HTTP denial test observes zero writes. The admission PG suite separately
      -- installs and exercises the full receipt migration, privilege model and triggers.
      CREATE TABLE production_cutover_state_receipts(intent_key uuid PRIMARY KEY,manifest_id uuid NOT NULL,
        request_hash text NOT NULL,receipt jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT clock_timestamp());
      CREATE TABLE fixture_permissions(role_code text,permission text);
      INSERT INTO sys_user VALUES(1,'maker',1,'MAKER'),(2,'reviewer',1,'REVIEWER'),(3,'receiver',1,'RECEIVER'),
        (4,'view_only',1,'VIEWER'),(5,'unbound_all',1,'MAKER'),(6,'foreign',1,'MAKER'),(7,'wrong_warehouse',1,'MAKER'),(8,'create_only',1,'CREATOR'),(9,'farm_reporter',1,'FARM_REPORTER'),(10,'farm_only',1,'FARM_REPORTER'),(11,'finance_only',1,'FINANCE_ONLY'),(12,'analyst_a',1,'ANALYST'),(13,'analyst_b',1,'ANALYST'),(14,'analyst_warehouse',1,'ANALYST'),(15,'cross_company_operator',1,'MAKER'),(16,'company_b_reviewer',1,'REVIEWER'),(17,'finance_a',1,'FIN_SIGN'),(18,'finance_b',1,'FIN_SIGN'),(19,'finance_wh2',1,'FIN_SIGN'),(20,'finance_view',1,'FIN_VIEW'),(21,'menu_operator',1,'MENU_OPERATOR');
      INSERT INTO sys_role(role_code,status) SELECT DISTINCT role_code,'ACTIVE' FROM sys_user;
      INSERT INTO fixture_permissions VALUES('MAKER','MENU_PROD_INBOUND:V,C,E'),('MAKER','MENU_INV_SOURCE_MODE:V'),('REVIEWER','MENU_PROD_INBOUND:V,E,A'),
        ('REVIEWER','MENU_FIN2_AR_LEDGER:V,E,A'),('RECEIVER','MENU_PROD_INBOUND:V,E'),('VIEWER','MENU_PROD_INBOUND:V'),('CREATOR','MENU_PROD_INBOUND:V,C'),('FARM_REPORTER','MENU_FARM_DAILY:V,E'),('FINANCE_ONLY','MENU_FIN2_AR_LEDGER:E'),('ANALYST','MENU_ANALYTICS:V');
      INSERT INTO fixture_permissions VALUES('MENU_OPERATOR','MENU_SETTINGS_MENU_REGISTRY:E'),('FIN_SIGN','MENU_PROD_FIN_REVIEW:E'),('FIN_VIEW','MENU_PROD_FIN_REVIEW:V'),('MAKER','MENU_SALES2_RETURN:V,C,E'),('RECEIVER','MENU_SALES2_RETURN:V,E'),('VIEWER','MENU_SALES2_RETURN:V');
      INSERT INTO sys_menu VALUES('MENU_SETTINGS_MENU_REGISTRY'),('MENU_INV_SOURCE_MODE'),('MENU_SALES2_RETURN'),('MENU_PROD_INBOUND'),('MENU_PRC2_ORDER'),('MENU_FIN2_AR_LEDGER'),('MENU_FARM_DAILY'),('MENU_DASHBOARD'),('MENU_ANALYTICS');
      INSERT INTO sys_data_scopes(role_code,module_code,scope_type,enabled) VALUES ('ANALYST','MENU_ANALYTICS','COMPANY',true);
      INSERT INTO sys_user_orgs(user_id,org_id,data_scope_level) SELECT u.user_id,o.id,'COMPANY' FROM sys_user u JOIN sys_organizations o
        ON o.org_code=CASE WHEN u.user_id IN (6,13,16,18) THEN 'COMP-B' ELSE 'COMP-A' END WHERE u.user_id IN (1,2,3,4,6,8,9,11,12,13,14,15,16,17,18,20);
      INSERT INTO sys_user_orgs(user_id,org_id,data_scope_level) SELECT 15,id,'COMPANY' FROM sys_organizations WHERE org_code='COMP-B';
      INSERT INTO sys_user_farm_scopes(user_id,farm_code) VALUES(10,'FARM-A');
      INSERT INTO sys_organizations(org_code,org_name,org_type,company_code,status,warehouse_code,parent_id)
        SELECT 'SITE-A','Restricted site','SITE','COMP-A','ACTIVE',NULL,id FROM sys_organizations WHERE org_code='COMP-A';
      INSERT INTO sys_user_orgs(user_id,org_id,data_scope_level) SELECT 7,id,'SELF' FROM sys_organizations WHERE org_code='SITE-A';
      INSERT INTO sys_user_warehouse_scopes(user_id,warehouse_code) VALUES(7,'WH-A2'),(14,'WH-A2'),(19,'WH-A2');
      INSERT INTO sys_user_orgs(user_id,org_id,data_scope_level) SELECT 19,id,'SELF' FROM sys_organizations WHERE org_code='SITE-A';
      INSERT INTO sys_user_orgs(user_id,org_id,data_scope_level) SELECT 14,id,'SELF' FROM sys_organizations WHERE org_code='SITE-A';
      ALTER TABLE file_metadata ADD COLUMN id bigserial UNIQUE,ADD COLUMN original_name text,ADD COLUMN stored_name text,ADD COLUMN storage_path text,
        ADD COLUMN size_bytes bigint,ADD COLUMN checksum text,ADD COLUMN created_at timestamptz DEFAULT now(),ADD COLUMN updated_at timestamptz DEFAULT now();
      ALTER TABLE product_grades ADD COLUMN grade_name text,ADD COLUMN stock_managed boolean DEFAULT true,ADD COLUMN sale_enabled boolean DEFAULT true,
        ADD COLUMN default_stock_status text DEFAULT 'AVAILABLE';
      UPDATE product_grades SET grade_name=grade_code;
      CREATE TABLE inv_source_mode(scope_level text,scope_code text,mode text);
      INSERT INTO inv_source_mode VALUES('GROUP','ALL','TEMP_PRODUCTION_INBOUND');
      CREATE TABLE brd_medication_records(flock_no text,status text,start_date date,withdraw_until date,end_date date);
      ALTER TABLE brd_flocks ADD COLUMN IF NOT EXISTS current_lay_rate numeric;
      ALTER TABLE brd_daily_logs ADD COLUMN IF NOT EXISTS dirty_eggs int,ADD COLUMN IF NOT EXISTS broken_eggs int;
      INSERT INTO sys_menu VALUES('MENU_FARM_DATA');
      INSERT INTO fixture_permissions VALUES('MAKER','MENU_FARM_DATA:V'),('MAKER','MENU_FLOCK_CREATE:E'),
        ('MAKER','MENU_FLOCK_POST:E'),('MAKER','MENU_FLOCK_CLOSE:A'),('REVIEWER','MENU_FARM_DATA:V'),
        ('REVIEWER','MENU_FLOCK_APPROVE:A'),('REVIEWER','MENU_FLOCK_CLOSE:A'),('MAKER','MENU_FLOCK_CLEAN:A'),('REVIEWER','MENU_FLOCK_CLEAN:A');
      INSERT INTO file_metadata(file_id,status,visibility,mime_type,module_code,owner_type,owner_id,company_code,store_code,uploaded_by)
        VALUES('FILE-close','ACTIVE','PROTECTED','application/pdf','FLOCK_LIFECYCLE','HOUSE','HOUSE-A','COMP-A','SITE-A','maker'),
          ('FILE-close-A2','ACTIVE','PROTECTED','application/pdf','FLOCK_LIFECYCLE','HOUSE','HOUSE-A2','COMP-A','SITE-A','maker');`);
    await db.query(`ALTER TABLE pkg_source_batches ADD COLUMN batch_code text,ADD COLUMN source_inbound_no text,ADD COLUMN shift_id int,
      ADD COLUMN total_qty int,ADD COLUMN dirty_qty int DEFAULT 0,ADD COLUMN cracked_qty int DEFAULT 0,ADD COLUMN batch_status text;
      CREATE TABLE pkg_work_shifts(id int PRIMARY KEY,site_id text,production_date date,is_test boolean);`);
    const rawMigration=db.createQueryRunner();await rawMigration.connect();
    try{await new OfficialRawCollectionReceipts1795005390930().up(rawMigration);}finally{await rawMigration.release();}
    await installEmptyCutoverClosureFixture(db);
    const continuation = db.createQueryRunner();
    try { await new ProductionDocumentContinuations1795400100000().up(continuation); }
    finally { await continuation.release(); }
    await db.query('ALTER TABLE brd_vaccinations ADD COLUMN flock_no text,ADD COLUMN status text,ADD COLUMN actual_date date');
    // Replace only the empty closure contracts with the real owned transfer schema for actual handovers.
    await db.query('DROP TABLE wms_transfer_items;DROP TABLE wms_transfer');
    const transfers=db.createQueryRunner();await transfers.connect();
    try{await new AlignWmsTransactionForms1787731200000().up(transfers);await new UpgradeWmsTransferLifecycle1787965200000().up(transfers);await new TransferCostEvidence1795658700000().up(transfers);}finally{await transfers.release();}
    await db.query(`ALTER TABLE sal_sales_orders ADD COLUMN company_code text,ADD COLUMN currency_code text,ADD COLUMN total_amount numeric,
        ADD COLUMN customer_code text,ADD COLUMN created_at timestamptz DEFAULT now(),ADD COLUMN project_code text,
        ADD COLUMN warehouse_governance_pending boolean NOT NULL DEFAULT false;
      ALTER TABLE sal_order_items ADD COLUMN qty numeric,ADD COLUMN amount numeric,ADD COLUMN quantity_snapshot jsonb,ADD COLUMN allocated_qty numeric;
      CREATE TABLE fin_cash_accounts(company_code text,current_balance numeric,status text);
      CREATE TABLE fin_ar_invoices(company_code text,balance_amount_original numeric,collection_status text);
      CREATE TABLE fin_ap_invoices(company_code text,balance_amount_original numeric,payment_status text);
      CREATE TABLE fin_shareholder_contributions(company_code text,amount_original numeric,status text);
      CREATE TABLE fin_expense_requests(company_code text,amount_original numeric,status text,currency_code text,expense_date date,project_code text);
      CREATE TABLE prc2_purchase_orders(id bigint PRIMARY KEY,company_code text,currency_code text);
      CREATE TABLE prc2_order_items(id bigint PRIMARY KEY,po_id bigint,unit_price numeric,item_code text,unit text);
      CREATE TABLE prc2_receipts(id bigint PRIMARY KEY,receipt_no text,company_code text,warehouse_code text,status text,po_id bigint);
      CREATE TABLE prc2_receipt_items(id bigint PRIMARY KEY,receipt_id bigint,item_code text,actual_qty numeric,unit text,po_item_id bigint);`);
    await installManagedSalesFixture(db);
    await db.query('DROP TABLE wms_defect_dispositions');
    const conversionMigration=db.createQueryRunner();await conversionMigration.connect();
    try{await new AddWmsDefectDisposition1794405000000().up(conversionMigration);await new OfficialInventoryConversions1795011331222().up(conversionMigration);await new ProductionCutoverEvidenceBarriers1795025712607().up(conversionMigration);await conversionMigration.startTransaction();
      const financeMigration=new ProductionFinanceReview1795400200000();
      await financeMigration.up(conversionMigration);await financeMigration.down(conversionMigration);await financeMigration.up(conversionMigration);
      await conversionMigration.commitTransaction();}
    finally{await conversionMigration.release();}
    await db.query(`ALTER TABLE wms_locations ADD COLUMN IF NOT EXISTS zone_code text;
      CREATE TABLE IF NOT EXISTS wms_zones(warehouse_code text,zone_code text,status text);
      INSERT INTO wms_zones SELECT 'WH-A','ZONE-A','ACTIVE' WHERE NOT EXISTS(SELECT 1 FROM wms_zones WHERE zone_code='ZONE-A');
      UPDATE wms_locations SET zone_code='ZONE-A' WHERE warehouse_code='WH-A';`);
}

export async function installDailyCapture(db: DataSource) {
    await installSyntheticFarmNames(db);
    await db.query(`
      ALTER TABLE brd_houses ADD COLUMN IF NOT EXISTS house_name text;
      ALTER TABLE inv_ledger ADD COLUMN IF NOT EXISTS customer_no text, ADD COLUMN IF NOT EXISTS house_code text;
      ALTER TABLE product_grades ADD COLUMN IF NOT EXISTS grade_name_en text, ADD COLUMN IF NOT EXISTS grade_name_lo text;
      ALTER TABLE sys_user ADD COLUMN IF NOT EXISTS real_name text;
      ALTER TABLE wms_warehouses ADD COLUMN IF NOT EXISTS warehouse_name text, ADD COLUMN IF NOT EXISTS warehouse_name_zh text,
        ADD COLUMN IF NOT EXISTS warehouse_name_en text, ADD COLUMN IF NOT EXISTS warehouse_name_lo text;
      ALTER TABLE product_skus ADD COLUMN IF NOT EXISTS sku_name text, ADD COLUMN IF NOT EXISTS sku_name_en text, ADD COLUMN IF NOT EXISTS sku_name_lo text;
      ALTER TABLE mst_products ADD COLUMN IF NOT EXISTS product_name text, ADD COLUMN IF NOT EXISTS product_name_zh text,
        ADD COLUMN IF NOT EXISTS product_name_en text, ADD COLUMN IF NOT EXISTS product_name_lo text;
      ALTER TABLE wms_locations ADD COLUMN IF NOT EXISTS location_name text;
      CREATE TABLE IF NOT EXISTS mst_materials(material_code text PRIMARY KEY);
      ALTER TABLE mst_materials ADD COLUMN IF NOT EXISTS material_name text, ADD COLUMN IF NOT EXISTS material_name_en text, ADD COLUMN IF NOT EXISTS material_name_lo text;
      CREATE TABLE IF NOT EXISTS mst_stores(store_code text PRIMARY KEY);
      ALTER TABLE mst_stores ADD COLUMN IF NOT EXISTS store_name text, ADD COLUMN IF NOT EXISTS store_name_en text, ADD COLUMN IF NOT EXISTS store_name_lo text;
      CREATE TABLE IF NOT EXISTS wms_outbound(outbound_no text);
      CREATE TABLE IF NOT EXISTS wms_outbound_items(outbound_no text);
      ALTER TABLE wms_outbound ADD COLUMN IF NOT EXISTS batch_no text, ADD COLUMN IF NOT EXISTS warehouse_code text, ADD COLUMN IF NOT EXISTS outbound_no text, ADD COLUMN IF NOT EXISTS status text;
      ALTER TABLE wms_outbound_items ADD COLUMN IF NOT EXISTS batch_no text, ADD COLUMN IF NOT EXISTS outbound_no text;
      ALTER TABLE production_batch_qualifications ADD COLUMN IF NOT EXISTS processing_stage text;
      ALTER TABLE wms_transfer_items ADD COLUMN IF NOT EXISTS damaged_batch_no text;
      CREATE TABLE IF NOT EXISTS production_batch_raw_roots(batch_no text);
      CREATE TABLE IF NOT EXISTS production_conversion_return_receipts(batch_no text,source_batch_no text);
      CREATE TABLE IF NOT EXISTS store_sale_allocations(id bigint,batch_no text,sale_id bigint,returned_qty numeric);
      CREATE TABLE IF NOT EXISTS sal_store_sales(id bigint,sale_no text);
      CREATE TABLE IF NOT EXISTS sal_return_items(id bigint,return_order_id bigint,sales_order_item_id bigint);
      CREATE TABLE IF NOT EXISTS sal_return_orders(id bigint,return_no text);
      CREATE TABLE IF NOT EXISTS sal_order_item_batch_allocations(batch_no text,sales_order_item_id bigint,outbound_qty numeric);
      CREATE TABLE IF NOT EXISTS md_egg_source_changes(new_profile_code text,company_code text,house_code text,state text,approval jsonb);
    `);
    const reportMigration = db.createQueryRunner();
    try {
      await reportMigration.startTransaction();
      await new WarehouseDailyCloseCapture1795658600000().up(reportMigration);
      await new EggInventoryDaily1796130000000().up(reportMigration);
      await reportMigration.commitTransaction();
    } finally {
      if (reportMigration.isTransactionActive) await reportMigration.rollbackTransaction();
      await reportMigration.release();
    }
  }

export async function openSyntheticHouse(db: DataSource, pilot: boolean, baseline='2026-11-17') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(baseline)) throw new Error('Invalid synthetic baseline');
    await db.query(`
      INSERT INTO brd_flock_documents(id,source_key,content_hash,kind,company_code,farm_code,site_code,house_code,flock_no,business_date,payload,status,created_by)
        VALUES('HTTP-BASELINE','HTTP-SYNTHETIC-COUNT',repeat('b',64),'BASELINE','COMP-A','FARM-A','SITE-A','HOUSE-A','FLOCK-A','${baseline}','{}','POSTED','fixture');
      INSERT INTO brd_flock_occupancies(id,flock_no,house_code,company_code,farm_code,site_code,began_on,capacity_snapshot,opened_document_id)
        VALUES('HTTP-OCC','FLOCK-A','HOUSE-A','COMP-A','FARM-A','SITE-A','${baseline}',5000,'HTTP-BASELINE');
      INSERT INTO brd_flock_events(id,document_id,line_no,flock_no,occupancy_id,company_code,farm_code,site_code,house_code,business_date,kind,quantity_delta,actor,approved_by)
        VALUES('HTTP-BASELINE-EVENT','HTTP-BASELINE',1,'FLOCK-A','HTTP-OCC','COMP-A','FARM-A','SITE-A','HOUSE-A','${baseline}','BASELINE',1000,'fixture','fixture-reviewer');
      INSERT INTO brd_flock_balances(flock_no,company_code,farm_code,site_code,house_code,quantity,baseline_on,last_business_date)
        VALUES('FLOCK-A','COMP-A','FARM-A','SITE-A','HOUSE-A',1000,'${baseline}','${baseline}');
      INSERT INTO brd_flock_daily_balances VALUES('FLOCK-A','${baseline}',0,1000,0,0);
      INSERT INTO brd_flock_house_states(house_code,state,document_id,last_occupied_on) VALUES('HOUSE-A','OCCUPIED','HTTP-BASELINE','${baseline}');
      INSERT INTO production_cutover_scopes(id,company_code,house_code,version,first_production_date,state,warehouse_code,flock_id,source_profile_code,manifest_sha256,evidence,confirmed_by)
        VALUES('30000000-0000-0000-0000-000000000001','COMP-A','HOUSE-A',1,'${baseline}','DRAFT','WH-A','FLOCK-A','PROFILE-A',repeat('c',64),'{"synthetic":true}','fixture');
      ${pilot?'':`INSERT INTO production_inventory_domains VALUES('30000000-0000-0000-0000-000000000001','COMP-A','WH-A','PRD-EGG-RAW');
      UPDATE production_cutover_scopes SET state='FENCED';UPDATE production_cutover_scopes SET state='ACTIVE',activated_at=now();`}
      UPDATE product_skus SET status='ACTIVE';UPDATE file_metadata SET status='ACTIVE';UPDATE sys_user SET status=1;`);
    await db.query(`UPDATE md_egg_source_profiles SET product_mode='VARIANT',variety_code='EGG_RED' WHERE profile_code='PROFILE-A';
      UPDATE md_egg_source_profiles SET product_mode='STANDARD',variety_code=NULL WHERE profile_code='PROFILE-A2'`);
    if (pilot) {
      await db.query('ALTER TABLE production_opening_receipts ADD COLUMN IF NOT EXISTS cutover_manifest_id uuid UNIQUE REFERENCES production_cutover_manifests(id)');
      await seedSyntheticDomain(db,randomUUID(),'WH-A',[],undefined,'30000000-0000-0000-0000-000000000001');
    }
}
