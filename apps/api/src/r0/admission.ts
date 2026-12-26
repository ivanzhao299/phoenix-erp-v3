import { ensure, field, hash, Item } from './core';
import { Operations, wholeInventory } from './operations-store';
import { DailyRun, preflight } from './preflight';

// A disabled login is still a historical signer of an opening or daily seal.
// Resolve only the necessary people, never expose the roster or personal identifiers.
export async function admissionSigners(x: Operations, warehouses: Item[]) {
  const allowed = new Set(warehouses.map((w) => w.id));
  const signers = new Map(x.users.map((u) => [u.id, u.person]));
  const missing = new Set<string>();
  for (const d of x.docs) {
    if (!allowed.has(d.anchor) || !['opening', 'close'].includes(d.kind)) continue;
    for (const id of [d.author, d.data.reviewer]) if (id && !signers.has(id)) missing.add(id);
  }
  if (missing.size) {
    const prior = await x.db.query('SELECT id,person FROM r0_users WHERE id::text=ANY($1::text[])', [
      [...missing],
    ]);
    for (const row of prior) signers.set(row.id, row.person);
  }
  return signers;
}

type Duty = 'stock' | 'admissionBusiness' | 'admissionFinance';
function permitted(x: Operations, w: Item, id: string | undefined, duty: Duty) {
  const u = x.users.find((actor) => actor.id === id);
  return (
    !!u && u.office === 'MEMBER' && wholeInventory(x.c, u, w) && x.c.can(u, 'close', w) && x.c.can(u, duty, w)
  );
}
export function admissionView(
  x: Operations,
  w: Item,
  runs: DailyRun[],
  signers: ReadonlyMap<string, string>,
) {
  if (!wholeInventory(x.c, x.a, w)) return;
  const assessment = preflight(x, w, runs, signers);
  if (!assessment) return;
  const { evidence, ...current } = assessment;
  const history = x.docs
    .filter((d) => d.kind === 'admission' && d.anchor === w.id && d.company === w.company)
    .sort((l, r) => r.data.evaluation!.edition - l.data.evaluation!.edition);
  const label = (id?: string) => id && (x.users.find((u) => u.id === id)?.label || '历史经办');
  const entries = history.map((d, i) => {
    const actors = [d.author, d.data.signer, d.data.reviewer].filter((id): id is string => !!id);
    const people = actors.map((id) => x.users.find((u) => u.id === id)?.person);
    const intact = !!d.data.basis && hash(d.data.basis) === d.data.digest;
    const valid =
      i === 0 &&
      intact &&
      current.digest === d.data.digest &&
      people.every(Boolean) &&
      new Set(people).size === actors.length &&
      permitted(x, w, d.author, 'stock') &&
      (!d.data.signer || permitted(x, w, d.data.signer, 'admissionBusiness')) &&
      (!d.data.reviewer || permitted(x, w, d.data.reviewer, 'admissionFinance'));
    const independent = !people.includes(x.a.person);
    return {
      id: d.id,
      code: d.code,
      version: d.version,
      stage: d.stage,
      digest: d.data.digest,
      day: d.data.day,
      changedAt: d.changed_at,
      ...d.data.evaluation!,
      maker: label(d.author),
      business: label(d.data.signer),
      finance: label(d.data.reviewer),
      intact,
      current: valid,
      signed: valid && current.ready && d.stage === 'SIGNED' && !!d.data.signer && !!d.data.reviewer,
      businessAllowed:
        valid &&
        current.ready &&
        independent &&
        d.stage === 'FROZEN' &&
        permitted(x, w, x.a.id, 'admissionBusiness'),
      financeAllowed:
        valid &&
        current.ready &&
        independent &&
        d.stage === 'BUSINESS_SIGNED' &&
        !!d.data.signer &&
        permitted(x, w, x.a.id, 'admissionFinance'),
    };
  });
  const canRecord = !entries[0]?.current && permitted(x, w, x.a.id, 'stock');
  return { evidence, board: { ...current, entries, canRecord, eligible: entries[0]?.signed === true } };
}

export async function recordAdmission(x: Operations) {
  const { b, a } = x;
  const w = x.item(b.warehouse, 'warehouse');
  x.right(w, 'close');
  ensure(wholeInventory(x.c, a, w), '准入需要全仓品目和库位权限', 403);
  const runs: DailyRun[] = await x.db.query(
    "SELECT warehouse,day::text,mode,at_time,result->>'digest' AS digest FROM r1_runs WHERE warehouse=$1",
    [w.id],
  );
  const assessment = admissionView(x, w, runs, await admissionSigners(x, [w]));
  ensure(assessment, '准入依赖超出查看范围', 403);
  const { board: view, evidence } = assessment;
  const reason = field(b.reason, '签认或评估依据');
  ensure(view.digest === b.digest, '准入依据已变化，请刷新并重新评估');
  const last = view.entries[0];
  if (b.op === 'recordAdmission') {
    x.right(w, 'stock');
    ensure(view.canRecord && b.previous === (last?.id ?? null), '已有新评估，请刷新');
    return x.create('admission', view.ready ? 'FROZEN' : 'HELD', w, {
      reason,
      day: view.day,
      digest: view.digest,
      basis: evidence,
      evaluation: { edition: (last?.edition ?? 0) + 1, checks: view.checks },
    });
  }
  const business = b.op === 'signAdmissionBusiness';
  ensure(business || b.op === 'signAdmissionFinance', '无效的签认岗位', 400);
  x.right(w, business ? 'admissionBusiness' : 'admissionFinance');
  const d = x.current('admission', business ? 'FROZEN' : 'BUSINESS_SIGNED');
  ensure(view.ready && last?.current && last.id === d.id && d.anchor === w.id, '请对最新合格评估签认');
  if (business) {
    x.independent(a.id, d.author);
    ensure(last.businessAllowed, '需要独立业务签认', 403);
    return x.change(d, 'BUSINESS_SIGNED', { signer: a.id, signProof: reason });
  }
  x.independent(a.id, d.author, d.data.signer);
  ensure(last.financeAllowed, '需要独立财务签认', 403);
  return x.change(d, 'SIGNED', { reviewer: a.id, proof: reason });
}
