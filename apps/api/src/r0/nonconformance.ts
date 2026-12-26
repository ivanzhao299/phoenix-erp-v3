import { Actor, ensure, event, field, uuid } from './core';
import { Doc, Operations, operationVisible, qualityRight, units } from './operations-store';

// Nonconformance is an audit trail for a specific approved isolation decision.
// Only stock() can move the lot, even after the report has been resolved.
function visible(x: Operations, d: Doc) {
  return operationVisible(x.c, x.a, d, x.docs);
}
function eligible(x: Operations, d: Doc, who: Actor) {
  // Candidates need rights on the source, never visibility of the previous assignee's report.
  const source = d.kind === 'ncr' ? x.docs.find((s) => s.id === d.data.ref && s.kind === 'inspection') : d;
  return (
    who.office === 'MEMBER' &&
    !!source &&
    qualityRight(x.c, who, source, 'stock') &&
    operationVisible(x.c, who, source, x.docs)
  );
}
const isolated = (d: Doc) =>
  d.kind === 'inspection' && d.stage === 'APPLIED' && ['FROZEN', 'DAMAGED'].includes(d.data.to || '');

export function reportActions(x: Operations, d: Doc) {
  const { a, c } = x;
  const actions: string[] = [];
  if (
    isolated(d) &&
    qualityRight(c, a, d, 'inspect') &&
    !x.docs.some((r) => r.kind === 'ncr' && r.data.ref === d.id)
  ) {
    actions.push('openNcr');
  } else if (d.kind === 'ncr') {
    if (d.stage === 'NCR_ASSIGNED') {
      if (a.id === d.data.assignee && eligible(x, d, a)) actions.push('correctNcr');
      if (qualityRight(c, a, d, 'inspect')) actions.push('assignNcr');
    }
    if (
      d.stage === 'NCR_REVIEW' &&
      qualityRight(c, a, d, 'release') &&
      [d.author, d.data.assignee, d.data.assignedBy].every(
        (id) => x.users.find((u) => u.id === id)?.person !== a.person,
      )
    )
      actions.push('closeNcr', 'returnNcr');
  }
  if (!actions.length) return {};
  if (!actions.includes('openNcr') && !actions.includes('assignNcr')) return { actions };
  const maker = d.kind === 'ncr' ? x.users.find((u) => u.id === d.author)?.person : a.person;
  const owners = x.users
    .filter(
      (u) => u.person !== a.person && u.person !== maker && u.id !== d.data.assignee && eligible(x, d, u),
    )
    .map((u) => ({ id: u.id, label: u.label }));
  return { actions, owners };
}

// Disabled accounts lose all actions, but their identities still matter for separation of duties.
async function separate(x: Operations, person: string, ...ids: (string | undefined)[]) {
  const unique = [...new Set(ids)];
  const prior = await x.db.query('SELECT person FROM r0_users WHERE id = ANY($1::uuid[])', [unique]);
  ensure(
    prior.length === unique.length && prior.every((u: { person: string }) => u.person !== person),
    '需要不同自然人独立办理',
    403,
  );
}

