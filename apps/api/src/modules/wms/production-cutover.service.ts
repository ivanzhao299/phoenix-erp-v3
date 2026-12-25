import { checkReservedHouse, checkOpening, firstSiteHouse, requireFirstSiteHouse } from './first-site-policy';
import { sourceDate, sourceText } from '../product-master/services/egg-source-change-policy';
import { CutoverExtension, normalizeCutoverExtension, verifyCutoverExtension } from './production-cutover-extension';
import { assertCutoverEvidenceScope, FINANCE_PROOF_PREFIX, FINANCE_REVIEW, financeSigningMenu, requireReviewFile } from './production-finance-review';
import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { DataSource, EntityManager, QueryFailedError } from 'typeorm';
import { InjectDataSource } from '@nestjs/typeorm';
import { FileAccessService } from '../file/file-access.service';
import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
import { hasPerm, PermCode } from '../../auth/permissions.util';
import { DataScopeContext, DataScopeService } from '../org/services/data-scope.service';
import { OrgOwnershipService } from '../org/services/org-ownership.service';
import { assertOfficialInventoryBatches } from './official-inventory';
import { cutoverEvidenceHash, CutoverEvidenceBoundary, inspectProductionCutoverEvidence, readProductionCutoverEvidence } from './production-cutover-evidence';
import { CUTOVER_PROVENANCE_SIGNER, CutoverProvenanceSigner } from './cutover-cross-company-proof';
import { openingCostDecimal } from './opening-cost-decimal';

import { previewCutoverState, changeCutoverState, changeLockedPilotHouseState, lockCutoverHouse } from './production-cutover-state';
import { BackgroundTaskService } from '../background-control/background-task.service';
import { BACKGROUND_EXECUTION_KEY, BACKGROUND_NAMESPACE, BackgroundAdmissionDeniedError } from '../background-control/background-control.types';
import { CutoverStateDto } from './production-cutover.dto';

export interface CutoverCountLine {
  skuCode:string;productCode:string;gradeCode:string;specCode:string;locationCode:string;quantity:number;
  stockStatus:string;productionDate:string|null;expireDate:string|null;costStatus:'UNKNOWN'|'CONFIRMED';
  unitCost:number|string|null;qualityConfirmed:boolean;
}
export interface CutoverPreparation {
  boundary:CutoverEvidenceBoundary;intentKey:string;postingDate:string;evidenceFileIds:string[];
  extension?:CutoverExtension;
  physicalTotals:Array<{productCode:string;quantity:number}>;openingLines:CutoverCountLine[];
  rawCounts?:Array<{rawSegmentId:string;quantity:number;evidenceFileId:string;reason:string}>;
  decisions:Array<{batchNo:string;disposition:'ARCHIVED_TEST'|'CARRY_FORWARD';evidenceFileId:string;reason:string}>;
  referenceDecisions:Array<{table:string;rowSha256:string;classification:'TEST'|'RESOLVED';evidenceFileId:string;reason:string}>;
}
const text=(value:unknown,label:string,max=128):string=>{
  if(typeof value!=='string'||!value.trim()||value!==value.trim()||value.length>max)throw new BadRequestException(`${label}无效`);return value;
};

