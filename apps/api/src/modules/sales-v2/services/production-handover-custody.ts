import { ConflictException, ForbiddenException } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { hasPerm } from '../../../auth/permissions.util';
import type { StartCustodyDto, AcceptCustodyDto, ReturnCustodyDto, CloseCustodyDto } from '../dto/production-inbound-document.dto';
import { assertHandoverNotClaimedByRaw, lockProductionHandoverEvidence, productionContentHash } from './production-source-facts';

export type CustodyCommand =
  | (StartCustodyDto & {stage:'STARTED'})
  | (AcceptCustodyDto & {stage:'ACCEPTED'})
  | (ReturnCustodyDto & {stage:'RETURNED'})
  | (CloseCustodyDto & {stage:'CLOSED'});

interface Handover {
  id:string; company_code:string; house_code:string; production_date:string; scope_id:string;
  handover_ref:string; content_hash:string; state:string; version:number; created_by:string; confirmed_by:string;
  payload:{ warehouseCode:string; rawCollection?:unknown; sources:Array<{
    quantity:number; gradeCode:string; dailyLogId:number; reportHash:string; evidenceFileId:string; evidenceChecksum:string;
  }> };
}
export interface CustodyPart {
  dailyLogId:number; gradeCode:string; returnQty:number; retainedQty:number;
}
export interface CustodyEvent {
  id:string; stage:CustodyCommand['stage']; actor:string; quantity:number; location_code:string;
  source_hash:string; detail:{requestHash:string;parts?:CustodyPart[];reason?:string;evidence?:{evidenceFileId:string;evidenceChecksum:string}};
}
const stages = ['STARTED','ACCEPTED','RETURNED','CLOSED'] as const;

export function custodyEnabled() {
  return process.env.PHOENIX_FIRST_SITE_CUSTODY === '1';
}

export async function assertNotHeld(m:EntityManager, company:string, ref:string) {
  if (!custodyEnabled()) return; // Database guards also apply after the switch is disabled.
  const [held] = await m.query(`SELECT 1 FROM production_physical_handovers h
    JOIN production_handover_custody_events e ON e.handover_id=h.id
    WHERE h.company_code=$1 AND h.handover_ref=$2 AND h.state='CONFIRMED' LIMIT 1`, [company,ref]);
  if (held) throw new ConflictException('交接已单列保管，须独立复核退交');
}