function accessible(x: Operations, kind: string, id: unknown) {
  const key = uuid(id);
  const d = x.docs.find((row) => row.id === key && row.kind === kind);
  ensure(d && visible(x, d), '无权核对该质量记录', 403);
  return d;
}
export async function reportAction(x: Operations) {
  const { a, c, b } = x;
  const open = b.op === 'openNcr';
  const d = accessible(x, open ? 'inspection' : 'ncr', b.id);
  ensure(d.version === units(b.version), '质量记录版本已变化');
  const w = x.item(d.anchor, 'warehouse', d.company);
  const loc = x.item(d.data.location, 'location', d.company);
  x.item(d.data.sku, 'sku', d.company);
  ensure(c.contains(loc, w.id), '库位不属于隔离仓');
  const reason = field(b.reason, '问题、纠正或复核依据', 300);
  if (open || b.op === 'assignNcr') {
    ensure(qualityRight(c, a, d, 'inspect'), '无权登记或分派不合格报告', 403);
    if (open) {
      ensure(
        isolated(d) && !x.docs.some((r) => r.kind === 'ncr' && r.data.ref === d.id),
        '需要尚未登记的隔离单',
      );
      const [balance] = await x.db.query(
        `SELECT b.qty FROM inv_batches b JOIN inv_ledger entry USING (lot,location,status)
         WHERE b.lot=$1 AND b.location=$2 AND b.status=$3 AND entry.doc=$4 AND entry.version=$5 AND entry.qty=$6
           AND NOT EXISTS (SELECT 1 FROM inv_ledger spent WHERE spent.lot=b.lot AND spent.location=b.location
             AND spent.status=b.status AND spent.seq>entry.seq AND spent.qty<0)`,
        [d.data.lot, loc.id, d.data.to, d.id, d.version, d.data.qty],
      );
      ensure(Number(balance?.qty) >= units(d.data.qty), '隔离数量已发生变化');
    } else ensure(d.stage === 'NCR_ASSIGNED', '当前状态不可改派');
    const owner = x.user(uuid(b.assignee));
    ensure(
      reportActions(x, d).owners?.some((u) => u.id === owner.id),
      '请选择本范围独立的纠正人',
      403,
    );
    if (!open) await separate(x, owner.person, d.author);
    const assignment = { assignee: owner.id, assignedBy: a.id };
    if (!open) return x.change(d, 'NCR_ASSIGNED', { ...assignment, assignmentReason: reason });
    const { sku, location, type, lot, qty, to } = d.data;
    return x.create('ncr', 'NCR_ASSIGNED', w, {
      ref: d.id,
      referenceVersion: d.version,
      sku,
      location,
      type,
      lot,
      qty,
      to,
      reason,
      ...assignment,
    });
  }
  if (b.op === 'correctNcr') {
    ensure(d.stage === 'NCR_ASSIGNED', '当前状态不可提交纠正');
    ensure(a.id === d.data.assignee && eligible(x, d, a), '仅获派人员可提交纠正', 403);
    await separate(x, a.person, d.author, d.data.assignedBy);
    return x.change(d, 'NCR_REVIEW', { correction: reason, proof: field(b.proof, '纠正凭据', 300) });
  }
  ensure(d.stage === 'NCR_REVIEW', '当前状态不可复核');
  ensure(qualityRight(c, a, d, 'release'), '无复核权限', 403);
  await separate(x, a.person, d.data.assignee, d.author, d.data.assignedBy);
  if (b.op === 'returnNcr')
    return x.change(d, 'NCR_ASSIGNED', { returnReason: reason, correction: '', proof: '' });
  ensure(b.op === 'closeNcr' && eligible(x, d, x.user(d.data.assignee)), '纠正人授权已变化，请退回改派', 403);
  return x.change(d, 'NCR_CLOSED', { reviewer: a.id, signProof: reason });
}

export async function reportRead(x: Operations) {
  const { a, b, c } = x;
  if (b.action === 'ncrDetail') {
    const d = accessible(x, 'ncr', b.id);
    return {
      code: d.code,
      version: d.version,
      stage: d.stage,
      qty: d.data.qty,
      source: accessible(x, 'inspection', d.data.ref).code,
      reason: d.data.reason,
      correction: d.data.correction || undefined,
      review: d.data.signProof,
    };
  }
  const denied = '选择已变化或无权导出不合格报告';
  ensure(Array.isArray(b.selection) && b.selection.length > 0 && b.selection.length <= 500, denied, 403);
  const ids = new Set(b.selection.map(uuid));
  const docs = x.docs.filter((d) => d.kind === 'ncr' && ids.has(d.id));
  ensure(
    ids.size === b.selection.length &&
      docs.length === ids.size &&
      new Set(docs.map((d) => d.company)).size === 1,
    denied,
    403,
  );
  const rows = docs.map((d) => {
    ensure(visible(x, d) && qualityRight(c, a, d, 'inspect'), denied, 403);
    const source = accessible(x, 'inspection', d.data.ref);
    for (const id of [
      d.anchor,
      d.data.location,
      d.data.sku,
      source.data.standard,
      ...(source.data.measures ?? []).map((m) => m.id),
    ]) {
      if (!id) continue;
      const item = c.index.get(id);
      ensure(item && item.company === d.company && c.can(a, 'export', item), denied, 403);
    }
    return {
      code: d.code,
      source: source.code,
      version: d.version,
      stage: d.stage,
      type: d.data.type,
      qty: d.data.qty,
    };
  });
  await event(x.db, a.id, 'ncr-export', docs[0].company, x.trace, 'OK', {
    documents: docs.map((d) => ({ id: d.id, version: d.version })),
  });
  return { count: rows.length, open: rows.filter((r) => r.stage !== 'NCR_CLOSED').length, rows };
}
