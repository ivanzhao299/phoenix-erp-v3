import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';

// Isolated PG schemas only. Admission itself is tested with separate executor and issuer logins.
export async function seedSyntheticDomain(db:DataSource,id:string,warehouse:string,openingLines:any[]=[],writeOpening?:(m:any,manifestId:string)=>Promise<any>, linkScope?:string){
    await db.transaction(async m=>{
      const manifest=randomUUID();
      await m.query(`INSERT INTO production_cutover_manifests(id,document_no,company_code,warehouse_code,intent_key,creation_hash,boundary,payload,created_by)
        VALUES($1,$2,'COMP-A',$3,$2,repeat('d',64),$4,$5,'isolated count maker')`,[manifest,`COUNT-${manifest}`,warehouse,
          JSON.stringify({productCodes:['PRD-EGG-RAW'],houses:[{houseCode:'HOUSE-A',firstProductionDate:'2026-11-17'}]}),JSON.stringify({openingLines,postingDate:new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Singapore'}).format(new Date())})]);
      await m.query(`UPDATE production_cutover_manifests SET state='READY',version=version+1,snapshot='{}',snapshot_sha256=repeat('d',64),content_hash=repeat('d',64) WHERE id=$1`,[manifest]);
      for(const [role,actor,name] of [['BUSINESS','1','maker'],['FINANCE','2',linkScope?'reviewer':'approver']]){
        const file=`FILE-COUNT-${warehouse}-${role}`;
        await m.query(`INSERT INTO file_metadata(file_id,status,visibility,mime_type,module_code,owner_type,owner_id,company_code,store_code,uploaded_by,checksum)
          VALUES($1,'ACTIVE','PROTECTED','application/pdf','PRODUCTION_CUTOVER','WAREHOUSE',$2,'COMP-A','SITE-A',$3,repeat('d',64)) ON CONFLICT DO NOTHING`,[file,warehouse,name]);
        await m.query(`INSERT INTO production_cutover_signatures(id,manifest_id,signature_role,content_hash,snapshot_sha256,signed_by,evidence_file_id,evidence_checksum,reason)
          VALUES($1,$2,$3,repeat('d',64),repeat('d',64),$4,$5,repeat('d',64),'Isolated synthetic count signature')`,[randomUUID(),manifest,role,actor,file]);
      }
      await m.query(`UPDATE production_cutover_manifests SET state='APPROVED',version=version+1 WHERE id=$1`,[manifest]);
      await m.query(`INSERT INTO production_inventory_domain_states(id,company_code,warehouse_code,product_code,created_by)
        VALUES($1,'COMP-A',$2,'PRD-EGG-RAW','isolated count maker')`,[id,warehouse]);
      if (linkScope) {
        await m.query(`INSERT INTO production_inventory_domains(scope_id,company_code,warehouse_code,product_code,inventory_domain_id)
          VALUES($1,'COMP-A',$2,'PRD-EGG-RAW',$3)`,[linkScope,warehouse,id]);
        await m.query("UPDATE production_cutover_scopes SET state='FENCED' WHERE id=$1",[linkScope]);
        await m.query("UPDATE production_cutover_scopes SET state='ACTIVE',activated_at=now() WHERE id=$1",[linkScope]);
      }
      const openingReceipt=randomUUID();
      for(const [state,version] of [['FENCED',1],['ACTIVE',2]]){
        await m.query(`INSERT INTO production_inventory_domain_events(id,domain_id,state,version,manifest_id,intent_key,content_hash,reason,signed_by,evidence_file_id,evidence_checksum)
          VALUES($1::uuid,$2,$3,$4,$5,$1::text,repeat('d',64),'Synthetic zero opening state operation','1',$6,repeat('d',64))`,
          [randomUUID(),id,state,version,manifest,`FILE-COUNT-${warehouse}-BUSINESS`]);
        await m.query('UPDATE production_inventory_domain_states SET state=$2,version=$3 WHERE id=$1',[id,state,version]);
        if(state==='FENCED')await m.query(`INSERT INTO production_opening_domain_claims(domain_id,manifest_id,opening_receipt_id,scope_id,content_hash,claimed_by)
          VALUES($1,$2,$3,$4,repeat('d',64),'1')`,[id,manifest,openingReceipt,linkScope??'20000000-0000-0000-0000-000000000001']);
      }
      const receipt=writeOpening?await writeOpening(m,manifest):{synthetic:true,totalOpening:0,batches:[]};
      await m.query(`INSERT INTO production_opening_receipts(id,handover_ref,company_code,warehouse_code,scope_id,evidence_sha256,manifest,created_by,receipt${linkScope?',cutover_manifest_id':''})
        VALUES($1,$2,'COMP-A',$3,$6,repeat('d',64),$4,'1',$5${linkScope?',$7':''})`,[openingReceipt,`SYNTHETIC-ZERO-${manifest}`,warehouse,JSON.stringify({manifestId:manifest}),JSON.stringify(receipt),linkScope??'20000000-0000-0000-0000-000000000001',...(linkScope?[manifest]:[])]);
      await m.query(`UPDATE production_cutover_manifests SET state='APPLIED',version=version+1,applied_at=now(),receipt=$2 WHERE id=$1`,[manifest,JSON.stringify(receipt)]);
    });
  }
