import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { isUUID } from 'class-validator';
import type { DataScopeContext } from '../org/services/data-scope.service';
import { EntityManager } from 'typeorm';

type Command = { action: 'APPLY' | 'REVOKE'; requestId: string; previousId: string; evidenceHash: string; reason: string };

export function stockAdministrator(user: { userId?: string; id?: string; roles?: string[]; role?: string; impersonatedBy?: unknown }, global: boolean): string {
  const actor = String(user?.userId ?? user?.id ?? '').trim();
  if (!global || user?.impersonatedBy || !actor || !(user?.role === 'ROLE_ADMIN' || (Array.isArray(user?.roles) && user.roles.includes('ROLE_ADMIN')))) {
    throw new ForbiddenException('需要全局库存管理员身份');
  }
  return actor;
}

// The digest binds every matched line, its original journal identity and the historical ownership evidence.
// No prices, authorization scopes or source postings are rewritten by a correction.
const evidenceSql = `
  WITH lines AS (
    SELECT l.id, l.batch_no, l.sku_code, l.unit, l.qty_change, l.created_at, l.warehouse_code,
      b.company_code AS candidate, b.created_at AS batch_created, w.created_at AS warehouse_created,
      w.updated_at AS warehouse_updated, to_jsonb(w)->>'effective_date' AS effective_date,
      to_jsonb(w)->>'expire_date' AS expire_date,
      (SELECT jsonb_agg(jsonb_build_array(a.id,a.created_at,a.qty_change,a.change_type,a.company_code,a.warehouse_code)
          ORDER BY a.id) FROM inv_ledger a WHERE a.batch_no=l.batch_no AND a.qty_change>0) AS origins,
      (SELECT jsonb_agg(jsonb_build_array(i.id,i.product_code,i.qty,i.actual_qty,to_jsonb(i)->>'warehouse_code',i.batch_no)
          ORDER BY i.id) FROM wms_outbound_items i WHERE i.outbound_no=l.ref_no AND i.product_code=l.sku_code) AS items,
      (l.change_type='SALE_OUTBOUND' AND l.company_code IS NULL AND l.qty_change<0
        AND l.sku_code=b.sku_code AND l.unit=b.unit AND l.warehouse_code=b.warehouse_code
        AND b.company_code=w.company_code AND btrim(b.company_code) NOT IN ('','ALL')
        AND (to_jsonb(w)->>'effective_date')::date<=l.created_at::date
        AND (to_jsonb(w)->>'expire_date' IS NULL OR (to_jsonb(w)->>'expire_date')::date>=l.created_at::date)
        AND w.created_at<=l.created_at AND w.updated_at<=l.created_at AND b.created_at<=l.created_at
        AND EXISTS (SELECT FROM inv_ledger a WHERE a.batch_no=l.batch_no AND a.qty_change>0
          AND a.change_type IN ('PURCHASE_INBOUND','PRODUCTION_INBOUND') AND a.created_at<=l.created_at
          AND a.company_code=b.company_code AND a.warehouse_code=b.warehouse_code)
        AND NOT EXISTS (SELECT FROM inv_ledger a WHERE a.batch_no=l.batch_no AND a.qty_change>0
          AND (a.company_code IS DISTINCT FROM b.company_code OR a.warehouse_code IS DISTINCT FROM b.warehouse_code
            OR a.created_at IS NULL OR a.created_at>l.created_at))
        AND o.status='DONE' AND o.type='SALE' AND o.company_code IS NULL
        AND o.warehouse_code=l.warehouse_code AND o.updated_at=l.created_at
        AND (SELECT count(*) FROM wms_outbound_items i WHERE i.outbound_no=l.ref_no
          AND i.product_code=l.sku_code AND i.qty=-l.qty_change AND i.actual_qty=i.qty
          AND (to_jsonb(i)->>'warehouse_code' IS NULL OR to_jsonb(i)->>'warehouse_code'=l.warehouse_code)
          AND (i.batch_no IS NULL OR i.batch_no=l.batch_no))=1) IS TRUE AS matched
    FROM inv_ledger l JOIN wms_outbound o ON o.outbound_no=l.ref_no
    LEFT JOIN inv_batches b ON b.batch_no=l.batch_no
    LEFT JOIN wms_warehouses w ON w.warehouse_code=l.warehouse_code
    WHERE l.ref_no=$1
  )
  SELECT min(candidate) AS candidate, count(*)::int AS lines,
    (bool_and(matched) AND count(DISTINCT candidate)=1 AND count(*)=count(DISTINCT id)
      AND count(*)=count(DISTINCT sku_code)
      AND count(*)=(SELECT count(*) FROM wms_outbound_items WHERE outbound_no=$1)
      AND -sum(qty_change)=(SELECT qty FROM wms_outbound WHERE outbound_no=$1)) IS TRUE AS eligible,
    jsonb_build_object('document',$1::text,'lines',jsonb_agg(to_jsonb(lines) ORDER BY id))::text AS evidence
    FROM lines`;