/** Preparation records only. It deliberately has no activation/apply method. A signed count is not a release admission. */
@Injectable()
export class ProductionCutoverService {
  constructor(@InjectDataSource() private readonly db:DataSource,private readonly cls:ClsService,@Optional() private readonly files?:FileAccessService,@Optional() private readonly dataScopes?:DataScopeService,
    @Optional() @Inject(CUTOVER_PROVENANCE_SIGNER) private readonly provenanceSigner?:CutoverProvenanceSigner,
    @Optional() private readonly backgroundTasks?:BackgroundTaskService){}
  private authorize(company:string,warehouse:string,operation:PermCode='V',finance=false,override?:DataScopeContext){
    const user=this.cls.get('user') as any,scope=override??this.cls.get('dataScope') as DataScopeContext|undefined;
    if(!(operation==='V'?(hasPerm(user?.permissions,'MENU_PROD_INBOUND','V')||hasPerm(user?.permissions,'MENU_PROD_INBOUND','A')||hasPerm(user?.permissions,'MENU_FIN2_AR_LEDGER','E')):hasPerm(user?.permissions,finance?financeSigningMenu(user?.permissions):'MENU_PROD_INBOUND',operation)))throw new ForbiddenException('缺少盘点交接操作权限');
    if(!scope||!scope.isGlobal&&(!scope.allowedCompanyCodes?.includes(company)||!scope.allowedWarehouseCodes?.includes(warehouse)))
      throw new ForbiddenException('盘点交接不在实际公司及仓库授权范围内');
    const actor=String(user?.userId??user?.id??'');if(!actor||!user?.username)throw new ForbiddenException('缺少实名操作人');
    return {actor,username:String(user.username)};
  }
  private async identity(id:string,m: Pick<EntityManager,'query'>=this.db.manager,readOnly=false){
    const [d]=await m.query('SELECT * FROM production_cutover_manifests WHERE id=$1',[id]);
    if(!d)throw new NotFoundException('盘点交接单不存在');
    if (!readOnly) {
      for (const {houseCode} of d.boundary.houses) {
        await checkReservedHouse(m, houseCode, firstSiteHouse() ? 'ordinary' : 'legacy');
      }
    }
    if (firstSiteHouse() || d.payload.admissionHouse) {
      if (!readOnly || firstSiteHouse()) requireFirstSiteHouse(d.payload.admissionHouse);
      checkOpening({ ...d.payload, boundary:d.boundary }, d.payload.admissionHouse);
    }
    return d;
  }
  private async boundaryAuthority(boundary:CutoverEvidenceBoundary,m:EntityManager=this.db.manager,operation:PermCode='V'){
    this.authorize(boundary.companyCode,boundary.warehouseCode,operation);
    if(!Array.isArray(boundary.houses)||!boundary.houses.length)throw new BadRequestException('缺少实际鸡舍边界');
    if (firstSiteHouse()) requireFirstSiteHouse(boundary.houses.length === 1 && boundary.houses[0].houseCode);
    for(const h of boundary.houses){const owner=await new OrgOwnershipService(m).resolveHouseIdentity(h.houseCode);
      if(owner.companyCode!==boundary.companyCode)throw new ForbiddenException('鸡舍与盘点公司权威归属不一致');}
  }
  private evidenceAuthority(snapshot:any,override?:DataScopeContext){
    assertCutoverEvidenceScope(snapshot,override??this.cls.get('dataScope'));
  }
  private async verifyCurrentEvidence(m:EntityManager,boundary:CutoverEvidenceBoundary,expected:any,expectedSha:string,override?:DataScopeContext,targetProductOnly=false){
    this.evidenceAuthority(expected,override);
    const busy=()=>new ConflictException('盘点边界仍有实物业务处理中，请待完成后重新核验');
    // Legacy packaging and RAW take these before their house locks. Never wait while holding another business resource.
    for(const test of ['false','true']){
      const [row]=await m.query("SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS locked",[`packaging-chain:${test}`]);
      if(row?.locked!==true)throw busy();
    }
    const scopeHouses=await m.query(`SELECT DISTINCT scope.house_code FROM production_cutover_scopes scope
      WHERE scope.company_code=$1 AND(scope.warehouse_code=$2 OR EXISTS(SELECT 1 FROM production_inventory_domains domain
        WHERE domain.scope_id=scope.id AND domain.warehouse_code=$2))`,[boundary.companyCode,boundary.warehouseCode]);
    const houses=[...new Set<string>([...boundary.houses.map(h=>h.houseCode),...scopeHouses.map((r:any)=>r.house_code),
      ...(expected.processing?.rawReceipts??[]).map((r:any)=>r.house_code)])].sort();
    for(const house of houses){const [row]=await m.query("SELECT pg_try_advisory_xact_lock(hashtext('phoenix:daily-house'),hashtext($1)) AS locked",[house]);if(row?.locked!==true)throw busy();}
    for(const product of [...new Set(boundary.productCodes)].sort()){
      const [row]=await m.query("SELECT pg_try_advisory_xact_lock(hashtext('phoenix:inventory-product'),hashtext($1)) AS locked",[`${boundary.companyCode}:${product}`]);
      if(row?.locked!==true)throw busy();
      // SKU membership belongs to the global product, even when the physical domain is company scoped.
      const [sku]=await m.query("SELECT pg_try_advisory_xact_lock(hashtext('phoenix:product-sku-membership'),hashtext($1)) AS locked",[product]);
      if(sku?.locked!==true)throw busy();
    }
    const batchNos=(expected.batches??[]).map((batch:Record<string,unknown>)=>String(batch.batch_no));
    const [history]=await m.query(`SELECT COALESCE(bool_and(pg_try_advisory_xact_lock(hashtext('phoenix:cutover-history-batch'),hashtext(batch_no))),true) AS locked
      FROM(SELECT DISTINCT batch_no FROM unnest($1::text[]) batch_no ORDER BY batch_no) batches`,[batchNos]);
    if(history?.locked!==true)throw busy();
    for(const domain of [...new Set<string>((expected.inventoryDomains??[]).map((r:any)=>String(r.id)))].sort()){
      const [row]=await m.query("SELECT pg_try_advisory_xact_lock_shared(hashtext('phoenix:inventory-domain-state'),hashtext($1)) AS locked",[domain]);if(row?.locked!==true)throw busy();
    }
    for(const root of [...new Set<string>((expected.qualification??[]).filter((r:any)=>r.origin_kind!=='DERIVED'&&r.disposition==='QUALIFIED').map((r:any)=>String(r.batch_no)))].sort()){
      const [row]=await m.query("SELECT pg_try_advisory_xact_lock_shared(hashtext('phoenix:inventory-root-state'),hashtext($1)) AS locked",[root]);if(row?.locked!==true)throw busy();
    }
    try{
      await m.query('SELECT batch_no FROM inv_batches WHERE batch_no=ANY($1::text[]) ORDER BY batch_no FOR SHARE NOWAIT',[batchNos]);
      await m.query('SELECT id FROM inv_ledger WHERE batch_no=ANY($1::text[]) ORDER BY id FOR SHARE NOWAIT',[batchNos]);
      await m.query('SELECT id FROM production_cutover_scopes WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE NOWAIT',[(expected.cutovers??[]).map((r:any)=>r.id)]);
      await m.query('SELECT id FROM production_inventory_domain_states WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE NOWAIT',[(expected.inventoryDomains??[]).map((r:any)=>r.id)]);
      await m.query('SELECT profile_code FROM md_egg_source_profiles WHERE profile_code=ANY($1::text[]) ORDER BY profile_code FOR SHARE NOWAIT',[(expected.masters?.profiles??[]).map((r:any)=>r.profile_code)]);
      await m.query('SELECT product_code FROM mst_products WHERE product_code=ANY($1::text[]) ORDER BY product_code FOR SHARE NOWAIT',[boundary.productCodes]);
      await m.query('SELECT sku_code FROM product_skus WHERE sku_code=ANY($1::text[]) ORDER BY sku_code FOR SHARE NOWAIT',[(expected.masters?.skus??[]).map((r:any)=>r.sku_code)]);
    }catch(e){if((e as {code?:string}).code==='55P03')throw busy();throw e;}
    const segmentIds=(expected.processing?.rawSegments??[]).map((r:any)=>r.id);
    if(segmentIds.length)try{await m.query('SELECT id FROM production_raw_receipt_segments WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE NOWAIT',[segmentIds]);}
      catch(e){if((e as {code?:string}).code==='55P03')throw busy();throw e;}
    const current=await readProductionCutoverEvidence(m,boundary,{signer:this.provenanceSigner,lockCrossCompanyRoots:true,targetProductOnly});
    this.evidenceAuthority(current.snapshot,override);
    if(current.snapshot.missingTables.length||current.snapshot.warnings.length||current.snapshotSha256!==expectedSha)
      throw new ConflictException('盘点库存、RAW剩余、转换、主档或关联事实已变化/待核，须重新核验盘点后再冻结或签认');
    return current;
  }
  /** Internal only: database consumption must already belong to this exact backend and transaction. No HTTP route. */
  async verifyForControlledApply(m:EntityManager,manifestId:string,admissionId:string){
    if(!m.queryRunner?.isTransactionActive)throw new ConflictException('CUTOVER_EXECUTOR_TRANSACTION_REQUIRED');
    const [permit]=await m.query(`SELECT operator_id,manifest_version,content_hash,snapshot_sha256 FROM production_cutover_apply_admissions
      WHERE id=$1 AND manifest_id=$2 AND backend_pid=pg_backend_pid() AND consumed_xid=pg_current_xact_id_if_assigned() AND expires_at>clock_timestamp()`,[admissionId,manifestId]);
    const [document]=await m.query('SELECT * FROM production_cutover_manifests WHERE id=$1 FOR UPDATE NOWAIT',[manifestId]);
    const user=this.cls.get('user') as {userId?:string|number}|undefined;
    if(!permit||!document||document.state!=='APPROVED'||document.version!==permit.manifest_version
      ||document.content_hash!==permit.content_hash||document.snapshot_sha256!==permit.snapshot_sha256
      ||String(user?.userId??'')!==permit.operator_id)throw new ConflictException('CUTOVER_EXECUTOR_MANIFEST_HOLD');
    this.authorize(document.company_code,document.warehouse_code,'E');
    const [signers]=await m.query(`SELECT count(DISTINCT signed_by)::int AS n FROM production_cutover_signatures
      WHERE manifest_id=$1 AND content_hash=$2 AND snapshot_sha256=$3 AND signed_by<>$4 AND signature_role IN ('BUSINESS','FINANCE')`,
      [manifestId,document.content_hash,document.snapshot_sha256,document.created_by]);
    if(signers.n!==2)throw new ConflictException('须取得独立业务与财务核签');
    await this.verifyCurrentEvidence(m,document.boundary,document.snapshot,document.snapshot_sha256,undefined,!!document.payload.extension);
    return document;
  }
  private normalize(input:CutoverPreparation):CutoverPreparation{
    if(!input||typeof input!=='object'||!input.boundary)throw new BadRequestException('缺少盘点范围');
    text(input.intentKey,'创建意图');
    if(!/^\d{4}-\d{2}-\d{2}$/.test(input.postingDate)||!Number.isFinite(Date.parse(input.postingDate))
      ||new Date(input.postingDate).toISOString().slice(0,10)!==input.postingDate)throw new BadRequestException('盘点记账日无效');
    for(const key of ['physicalTotals','openingLines','decisions','referenceDecisions','evidenceFileIds'] as const)
      if(!Array.isArray(input[key])||input[key].length>5000)throw new BadRequestException('盘点明细或证据清单无效');
    if(!input.evidenceFileIds.length||input.evidenceFileIds.length>20)throw new BadRequestException('须提供实际盘点证据');
    const quantity=(n:unknown,zero=false)=>{if(typeof n!=='number'||!Number.isSafeInteger(n)||n<(zero?0:1)||n>2147483647)throw new BadRequestException('盘点数量须为基本单位枚的整数');return n;};
    const totals=input.physicalTotals.map(t=>({productCode:text(t.productCode,'盘点产品'),quantity:quantity(t.quantity,true)}));
    if(new Set(totals.map(t=>t.productCode)).size!==totals.length)throw new BadRequestException('盘点产品总数重复');
    const lines=input.openingLines.map(l=>{
      if(!['UNKNOWN','CONFIRMED'].includes(l.costStatus)||typeof l.qualityConfirmed!=='boolean'
        ||l.costStatus==='UNKNOWN'&&l.unitCost!==null||l.costStatus==='CONFIRMED'&&l.unitCost===null)
        throw new BadRequestException('期初须明确未知成本或财务核定成本，零成本也须核定');
      const count=quantity(l.quantity),cost=l.costStatus==='CONFIRMED'?openingCostDecimal(l.unitCost,count):null;
      for(const date of [l.productionDate,l.expireDate])if(date!==null&&(typeof date!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(date)
        ||!Number.isFinite(Date.parse(date))||new Date(date).toISOString().slice(0,10)!==date))throw new BadRequestException('实物日期须为真实日期或明确未知');
      return {skuCode:text(l.skuCode,'SKU'),productCode:text(l.productCode,'产品'),gradeCode:text(l.gradeCode,'等级'),specCode:text(l.specCode,'规格'),
        locationCode:text(l.locationCode,'仓位'),quantity:count,stockStatus:text(l.stockStatus,'库存状态'),productionDate:l.productionDate,
        expireDate:l.expireDate,costStatus:l.costStatus,unitCost:typeof l.unitCost==='string'?cost:l.unitCost,qualityConfirmed:l.qualityConfirmed};
    });
    const decisions=input.decisions.map(d=>{
      if(!['ARCHIVED_TEST','CARRY_FORWARD'].includes(d.disposition))throw new BadRequestException('批次处置无效');
      return {batchNo:text(d.batchNo,'批次'),disposition:d.disposition,evidenceFileId:text(d.evidenceFileId,'批次处置证据'),reason:text(d.reason,'处置依据',1000)};
    });
    if(new Set(decisions.map(d=>d.batchNo)).size!==decisions.length)throw new BadRequestException('批次处置重复');
    if(input.rawCounts!==undefined&&(!Array.isArray(input.rawCounts)||input.rawCounts.length>5000))throw new BadRequestException('原始收蛋实盘清单无效');
    const rawCounts=(input.rawCounts??[]).map(r=>{
      const id=text(r.rawSegmentId,'原始来源段');if(!/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id))throw new BadRequestException('原始来源段无效');
      return {rawSegmentId:id.toLowerCase(),quantity:quantity(r.quantity,true),evidenceFileId:text(r.evidenceFileId,'原料实盘证据'),reason:text(r.reason,'原料实盘依据',1000)};
    }).sort((a,b)=>a.rawSegmentId.localeCompare(b.rawSegmentId));
    if(new Set(rawCounts.map(r=>r.rawSegmentId)).size!==rawCounts.length)throw new BadRequestException('原始来源段实盘重复');
    const refs=input.referenceDecisions.map(r=>{
      if(!['TEST','RESOLVED'].includes(r.classification)||!/^[a-f0-9]{64}$/.test(r.rowSha256))throw new BadRequestException('关联事实处置无效');
      return {table:text(r.table,'关联事实类型'),rowSha256:r.rowSha256,classification:r.classification,
        evidenceFileId:text(r.evidenceFileId,'关联处置证据'),reason:text(r.reason,'关联处置依据',1000)};
    });
    if(new Set(refs.map(r=>`${r.table}:${r.rowSha256}`)).size!==refs.length)throw new BadRequestException('关联事实处置重复');
    const extension=input.extension===undefined?undefined:normalizeCutoverExtension(input.extension,input.boundary);
    if (extension && (lines.length || decisions.some(row=>row.disposition!=='CARRY_FORWARD') ||
      extension.kind==='INIT_EXISTING_SCOPE_ZERO'&&(totals.length!==1||totals[0].quantity!==0||totals[0].productCode!==input.boundary.productCodes[0]))) {
      throw new ConflictException('扩域禁止写旧批及期初库存，新域须逐品目签认真正零实盘');
    }
    const admissionHouse = firstSiteHouse();
    if (admissionHouse) checkOpening(input, admissionHouse);
    return {...(admissionHouse ? {admissionHouse} : {}),boundary:input.boundary,intentKey:input.intentKey,postingDate:input.postingDate,physicalTotals:totals,openingLines:lines,
      ...(extension?{extension}:{}),decisions,rawCounts,referenceDecisions:refs,evidenceFileIds:[...new Set(input.evidenceFileIds.map(f=>text(f,'盘点附件')))].sort()};
  }
  private async proofs(m:EntityManager,d:any,ids:string[],uploader?:string){
    if(!ids.length)throw new BadRequestException('缺少实际盘点证据');
    const files=await m.query(`SELECT file_id,checksum,uploaded_by FROM file_metadata WHERE file_id=ANY($1::text[])
      AND module_code='PRODUCTION_CUTOVER' AND owner_type='WAREHOUSE' AND owner_id=$2 AND company_code=$3
      AND status='ACTIVE' AND deleted_at IS NULL AND visibility IN ('PROTECTED','PRIVATE') AND checksum ~ '^[a-f0-9]{64}$' FOR SHARE`,
      [ids,d.warehouse_code,d.company_code]);
    if(files.length!==new Set(ids).size||uploader&&files.some((f:any)=>f.uploaded_by!==uploader))throw new ConflictException('盘点原保护附件无效或不属于实名签认人');
    return files.sort((a:any,b:any)=>a.file_id.localeCompare(b.file_id));
  }
  private async inspectEvidence(m:EntityManager,boundary:CutoverEvidenceBoundary,targetProductOnly=false,operation:PermCode='V'){
    await this.boundaryAuthority(boundary,m,operation);
    const e=await readProductionCutoverEvidence(m,boundary,{signer:this.provenanceSigner,targetProductOnly});
    // A company-scoped preparer must never receive another company's descendant stock or operational documents.
    if(e.snapshot.warnings.some(w=>w.startsWith('CROSS_COMPANY_')))
      throw new ConflictException('存在跨公司来源后代，须先按独立授权范围核验；当前范围未返回他公司资料');
    this.evidenceAuthority(e.snapshot);
    return {...e,references:Object.entries({...e.snapshot.obligations,...e.snapshot.finance})
      .flatMap(([table,rows])=>rows.map(fact=>({table,rowSha256:cutoverEvidenceHash(fact),fact})))};
  }

  async inspect(boundary:CutoverEvidenceBoundary,targetProductOnly=false){
    return this.db.transaction('REPEATABLE READ',async m=>{
      await m.query('SET TRANSACTION READ ONLY');
      return this.inspectEvidence(m,boundary,targetProductOnly);
    });
  }
  async inspectExtension(input:{companyCode:string;warehouseCode:string;houseCode:string;productCode:string;
    targetClass:CutoverExtension['targetClass'];effectiveDate:string;requirements:CutoverExtension['requirements']}) {
    const company=sourceText(input.companyCode,'公司',64),warehouse=sourceText(input.warehouseCode,'仓库',64);
    const house=sourceText(input.houseCode,'鸡舍',64),product=sourceText(input.productCode,'蛋品品目',64);
    this.authorize(company,warehouse);
    if (firstSiteHouse()) requireFirstSiteHouse(house);
    return this.db.transaction('REPEATABLE READ',async m=>{
      const [scope]=await m.query(`SELECT id,version,manifest_sha256,first_production_date::text FROM production_cutover_scopes
        WHERE state='ACTIVE' AND company_code=$1 AND warehouse_code=$2 AND house_code=$3`,[company,warehouse,house]);
      if(!scope)throw new ConflictException('目标鸡舍在该仓库没有有效正式范围');
      const [domain]=await m.query(`SELECT d.id,d.version,c.opening_receipt_id FROM production_inventory_domain_states d
        LEFT JOIN production_opening_domain_claims c ON c.domain_id=d.id
        WHERE d.company_code=$1 AND d.warehouse_code=$2 AND d.product_code=$3`,[company,warehouse,product]);
      const boundary={companyCode:company,warehouseCode:warehouse,productCodes:[product],
        houses:[{houseCode:house,firstProductionDate:scope.first_production_date}]};
      const extension=normalizeCutoverExtension({kind:domain?'ATTACH_EXISTING_SCOPE':'INIT_EXISTING_SCOPE_ZERO',
        scopeId:scope.id,scopeVersion:scope.version,scopeManifestSha256:scope.manifest_sha256,
        ...(domain?{domainId:domain.id,domainVersion:domain.version,openingReceiptId:domain.opening_receipt_id}:{}),
        effectiveDate:sourceDate(input.effectiveDate),targetClass:input.targetClass,requirements:input.requirements},boundary);
      await verifyCutoverExtension(m,boundary,extension);
      return {...await this.inspectEvidence(m,boundary,true),boundary,extension};
    });
  }
  async locations(company:string,warehouse:string){
    this.authorize(company,warehouse);return this.db.query(`SELECT l.location_code,l.warehouse_code,l.status,
      to_jsonb(l)->>'location_name' AS location_name FROM wms_locations l JOIN wms_warehouses w ON w.warehouse_code=l.warehouse_code
      WHERE w.company_code=$1 AND w.warehouse_code=$2 AND w.status='ACTIVE' AND l.status IN ('ACTIVE','NORMAL') ORDER BY l.location_code`,[company,warehouse]);
  }
  async list(company:string,warehouse:string){
    this.authorize(company,warehouse);return this.db.query(`SELECT id,document_no,state,version,company_code,warehouse_code,
      created_by,created_at,content_hash,applied_at FROM production_cutover_manifests WHERE company_code=$1 AND warehouse_code=$2 AND (payload->>'admissionHouse') IS NOT DISTINCT FROM $3::text
      ORDER BY created_at DESC LIMIT 100`,[company,warehouse,firstSiteHouse()??null]);
  }
  async page(company:string,warehouse:string,filters:{cursor?:string;documentNo?:string;state?:string}){
    this.authorize(company,warehouse);
    const documentNo=filters.documentNo ? text(filters.documentNo,'单号') : null;
    const state=filters.state || null;
    if (state && !['DRAFT','READY','APPROVED','APPLIED','CANCELLED'].includes(state)) throw new BadRequestException('盘点状态无效');
    const key=cutoverEvidenceHash({company,warehouse,documentNo,state});
    let time: string|null=null,id:string|null=null;
    if (filters.cursor) {
      try {
        if (!/^[a-zA-Z0-9_-]{1,256}$/.test(filters.cursor)) throw new Error();
        const [cursorKey,stamp,documentId]=JSON.parse(Buffer.from(filters.cursor,'base64url').toString('utf8'));
        if (cursorKey!==key || typeof stamp!=='string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(stamp) ||
          !Number.isFinite(Date.parse(stamp)) || typeof documentId!=='string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(documentId)) throw new Error();
        sourceDate(stamp.slice(0,10));time=stamp;id=documentId;
      } catch {
        throw new BadRequestException('盘点查询游标已失效，请重新查询');
      }
    }
    const rows=await this.db.query(`SELECT id,document_no,state,version,company_code,warehouse_code,created_by,applied_at,
      to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at
      FROM production_cutover_manifests WHERE company_code=$1 AND warehouse_code=$2
      AND ($3::text IS NULL OR document_no=$3) AND ($4::text IS NULL OR state=$4)
      AND ($5::timestamptz IS NULL OR (created_at,id)<($5,$6::uuid))
        AND (payload->>'admissionHouse') IS NOT DISTINCT FROM $7::text
      ORDER BY created_at DESC,id DESC LIMIT 51`,[company,warehouse,documentNo,state,time,id,firstSiteHouse()??null]);
    const last=rows[49];
    return {rows:rows.slice(0,50),nextCursor:rows.length>50
      ?Buffer.from(JSON.stringify([key,last.created_at,last.id])).toString('base64url'):null};
  }

  async get(id:string){
    const d=await this.identity(id,this.db.manager,true);this.authorize(d.company_code,d.warehouse_code);if(d.snapshot)this.evidenceAuthority(d.snapshot);
    const signatures=await this.db.query(`SELECT signature_role,content_hash,snapshot_sha256,signed_by,signed_at,evidence_file_id,evidence_checksum,reason
      FROM production_cutover_signatures WHERE manifest_id=$1 ORDER BY signature_role`,[id]);
    return {...d,signatures,references:Object.entries({...d.snapshot?.obligations,...d.snapshot?.finance}).flatMap(([table,rows])=>(rows as Record<string,unknown>[]).map(fact=>({table,rowSha256:cutoverEvidenceHash(fact),fact}))),releaseAdmission:false,activationAuthorized:false};
  }
  async evidence(id:string,fileId:string){
    const d=await this.get(id);if(!this.files)throw new NotFoundException('附件不可访问');
    const ids=new Set([...d.payload.evidenceFileIds,...d.payload.decisions.map((r:any)=>r.evidenceFileId),
      ...d.payload.referenceDecisions.map((r:any)=>r.evidenceFileId),...(d.payload.rawCounts??[]).map((r:any)=>r.evidenceFileId),...d.signatures.map((r:any)=>r.evidence_file_id)]);
    if(!ids.has(fileId))throw new NotFoundException('附件不属于该盘点原单');
    const user=this.cls.get('user') as any;
    const menu=hasPerm(user?.permissions,'MENU_PROD_INBOUND','V')?'MENU_PROD_INBOUND':hasPerm(user?.permissions,'MENU_PROD_INBOUND','A')?'MENU_PROD_INBOUND':'MENU_FIN2_AR_LEDGER';
    const operation=hasPerm(user?.permissions,menu,'V')?'V':menu==='MENU_PROD_INBOUND'?'A':'E';
    return this.files.openProtectedFile(fileId,{moduleCode:'PRODUCTION_CUTOVER',ownerType:'WAREHOUSE',ownerId:d.warehouse_code,
      companyCode:d.company_code,requiredMenu:menu,requiredOperation:operation},'preview');
  }
  async create(raw:CutoverPreparation){
    const input=this.normalize(raw),actor=this.authorize(input.boundary.companyCode,input.boundary.warehouseCode,'C');
    await this.boundaryAuthority(input.boundary);const creationHash=cutoverEvidenceHash(input);
    return this.db.transaction(async m=>{
      for (const {houseCode} of [...input.boundary.houses].sort((a,b)=>a.houseCode.localeCompare(b.houseCode))) {
        await m.query("SELECT pg_advisory_xact_lock(hashtext('phoenix:daily-house'),hashtext($1))", [houseCode]);
        await checkReservedHouse(m, houseCode, firstSiteHouse() ? 'ordinary' : 'legacy');
      }
      await m.query("SELECT pg_advisory_xact_lock(hashtext('phoenix:cutover-intent'),hashtext($1))",[`${input.boundary.companyCode}:${input.intentKey}`]);
      const [prior]=await m.query('SELECT * FROM production_cutover_manifests WHERE company_code=$1 AND intent_key=$2',[input.boundary.companyCode,input.intentKey]);
      if(prior){if(prior.creation_hash!==creationHash)throw new ConflictException('相同创建意图已用于不同盘点内容');if(prior.snapshot)this.evidenceAuthority(prior.snapshot);return prior;}
      const evidence=await readProductionCutoverEvidence(m,input.boundary,{signer:this.provenanceSigner,targetProductOnly:!!input.extension});
      if(evidence.snapshot.warnings.some(w=>['CROSS_COMPANY_DESCENDANTS_REQUIRE_SEPARATE_AUTHORITY','HOUSE_COMPANY_IDENTITY_UNRESOLVED','WAREHOUSE_COMPANY_IDENTITY_UNRESOLVED'].includes(w)||w.startsWith('CROSS_COMPANY_')))
        throw new ConflictException('盘点边界归属未确认或涉及他公司后代，请先分别核验');
      await this.proofs(m,{company_code:input.boundary.companyCode,warehouse_code:input.boundary.warehouseCode},input.evidenceFileIds);
      const id=randomUUID(),no=`CUT-${id}`;
      const {boundary,...payload}=input;
      const [d]=await m.query(`INSERT INTO production_cutover_manifests(id,document_no,company_code,warehouse_code,intent_key,creation_hash,boundary,payload,created_by)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,[id,no,boundary.companyCode,boundary.warehouseCode,input.intentKey,creationHash,
          JSON.stringify(evidence.snapshot.boundary),JSON.stringify(payload),actor.actor]);return d;
    });
  }
  async edit(id:string,version:number,raw:CutoverPreparation){
    const input=this.normalize(raw),identity=await this.identity(id),actor=this.authorize(identity.company_code,identity.warehouse_code,'E');
    if(input.boundary.companyCode!==identity.company_code||input.boundary.warehouseCode!==identity.warehouse_code||input.intentKey!==identity.intent_key)
      throw new ConflictException('公司、仓库和原创建意图不可改动，请另建盘点单');
    return this.db.transaction(async m=>{
      const [d]=await m.query('SELECT * FROM production_cutover_manifests WHERE id=$1 FOR UPDATE',[id]);
      if(d.created_by!==actor.actor)throw new ForbiddenException('仅原盘点制单人可修改实盘草稿，签认人不能改写待审实测数据');
      if(d.state!=='DRAFT'||d.version!==version)throw new ConflictException('盘点版本或状态已变化');
      const e=await readProductionCutoverEvidence(m,input.boundary,{signer:this.provenanceSigner,targetProductOnly:!!input.extension});this.evidenceAuthority(e.snapshot);
      if(e.snapshot.warnings.some(w=>w.startsWith('CROSS_COMPANY_')||w.includes('IDENTITY_UNRESOLVED')))throw new ConflictException('盘点归属或他公司关联须先独立核验');
      await this.proofs(m,d,input.evidenceFileIds);const {boundary,...payload}=input;
      const [updated]=await m.query(`WITH changed AS(UPDATE production_cutover_manifests SET version=version+1,boundary=$2,payload=$3 WHERE id=$1 RETURNING *) SELECT * FROM changed`,
        [id,JSON.stringify(e.snapshot.boundary),JSON.stringify(payload)]);return updated;
    });
  }
  private previewProof(d: any, actor: string, sha: string, expires: number) {
    const key = this.provenanceSigner?.key ?? process.env.JWT_SECRET;
    if (!key) throw new ConflictException({code:'CUTOVER_PREVIEW_UNAVAILABLE',message:'无法签发冻结预览，请联系系统管理员'});
    return createHmac('sha256',key).update('phoenix:production-cutover-freeze:v1:')
      .update(cutoverEvidenceHash({id:d.id,actor,version:d.version,boundary:d.boundary,payload:d.payload,sha,expires}))
      .digest('hex');
  }

  private freezeProofFiles(payload: CutoverPreparation) {
    return [...new Set([...payload.evidenceFileIds,...payload.decisions.map(row=>row.evidenceFileId),
      ...payload.referenceDecisions.map(row=>row.evidenceFileId),...(payload.rawCounts??[]).map(row=>row.evidenceFileId)])];
  }

  async freezePreview(id: string) {
    return this.db.transaction('REPEATABLE READ',async m=>{
      const d=await this.identity(id,m);
      const {actor}=this.authorize(d.company_code,d.warehouse_code,'E');
      if(d.state!=='DRAFT')throw new ConflictException('只有已保存的盘点草稿可预览冻结');
      const evidence=await this.inspectEvidence(m,d.boundary,!!d.payload.extension,'E');
      const proofs=await this.proofs(m,d,this.freezeProofFiles(d.payload));
      const extensionProof=d.payload.extension ? await verifyCutoverExtension(m,d.boundary,d.payload.extension) : null;
      const expires=Math.floor(Date.now()/1000)+600;
      const sha=cutoverEvidenceHash({snapshotSha256:evidence.snapshotSha256,proofs,extensionProof});
      return {version:d.version,previewToken:expires+'.'+this.previewProof(d,actor,sha,expires),...evidence};
    });
  }

  async freeze(id:string,version:number,previewToken?:string){
    const identity=await this.identity(id);
    const {actor}=this.authorize(identity.company_code,identity.warehouse_code,'E');
    if (!previewToken && (firstSiteHouse() || process.env.PRODUCTION_CUTOVER_REQUIRE_FREEZE_PREVIEW==='true' ||
      (process.env.NODE_ENV==='production' && process.env.PRODUCTION_CUTOVER_REQUIRE_FREEZE_PREVIEW!=='false'))) {
      throw new ConflictException({code:'CUTOVER_PREVIEW_REQUIRED',message:'请刷新页面并重新核对冻结预览'});
    }
    const confirmation=previewToken?cutoverEvidenceHash({id,version,actor,previewToken}):null;
    if(confirmation&&identity.state!=='DRAFT'&&identity.payload.freezeConfirmation===confirmation)
      return {...identity,releaseAdmission:false,activationAuthorized:false};
    const captured=await inspectProductionCutoverEvidence(this.db,identity.boundary,{signer:this.provenanceSigner,targetProductOnly:!!identity.payload.extension});
    return this.db.transaction(async m=>{
      const [d]=await m.query('SELECT * FROM production_cutover_manifests WHERE id=$1 FOR UPDATE',[id]);
      if(confirmation&&d.state!=='DRAFT'&&d.payload.freezeConfirmation===confirmation)
        return {...d,releaseAdmission:false,activationAuthorized:false};
      if(d.version!==version||d.state!=='DRAFT')throw new ConflictException('盘点版本或状态已变化');
      const e=await this.verifyCurrentEvidence(m,d.boundary,captured.snapshot,captured.snapshotSha256,undefined,!!d.payload.extension);this.evidenceAuthority(e.snapshot);
      if(e.snapshot.missingTables.length)throw new ConflictException('必查资料尚未齐备，禁止冻结或签认空盘点');
      if(e.snapshot.warnings.length)throw new ConflictException({code:'CUTOVER_BOUNDARY_HOLD',warnings:e.snapshot.warnings});
      const proofs=await this.proofs(m,d,this.freezeProofFiles(d.payload));
      const batches=e.snapshot.batches,decisions=d.payload.decisions as CutoverPreparation['decisions'];
      if(batches.length!==decisions.length||batches.some(b=>!decisions.some(r=>r.batchNo===b.batch_no)))throw new ConflictException('须逐一确认范围内原批及全部后代的测试归档或合法接续');
      const q=new Map(e.snapshot.qualification.map(row=>[row.batch_no,row]));
      for(const b of batches){const decision=decisions.find(r=>r.batchNo===b.batch_no)!;
        if(decision.disposition==='CARRY_FORWARD'&&(q.get(b.batch_no)?.disposition!=='QUALIFIED'||!b.company_code||b.qty==null||Number(b.qty)<0))
          throw new ConflictException('合法接续须有已存在的实际来源资格，待核实批次不能自动准入');
        if(decision.disposition==='ARCHIVED_TEST'&&q.has(b.batch_no)&&q.get(b.batch_no)?.disposition!=='ARCHIVED_TEST')
          throw new ConflictException('原正式资格不可改写为测试，须先处理该来源控制');
        if(b.qty==null||!Number.isSafeInteger(Number(b.qty))||Number(b.qty)<0||b.qty_available==null||Number(b.qty_available)<0||Number(b.qty_available)>Number(b.qty))throw new ConflictException('原库存可用量异常，须先核验');
        if(b.status==='RESERVED'||b.status==='AVAILABLE'&&Number(b.qty)!==Number(b.qty_available))throw new ConflictException('尚有真实预占或受限数量，须先核对和处理该实物边界');
      }
      await assertOfficialInventoryBatches(m,decisions.filter(r=>r.disposition==='CARRY_FORWARD').map(r=>r.batchNo),false);
      const hasRawRoots=e.snapshot.processing.capabilities.conversion;
      const unproven=await m.query(`SELECT q.batch_no FROM production_batch_qualifications q WHERE q.batch_no=ANY($1::text[]) AND (
        q.origin_kind<>'DERIVED' AND NOT official_inventory_source_allowed(q.batch_no,false)
        OR q.origin_kind='DERIVED' AND ((NOT EXISTS(SELECT 1 FROM production_batch_roots r WHERE r.batch_no=q.batch_no)${hasRawRoots?' AND NOT EXISTS(SELECT 1 FROM production_batch_raw_roots raw WHERE raw.batch_no=q.batch_no)':''})
          ${hasRawRoots?' OR NOT official_inventory_raw_roots_allowed(q.batch_no,false)':''}
          OR EXISTS(SELECT 1 FROM production_batch_roots r WHERE r.batch_no=q.batch_no AND NOT official_inventory_source_allowed(r.root_batch_no,false)))) LIMIT 1`,
        [decisions.filter(r=>r.disposition==='CARRY_FORWARD').map(r=>r.batchNo)]);
      if(unproven.length)throw new ConflictException('待启用或来源尚未获准的资格不能作为合法实物接续');
      const localRaw=e.snapshot.processing.rawBalances.filter(r=>r.companyCode===d.company_code&&r.warehouseCode===d.warehouse_code);
      const rawCounts=d.payload.rawCounts??[];
      if(rawCounts.some((r:any)=>!localRaw.some(balance=>balance.rawSegmentId===r.rawSegmentId&&Number(balance.remainingQuantity)===r.quantity))
        ||localRaw.some(balance=>Number(balance.remainingQuantity)>0&&!rawCounts.some((r:any)=>r.rawSegmentId===balance.rawSegmentId)))
        throw new ConflictException('须按本仓实际RAW来源段逐一实盘剩余枚数；原料不重复计入库存实盘或期初');
      for(const product of d.boundary.productCodes){
        const totals=d.payload.physicalTotals.filter((t:any)=>t.productCode===product);
        const carry=batches.filter(b=>b.warehouse_code===d.warehouse_code&&b.product_code===product&&decisions.find(r=>r.batchNo===b.batch_no)?.disposition==='CARRY_FORWARD')
          .reduce((n,b)=>n+Number(b.qty),0);
        const opening=d.payload.openingLines.filter((l:any)=>l.productCode===product).reduce((n:number,l:any)=>n+l.quantity,0);
        if(totals.length!==1||totals[0].quantity!==carry+opening)throw new ConflictException('实盘总数必须等于合法接续实物及本次独立期初；零开账也须明确确认');
      }
      if(d.payload.physicalTotals.length!==d.boundary.productCodes.length||d.payload.openingLines.some((l:any)=>!d.boundary.productCodes.includes(l.productCode)))
        throw new ConflictException('实盘产品范围不完整或超出边界');
      for(const line of d.payload.openingLines){
        const [master]=await m.query(`SELECT sku.product_code,sku.grade_code,sku.spec_code,spec.base_unit,g.default_stock_status
          FROM product_skus sku JOIN mst_products p ON p.product_code=sku.product_code JOIN product_grades g ON g.grade_code=sku.grade_code
          JOIN packaging_specs spec ON spec.spec_code=sku.spec_code WHERE sku.sku_code=$1 AND sku.status='ACTIVE' AND p.status='ACTIVE'
            AND g.status='ACTIVE' AND spec.status='ACTIVE' FOR SHARE OF sku,p,g,spec`,[line.skuCode]);
        const [location]=await m.query("SELECT 1 FROM wms_locations WHERE location_code=$1 AND warehouse_code=$2 AND status IN ('ACTIVE','NORMAL') FOR SHARE",[line.locationCode,d.warehouse_code]);
        const [status]=await m.query("SELECT 1 FROM sys_dict WHERE dict_type='INV_STOCK_STATUS' AND dict_code=$1 AND status='ACTIVE'",[line.stockStatus]);
        if(!master||master.product_code!==line.productCode||master.grade_code!==line.gradeCode||master.spec_code!==line.specCode
          ||master.base_unit!=='枚'||!location||!status||line.stockStatus==='RESERVED')throw new ConflictException('期初实物的 SKU、产品、等级、规格、仓位或状态不匹配');
        if(line.productionDate&&line.productionDate>d.payload.postingDate||line.productionDate&&line.expireDate&&line.expireDate<line.productionDate)
          throw new ConflictException('期初实物生产日或效期不合理');
        if(line.stockStatus==='AVAILABLE'&&(line.costStatus!=='CONFIRMED'||line.qualityConfirmed!==true||!line.productionDate||!line.expireDate
          ||line.expireDate<d.payload.postingDate||master.default_stock_status&&master.default_stock_status!=='AVAILABLE'))
          throw new ConflictException('成本、质检或日期未核定的实物期初须受限登记');
      }
      const facts={...e.snapshot.obligations,...e.snapshot.finance};
      for(const [table,rows] of Object.entries(facts))for(const row of rows){
        const hash=cutoverEvidenceHash(row),decision=d.payload.referenceDecisions.find((r:any)=>r.table===table&&r.rowSha256===hash);
        if(!decision)throw new ConflictException(`关联事实 ${table} 尚未有据分类与处置`);
        const carryNos=new Set(decisions.filter(r=>r.disposition==='CARRY_FORWARD').map(r=>r.batchNo));
        const formalTransfers=(facts.wms_transfer_items??[]).filter(item=>[item.source_batch_no,item.target_batch_no,item.damaged_batch_no].some(no=>carryNos.has(String(no))));
        const formalTransfer=table==='wms_transfer_items'&&formalTransfers.some(item=>String(item.id)===String(row.id))
          ||table==='wms_transfer'&&formalTransfers.some(item=>item.transfer_no===row.transfer_no)
          ||table==='wms_transfer_discrepancies'&&formalTransfers.some(item=>String(item.id)===String(row.transfer_item_id));
        if(formalTransfer&&decision.classification!=='RESOLVED')throw new ConflictException('正式接续批的真实调拨及差异不能标成测试跳过，须实际结清');
        if(['production_raw_receipts','production_conversion_documents'].includes(table)&&decision.classification!=='RESOLVED')
          throw new ConflictException('正式RAW及转换原单不得标成测试绕过，须按真实已过账或取消端态复核');
        if(decision.classification==='RESOLVED'&&!this.resolvedReference(table,row,e.snapshot.obligations))
          throw new ConflictException(`关联事实 ${table} 仍未实际终结，不能仅声明已处理`);
      }
      const extensionProof=d.payload.extension ? await verifyCutoverExtension(m,d.boundary,d.payload.extension) : null;
      if (previewToken) {
        const [stamp,signature]=previewToken.split('.');
        const expires=Number(stamp);
        const sha=cutoverEvidenceHash({snapshotSha256:e.snapshotSha256,proofs,extensionProof});
        const expected=this.previewProof(d,actor,sha,expires);
        if (!Number.isSafeInteger(expires)||expires<Math.floor(Date.now()/1000)||
          !/^[a-f0-9]{64}$/.test(signature??'')||!timingSafeEqual(Buffer.from(signature,'hex'),Buffer.from(expected,'hex'))) {
          throw new ConflictException({code:'CUTOVER_PREVIEW_CHANGED',message:'实盘依据已变化或预览已过期，请重新核对'});
        }
      }
      const payload={...d.payload,proofs,...(extensionProof?{extensionProof}:{}),...(confirmation?{freezeConfirmation:confirmation}:{})},
        contentHash=cutoverEvidenceHash({boundary:d.boundary,payload,snapshotSha256:e.snapshotSha256});
      const [frozen]=await m.query(`WITH changed AS(UPDATE production_cutover_manifests SET state='READY',version=version+1,payload=$2,snapshot=$3,snapshot_sha256=$4,content_hash=$5 WHERE id=$1 RETURNING *) SELECT * FROM changed`,
        [id,JSON.stringify(payload),JSON.stringify(e.snapshot),e.snapshotSha256,contentHash]);return {...frozen,releaseAdmission:false,activationAuthorized:false};
    });
  }
  private resolvedReference(table:string,row:Record<string,unknown>,facts:Record<string,Record<string,unknown>[]>):boolean{
    if(['production_raw_receipts','production_conversion_documents'].includes(table))return ['POSTED','CANCELLED'].includes(String(row.state));
    if(table==='sal_order_item_batch_allocations')return Number(row.reserved_qty)>0&&Number(row.outbound_qty)===0&&Number(row.released_qty)===Number(row.reserved_qty);
    if(table==='sal_order_items')return (facts.sal_sales_orders??[]).some(h=>String(h.id)===String(row.sales_order_id)&&['CANCELLED','CANCELED','CLOSED'].includes(String(h.status)))
      &&(facts.sal_order_item_batch_allocations??[]).filter(a=>String(a.sales_order_item_id)===String(row.id)).every(a=>Number(a.outbound_qty)===0&&Number(a.reserved_qty)===Number(a.released_qty));
    if(table==='store_sale_allocations')return Number(row.allocated_qty)>0&&Number(row.returned_qty)===Number(row.allocated_qty)
      &&(facts.sal_store_sales??[]).some(s=>String(s.id)===String(row.sale_id)&&['CANCELLED','REFUNDED','VOIDED'].includes(String(s.status)));
    if(table==='wms_transfer_discrepancies'){
      // A DAMAGE has real retained custody. SHORTAGE still needs a verifiable disposal document; a text reference cannot substitute.
      const item=(facts.wms_transfer_items??[]).find(i=>String(i.id)===String(row.transfer_item_id));
      const ref=typeof row.resolution_ref==='string' ? row.resolution_ref.trim() : '';
      const resolved=row.resolution_type==='CUSTODY'
        ? ref===item?.damaged_batch_no
        : ['LOSS','ADJUSTMENT'].includes(String(row.resolution_type));
      return row.discrepancy_type==='DAMAGE'&&!!row.resolved_at&&resolved&&!!ref&&!!item?.damaged_batch_no
        &&Number(item.damaged_qty)===Number(row.qty)&&Number(row.qty)>0;
    }
    if(table==='wms_transfer_items'){
      const header=(facts.wms_transfer??[]).find(t=>t.transfer_no===row.transfer_no);
      if(header?.status==='CANCELLED')return Number(row.received_qty)===0&&Number(row.damaged_qty)===0;
      if(header?.status!=='COMPLETED')return false;
      if(row.proof_kind==='CROSS_COMPANY_VERIFIED')return Number(row.expected_qty)>0&&Number(row.expected_qty)===Number(row.received_qty)&&Number(row.damaged_qty)===0;
      const expected=Number(row.expected_qty),received=Number(row.received_qty),damaged=Number(row.damaged_qty??0);
      if(!Number.isFinite(expected)||expected<=0||received<0||damaged<0||received+damaged!==expected
        ||(received>0)!==!!row.target_batch_no||(damaged>0)!==!!row.damaged_batch_no)return false;
      const differences=(facts.wms_transfer_discrepancies??[]).filter(r=>String(r.transfer_item_id)===String(row.id));
      return(damaged===0||differences.some(r=>r.discrepancy_type==='DAMAGE'&&Number(r.qty)===damaged))
        &&differences.every(r=>this.resolvedReference('wms_transfer_discrepancies',r,facts));
    }
    if(table==='wms_transfer'){
      const items=(facts.wms_transfer_items??[]).filter(r=>r.transfer_no===row.transfer_no);
      return items.length>0&&items.every(r=>this.resolvedReference('wms_transfer_items',r,facts));
    }
    return ['CANCELLED','CANCELED','COMPLETED','CLOSED','VOIDED'].includes(String(row.status??''));
  }
  async sign(id:string,input:{role:'BUSINESS'|'FINANCE';contentHash:string;snapshotSha256:string;evidenceFileId:string;reason:string}){
    if(!['BUSINESS','FINANCE'].includes(input.role))throw new BadRequestException('签认角色无效');
    text(input.reason,'签认依据',1000);const identity=await this.identity(id);
    if(!this.dataScopes)throw new ForbiddenException('缺少签认角色的实际授权范围解析');
    const user=this.cls.get('user') as any,roles=user?.roles??(user?.role?[user.role]:[]);
    const roleScope=await this.dataScopes.resolve(String(user?.userId??user?.id??''),roles,input.role==='FINANCE'?financeSigningMenu(user?.permissions):'MENU_PROD_INBOUND',user?.perms_version);
    const actor=this.authorize(identity.company_code,identity.warehouse_code,input.role==='FINANCE'?'E':'A',input.role==='FINANCE',roleScope);
    return this.db.transaction(async m=>{
      const [d]=await m.query('SELECT * FROM production_cutover_manifests WHERE id=$1 FOR UPDATE',[id]);
      if(d.content_hash!==input.contentHash||d.snapshot_sha256!==input.snapshotSha256)throw new ConflictException('签认摘要与冻结盘点不一致');
      this.evidenceAuthority(d.snapshot,roleScope);
      const [prior]=await m.query('SELECT * FROM production_cutover_signatures WHERE manifest_id=$1 AND signature_role=$2 AND content_hash=$3',[id,input.role,input.contentHash]);
      if(prior){if(prior.signed_by!==actor.actor||prior.evidence_file_id!==input.evidenceFileId||prior.reason!==input.reason)throw new ConflictException('该角色已由不同实名依据签认');return prior;}
      if((await m.query('SELECT 1 FROM production_cutover_signatures WHERE manifest_id=$1 AND content_hash=$2 AND signed_by=$3 AND signature_role<>$4',
        [id,d.content_hash,actor.actor,input.role])).length)throw new ConflictException('业务签认与财务核签必须由不同实名人员办理');
      if(input.role==='FINANCE' && (financeSigningMenu(user?.permissions)===FINANCE_REVIEW || input.evidenceFileId.startsWith(FINANCE_PROOF_PREFIX)))await requireReviewFile(m,'cutover',id,input.evidenceFileId);
      if(d.state!=='READY'||d.created_by===actor.actor)throw new ConflictException('须由盘点制单人以外的业务及财务负责人签认');
      await this.verifyCurrentEvidence(m,d.boundary,d.snapshot,d.snapshot_sha256,roleScope,!!d.payload.extension);
      const originals=await this.proofs(m,d,d.payload.proofs.map((f:any)=>f.file_id));
      if(cutoverEvidenceHash(originals)!==cutoverEvidenceHash(d.payload.proofs))throw new ConflictException('冻结盘点的原始附件身份或摘要已改变');
      const [file]=await this.proofs(m,d,[input.evidenceFileId],actor.username);
      const [signature]=await m.query(`INSERT INTO production_cutover_signatures(id,manifest_id,signature_role,content_hash,snapshot_sha256,signed_by,evidence_file_id,evidence_checksum,reason)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,[randomUUID(),id,input.role,input.contentHash,input.snapshotSha256,actor.actor,file.file_id,file.checksum,input.reason]);
      const [{n}]=await m.query('SELECT COUNT(DISTINCT signature_role)::int AS n FROM production_cutover_signatures WHERE manifest_id=$1 AND content_hash=$2',[id,d.content_hash]);
      if(n===2)await m.query("UPDATE production_cutover_manifests SET state='APPROVED',version=version+1 WHERE id=$1",[id]);
      return signature;
    });
  }
  private async pilotController(m:EntityManager,actor:string,username:string,lock=false){
    const [enrolled]=await m.query(`SELECT 1 FROM sys_user u JOIN sys_user_role ur ON u.user_id=ur.user_id
        JOIN sys_role r ON r.role_id=ur.role_id WHERE u.user_id::text=$1 AND u.username=$2
        AND COALESCE(to_jsonb(u)->>'status','') IN ('1','ACTIVE') AND coalesce(ur.is_visible,true)
        AND r.role_code='ROLE_PRODUCTION_PILOT_CONTROL' AND r.status='ACTIVE'
        ${lock?'FOR SHARE OF u,ur,r NOWAIT':''}`,[actor,username]);
    return !!enrolled;
  }
  async stateReceipt(id:string,intentKey:string){
    const d=await this.identity(id,this.db.manager,true);this.authorize(d.company_code,d.warehouse_code);
    const [row]=await this.db.query('SELECT receipt FROM production_cutover_state_receipts WHERE manifest_id=$1 AND intent_key=$2',[id,intentKey]);
    if(!row)throw new NotFoundException('未找到本单对应的启停回执');
    return row.receipt;
  }
  async statePreview(id:string,houseCode?:string){
    const d=await this.identity(id);
    const {actor,username}=this.authorize(d.company_code,d.warehouse_code);
    const user=this.cls.get('user') as any;
    if (firstSiteHouse()) requireFirstSiteHouse(houseCode);
    const boundary=await previewCutoverState(this.db.manager,d,houseCode);
    return {...boundary,canManage:hasPerm(user?.permissions,'MENU_PROD_INBOUND','A')&&await this.pilotController(this.db.manager,actor,username)};
  }

  async changeState(id:string,body:CutoverStateDto){
    const d=await this.identity(id);
    if (firstSiteHouse()) requireFirstSiteHouse(body.houseCode);
    const {actor,username}=this.authorize(d.company_code,d.warehouse_code,'A');
    return this.db.transaction('READ COMMITTED',async m=>{
      const enrolled=await this.pilotController(m,actor,username,true);
      if(!enrolled)throw new ForbiddenException('CUTOVER_EXPLICIT_PILOT_CONTROLLER_REQUIRED');
      return changeCutoverState(m,d,body,actor,async()=>(await this.proofs(m,d,[body.evidenceFileId],username))[0]);
    });
  }

  async changePilotHouseState(id: string, body: CutoverStateDto) {
    const houseCode = body.houseCode;
    if (!houseCode) throw new ForbiddenException('FIRST_SITE_HOUSE_REQUIRED');
    requireFirstSiteHouse(houseCode);

    const backgroundTasks = this.backgroundTasks;
    if (!backgroundTasks) throw new BackgroundAdmissionDeniedError('PARTICIPANT_HOLD');
    try {
      return await this.db.transaction('READ COMMITTED', async m => {
        // The database transaction remains visible to maintenance fencing even
        // if the request's dedicated background control connection disappears.
        const [lock] = await m.query('SELECT pg_try_advisory_xact_lock_shared($1::int,$2::int) AS ok',
          [BACKGROUND_NAMESPACE, BACKGROUND_EXECUTION_KEY]);
        if (!lock?.ok) throw new ConflictException({code:'CUTOVER_CONTROL_BUSY',message:'CUTOVER_CONTROL_BUSY'});
        backgroundTasks.assertActiveLocalTask();
        await lockCutoverHouse(m,houseCode);

        const d = await this.identity(id,m);
        const {actor,username} = this.authorize(d.company_code,d.warehouse_code,'A');
        const enrolled = await this.pilotController(m,actor,username,true);
        if (!enrolled) throw new ForbiddenException('CUTOVER_EXPLICIT_PILOT_CONTROLLER_REQUIRED');
        return changeLockedPilotHouseState(m,d,{...body,houseCode},actor,
          async () => (await this.proofs(m,d,[body.evidenceFileId],username))[0]);
      });
    } catch (error) {
      if (error instanceof QueryFailedError && error.driverError.code==='23505' &&
        error.driverError.constraint==='production_cutover_state_receipts_pkey') {
        throw new ConflictException('CUTOVER_INTENT_REUSED');
      }
      throw error;
    }
  }

  async cancel(id:string,version:number){
    const identity=await this.identity(id);this.authorize(identity.company_code,identity.warehouse_code,'E');
    const rows=await this.db.query(`WITH changed AS(UPDATE production_cutover_manifests SET state='CANCELLED',version=version+1
      WHERE id=$1 AND version=$2 AND state IN ('DRAFT','READY','APPROVED') RETURNING id,state,version) SELECT * FROM changed`,[id,version]);
    if(!rows.length)throw new ConflictException('原盘点已变更或已应用');return rows[0];
  }
}
