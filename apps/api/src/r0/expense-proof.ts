import type { Catalog } from './catalog';
import type { Actor, Db } from './core';
import type { Doc } from './operations-store';

// Call after operationVisible. Never load the files themselves for a list response.
export async function expenseProofScopes(db: Db, company: string, docs: Doc[]) {
  const ids = docs.flatMap((d) => (d.data.file ? [d.data.file] : []));
  if (!ids.length) return new Map<string, string>();
  const rows: { id: string; anchor: string }[] = await db.query(
    `SELECT f.id, s.anchor FROM r0_files f JOIN r2_file_scope s ON s.file=f.id
     WHERE f.company=$1 AND f.id=ANY($2::uuid[])`,
    [company, ids],
  );
  return new Map(rows.map((r) => [r.id, r.anchor]));
}

export function expenseProofError(c: Catalog, actor: Actor, doc: Doc, scopes: Map<string, string>) {
  const v = doc.data.trade;
  const allowed = (id: string, kind: string) => {
    const r = c.index.get(id);
    return (
      r &&
      r.kind === kind &&
      r.company === doc.company &&
      c.active(r) &&
      c.can(actor, 'read', r) &&
      c.can(actor, 'attachment', r)
    );
  };
  if (v?.module !== '32' || !doc.data.file || !allowed(doc.anchor, 'warehouse')) return '无附件权限';
  if (doc.kind !== 't.beneficiary' && !allowed(v.project, 'project')) return '无项目凭据权限';
  if (v.account && !allowed(v.account, 'cash')) return '无资金凭据权限';
  if (scopes.get(doc.data.file) !== (v.account || doc.anchor)) return '凭据与单据范围不符';
  return undefined;
}