type OwnerProjection = {
  outbound_no: string; warehouse_code: string; company_code: string;
  action: 'APPLY' | 'REVOKE'; valid: boolean; ledger_ids: string[];
};

// Only the latest event per document is considered. Apply scope AFTER selecting it so a
// later revocation or change of owner can never uncover an older in-scope grant.
export async function reportSaleOwners(db: EntityManager, documents: string[],
  companies: string[] | null, warehouses: string[] | null): Promise<OwnerProjection[]> {
  if (!documents.length || companies?.length === 0 || warehouses?.length === 0) return [];
  // The API may start before the additive journal migration is applied.
  const [schema] = await db.query("SELECT to_regclass('wms_outbound_owner_events') IS NOT NULL AS ready");
  if (!schema?.ready) return [];
  // Preview and journal use UTC for the exact same serialized evidence.
  await db.query("SET LOCAL TIME ZONE 'UTC'");
  const facts = evidenceSql.replaceAll('$1', 'owner_event.outbound_no');
  return db.query(`WITH latest AS (
    SELECT DISTINCT ON (outbound_no) outbound_no,company_code,evidence_hash,evidence,action
    FROM wms_outbound_owner_events WHERE outbound_no=ANY($1::text[]) ORDER BY outbound_no,id DESC
  )
  SELECT owner_event.outbound_no,owner_event.company_code,owner_event.action,doc.warehouse_code,
    (proof.eligible AND proof.candidate=owner_event.company_code
      AND proof.evidence::jsonb=owner_event.evidence
      AND encode(sha256(convert_to(proof.evidence,'UTF8')),'hex')=owner_event.evidence_hash) IS TRUE AS valid,
    ARRAY(SELECT line->>'id' FROM jsonb_array_elements(owner_event.evidence->'lines') line) AS ledger_ids
  FROM latest owner_event JOIN wms_outbound doc ON doc.outbound_no=owner_event.outbound_no
  CROSS JOIN LATERAL (${facts}) proof
  WHERE ($2::text[] IS NULL OR owner_event.company_code=ANY($2))
    AND ($3::text[] IS NULL OR doc.warehouse_code=ANY($3))`, [documents,companies,warehouses]);
}

type ReportRow = { id: string | number; company_code?: string | null; warehouse_code?: string;
  outbound_no?: string; ref_no?: string; change_type?: string; type?: string; status?: string };

// Page rows have already passed the original menu, document and warehouse checks.
// Never replace the original company, add rows, or expose the actor, reason or evidence.
export async function presentSaleOwners(em: EntityManager, rows: ReportRow[], scope: DataScopeContext, ledger: boolean) {
  const candidates = rows.filter(r => r.company_code === null && r.warehouse_code &&
    (ledger ? r.change_type === 'SALE_OUTBOUND' && r.ref_no : r.type === 'SALE' && r.status === 'DONE' && r.outbound_no));
  if (!candidates.length) return rows;
  const no = (row: ReportRow) => String(ledger ? row.ref_no : row.outbound_no);
  const owners = await em.transaction('REPEATABLE READ', db => reportSaleOwners(db, [...new Set(candidates.map(no))],
    scope.isGlobal ? null : scope.allowedCompanyCodes ?? [], scope.isGlobal ? null : scope.allowedWarehouseCodes ?? []));
  const byNo = new Map(owners.map(o => [o.outbound_no,o]));
  for (const row of candidates) {
    const event = byNo.get(no(row));
    const linked = event && row.warehouse_code === event.warehouse_code && (!ledger || event.ledger_ids.includes(String(row.id)));
    const status = !linked ? 'HOLD' : event.action === 'REVOKE' ? 'REVOKED' : event.valid ? 'APPLIED' : 'STALE';
    Object.assign(row, { ownership_status: status, reviewed_company_code: status === 'APPLIED' ? event?.company_code : null });
  }
  return rows;
}

