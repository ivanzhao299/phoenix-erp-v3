import { Actor, ensure, Item } from './core';
import { Doc } from './operations-store';
import { Business, meta } from './trade-store';

// A relief counter may count and nothing else. Keep the original author on the
// shift, sales and deposits, including after their account has been disabled.
export async function reliefChoices(t: Business, shop: Item, shift: Doc) {
  const { x, w } = t;
  const loc = x.c.index.get(shop.data.location);
  const zone = loc && x.c.index.get(loc.data.zone);
  if (!loc || !zone || !x.c.active(loc) || !x.c.active(zone) || zone.data.warehouse !== w.id ||
      zone.data.purpose !== '成品' || !x.c.can(x.a, 'attachment', loc)) return [];
  const permitted = (actor: Actor, role: 'shopLead' | 'pos') =>
    actor.office === 'MEMBER' && x.c.can(actor, 'read', zone) &&
    [w, shop, loc].every(r => x.c.can(actor, 'read', r) && x.c.can(actor, role, r));
  if (!permitted(x.a, 'shopLead')) return [];
  const candidates = x.users.filter(u => permitted(u, 'pos'));
  if (candidates.some(u => u.id === (shift.data.assignee || shift.author))) return [];
  const [original] = await x.db.query('SELECT person FROM r0_users WHERE id=$1', [shift.author]);
  if (!original?.person || x.a.person === original.person) return [];
  return candidates.filter(u => u.person !== original.person && u.person !== x.a.person &&
    x.c.can(u, 'attachment', loc)).map(({ id, label }) => ({ id, label }));
}

export async function independentCount(t: Business, shop: Item, shift: Doc) {
  const { x } = t;
  const counter = x.user(shift.data.assignee || shift.author);
  x.independent(x.a.id, counter.id);
  t.right('pos', counter);
  x.right(shop, 'pos', counter);
  if (shift.data.assignee) {
    t.location(shop.data.location, 'pos', '成品', counter);
    const [original] = await x.db.query('SELECT person FROM r0_users WHERE id=$1', [shift.author]);
    ensure(original?.person && ![counter.person, x.a.person].includes(original.person),
      '原经办、接手人和复核人须为不同自然人', 403);
  }
}

// Read the immutable decision and count steps even when the current document
// no longer carries the assignment. A later disabled account is still auditable.
export async function verifyRelief(t: Business, sources: Doc[]) {
  const shifts = sources.filter(d => d.kind === 't.shift' && d.stage === 'SEALED');
  if (!shifts.length) return;
  type Step = { doc: string; version: number; actor: string; snapshot: Doc };
  const steps: Step[] = await t.x.db.query(
    `SELECT doc,version,actor,snapshot FROM r1_steps
     WHERE doc=ANY($1::uuid[]) AND snapshot->'data'->>'assignee' IS NOT NULL ORDER BY version`,
    [shifts.map(d => d.id)],
  );
  const history = new Map<string, Step[]>();
  for (const step of steps) {
    const list = history.get(step.doc) || [];
    list.push(step);
    history.set(step.doc, list);
  }
  for (const d of shifts) {
    const h = history.get(d.id) || [];
    const r = d.data, v = meta(d);
    if (!h.length && !r.assignee && !v.reliefVersion && !r.assignedBy && !v.reliefFile) continue;
    const start = Number(v.reliefVersion);
    const decision = h.find(s => s.version === start);
    const count = h.at(-2), seal = h.at(-1);
    ensure(r.assignee && r.assignedBy && r.assignmentReason && v.reliefFile && v.recount === '1' &&
      new Set([r.assignee, r.assignedBy, d.author]).size === 3 && r.reviewer !== r.assignee &&
      decision && decision.actor === r.assignedBy && decision.snapshot.stage === 'OPEN' &&
      decision.snapshot.data.file === v.reliefFile && start >= 2 && start < d.version - 1 &&
      count?.actor === r.assignee && count.version === d.version - 1 && count.snapshot.stage === 'COUNTED' &&
      meta(count.snapshot).actual === v.actual && meta(count.snapshot).difference === '0' &&
      seal?.version === d.version && seal.actor === r.reviewer && seal.snapshot.stage === 'SEALED' &&
      h.filter(s => s.version >= start).length === d.version - start + 1 &&
      h.every(s => s.version < start || (s.snapshot.author === d.author &&
        s.snapshot.data.assignee === r.assignee && s.snapshot.data.assignedBy === r.assignedBy &&
        s.snapshot.data.assignmentReason === r.assignmentReason && meta(s.snapshot).reliefVersion === v.reliefVersion &&
        meta(s.snapshot).reliefFile === v.reliefFile)), '代点记录、凭证或独立封班不符');
  }
}