// The caller holds the original house/day and handover locks and checked the owner and scope.
// Freeze the server-calculated split. A changed allocation must never silently redistribute a pending return.
export async function recordCustody(m:EntityManager,h:Handover,actor:string,permissions:string[],
  command:CustodyCommand|undefined, calculate:()=>Promise<CustodyPart[]|null>) {
  const stage = command?.stage;
  const permission = !stage ? 'V' : stage==='ACCEPTED' ? 'C' : stage==='CLOSED' ? 'A' : 'E';
  if (!hasPerm(permissions,'MENU_PROD_INBOUND',permission)) throw new ForbiddenException('缺少待核保管动作权限');
  const events:CustodyEvent[] = await m.query(`SELECT id,handover_id,stage,actor,quantity,location_code,source_hash,detail,occurred_at
    FROM production_handover_custody_events WHERE handover_id=$1 ORDER BY array_position(
      ARRAY['STARTED','ACCEPTED','RETURNED','CLOSED']::text[],stage)`,[h.id]);
  if (!command) {
    if (events.length || h.state!=='CONFIRMED' || h.payload.rawCollection || !custodyEnabled()) return {events};
    return {events,parts:await calculate()};
  }
  const original = h.payload.sources[0];
  if (!original || h.payload.rawCollection || !h.confirmed_by ||
      h.created_by===h.confirmed_by || h.content_hash!==command.contentHash ||
      h.version!==command.version+(h.state==='CANCELLED'?1:0)) {
    throw new ConflictException('只接受原版本、可逐项核对的交接');
  }
  const permitted = command.stage==='CLOSED' ? actor!==h.confirmed_by && actor!==h.created_by :
    actor===(command.stage==='ACCEPTED' ? h.created_by : h.confirmed_by);
  if (!permitted) throw new ForbiddenException('须由原收货人移交和退交、原制单人接管、第三人复核');
  const requestHash = productionContentHash(command);
  const previous = events.find(e=>e.stage===command.stage);
  if (previous) {
    if (previous.actor!==actor || previous.detail.requestHash!==requestHash) throw new ConflictException('已办理，原回执与请求不一致');
    return {events};
  }
  if (h.state!=='CONFIRMED' || stages[events.length]!==command.stage ||
      events.some((e,i)=>e.stage!==stages[i] || e.source_hash!==h.content_hash)) {
    throw new ConflictException('待核状态或交接摘要已改变');
  }
  await assertHandoverNotClaimedByRaw(m,h.company_code,h.handover_ref);
  const [claimed] = await m.query(`SELECT 1 FROM production_inbound_documents WHERE company_code=$1
    AND handover_ref=$2 AND kind='INBOUND' AND state<>'CANCELLED' LIMIT 1`,[h.company_code,h.handover_ref]);
  const parts=claimed?null:await calculate();
  if (!parts) throw new ConflictException('原交接已有入库单或超收依据不再成立');
  const quantity=parts.reduce((sum,row)=>sum+row.returnQty,0);
  const frozen=events[0]?.detail.parts;
  // Earlier whole-return records have no parts array. Keep their historical representation intact.
  if (events.some(e=>e.quantity!==quantity) || (frozen && productionContentHash(frozen)!==productionContentHash(parts)) ||
      (events.length && !frozen && (parts.length!==1 || quantity!==original.quantity))) {
    throw new ConflictException('原待核分段已改变');
  }
  const location = command.stage==='STARTED' ? command.locationCode : events[0].location_code;
  if (command.stage==='STARTED' || command.stage==='ACCEPTED') {
    const [active] = await m.query(`SELECT 1 FROM wms_locations l JOIN wms_zones z
      ON z.warehouse_code=l.warehouse_code AND z.zone_code=l.zone_code
      JOIN wms_warehouses w ON w.warehouse_code=l.warehouse_code
      WHERE w.company_code=$1 AND w.warehouse_code=$2 AND l.location_code=$3 AND w.status='ACTIVE'
        AND z.status IN ('ACTIVE','NORMAL') AND l.status IN ('ACTIVE','NORMAL') FOR SHARE OF w,z,l`,
      [h.company_code,h.payload.warehouseCode,location]);
    if (!active) throw new ConflictException('待核库位不在启用的仓区范围内');
  }
  if (command.stage==='ACCEPTED' && command.quantity!==quantity) throw new ConflictException('复点数量不符');
  const detail:CustodyEvent['detail']={requestHash};
  if (!events.length || frozen) detail.parts=parts;
  if (command.stage==='RETURNED') {
    if (!command.reason.trim() || h.payload.sources.some(s=>command.evidenceFileId===s.evidenceFileId)) throw new ConflictException('退交须填写依据并另附退交凭证');
    const evidence={evidenceFileId:command.evidenceFileId,evidenceChecksum:''};
    await lockProductionHandoverEvidence(m,{companyCode:h.company_code,houseCode:h.house_code},[evidence],actor);
    if (h.payload.sources.some(s=>s.evidenceChecksum===evidence.evidenceChecksum)) throw new ConflictException('退交凭证与原交接凭证内容重复');
    detail.reason=command.reason.trim();
    detail.evidence=evidence;
  }
  if (command.stage==='CLOSED') {
    const returned=events[2];
    if (returned.id!==command.returnEventId || !returned.detail.evidence || !returned.detail.reason ||
        returned.actor!==h.confirmed_by) throw new ConflictException('退交回执不匹配');
    const evidence=returned.detail.evidence;
    await lockProductionHandoverEvidence(m,{companyCode:h.company_code,houseCode:h.house_code},[evidence],returned.actor);
    if (!parts.some(p=>p.retainedQty>0)) await m.query(`INSERT INTO production_handover_cancellations(id,handover_id,original_hash,reason,evidence,actor)
      VALUES($1,$2,$3,$4,$5,$6)`,[randomUUID(),h.id,h.content_hash,returned.detail.reason,JSON.stringify([evidence]),actor]);
  }
  const [event] = await m.query(`INSERT INTO production_handover_custody_events
    (id,handover_id,stage,actor,quantity,location_code,source_hash,detail)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
    [randomUUID(),h.id,command.stage,actor,quantity,location,h.content_hash,JSON.stringify(detail)]);
  if (command.stage==='CLOSED' && !parts.some(p=>p.retainedQty>0)) {
    await m.query("UPDATE production_physical_handovers SET state='CANCELLED',version=version+1 WHERE id=$1",[h.id]);
  }
  return {events:[...events,event]};
}