function validate(cmd: Command) {
  if (!cmd || !['APPLY','REVOKE'].includes(cmd.action) || !isUUID(cmd.requestId, '4')
    || typeof cmd.previousId !== 'string' || !/^(0|[1-9]\d{0,18})$/.test(cmd.previousId)
    || typeof cmd.evidenceHash !== 'string' || !/^[a-f0-9]{64}$/.test(cmd.evidenceHash)
    || typeof cmd.reason !== 'string' || !cmd.reason.trim() || cmd.reason.length > 500
    || Object.keys(cmd).some(k => !['action','requestId','previousId','evidenceHash','reason'].includes(k))) {
    throw new BadRequestException('纠正参数无效，禁止指定公司或操作者');
  }
}

export async function outboundOwnership(em: EntityManager, no: string, actor: string, cmd?: Command) {
  if (cmd !== undefined) validate(cmd);
  return em.transaction(cmd ? 'READ COMMITTED' : 'REPEATABLE READ', async db => {
    await db.query("SET LOCAL TIME ZONE 'UTC'");
    const [doc] = await db.query(`SELECT outbound_no FROM wms_outbound WHERE outbound_no=$1 ${cmd ? 'FOR UPDATE' : ''}`,[no]);
    if (!doc) throw new NotFoundException('出库单不存在');
    if (cmd) {
      const [prior] = await db.query('SELECT * FROM wms_outbound_owner_events WHERE request_id=$1',[cmd.requestId]);
      if (prior) {
        if (prior.outbound_no !== no || prior.actor !== actor || prior.action !== cmd.action
          || prior.previous_id !== cmd.previousId || prior.evidence_hash !== cmd.evidenceHash || prior.reason !== cmd.reason.trim()) {
          throw new ConflictException('请求标识冲突');
        }
        return { eventId: prior.id, replay: true };
      }
      await db.query('SELECT id FROM wms_outbound_items WHERE outbound_no=$1 ORDER BY id FOR SHARE',[no]);
      await db.query('SELECT id FROM inv_ledger WHERE ref_no=$1 ORDER BY id FOR SHARE',[no]);
      await db.query(`SELECT b.batch_no FROM inv_batches b JOIN wms_warehouses w USING(warehouse_code)
        WHERE b.batch_no IN (SELECT batch_no FROM inv_ledger WHERE ref_no=$1)
        ORDER BY b.batch_no FOR SHARE OF b,w`,[no]);
      await db.query(`SELECT id FROM inv_ledger WHERE batch_no IN (SELECT batch_no FROM inv_ledger WHERE ref_no=$1)
        AND qty_change>0 ORDER BY id FOR SHARE`,[no]);
    }
    const [latest] = await db.query('SELECT * FROM wms_outbound_owner_events WHERE outbound_no=$1 ORDER BY id DESC LIMIT 1',[no]);
    const [facts] = await db.query(evidenceSql,[no]);
    const hash = createHash('sha256').update(facts.evidence).digest('hex');
    const previousId = latest?.id ?? '0';
    const applied = latest?.action === 'APPLY';
    const valid = facts.eligible && latest?.evidence_hash === hash && latest.company_code === facts.candidate;
    if (!cmd) return {
      previousId, evidenceHash: hash, lines: facts.lines,
      status: applied ? valid ? 'APPLIED' : 'STALE' : facts.eligible ? 'ELIGIBLE' : 'HOLD',
      candidate: facts.eligible ? facts.candidate : null,
      effectiveCompany: applied && valid ? latest.company_code : null,
    };
    if (cmd.previousId !== previousId || cmd.evidenceHash !== hash || (cmd.action === 'APPLY' ? applied || !facts.eligible : !applied)) {
      throw new ConflictException('证据不足、状态已变或需重新预览');
    }
    const [event] = await db.query(`INSERT INTO wms_outbound_owner_events
      (outbound_no,previous_id,request_id,action,company_code,evidence_hash,evidence,actor,reason)
      VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9) RETURNING id`,
    [no,previousId,cmd.requestId,cmd.action,applied ? latest.company_code : facts.candidate,hash,facts.evidence,actor,cmd.reason.trim()]);
    return { eventId: event.id, replay: false };
  });
}
