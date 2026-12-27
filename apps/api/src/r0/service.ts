import { fxProofs } from './fx-quotes';
import { expenseProofError, expenseProofScopes } from './expense-proof';
import { registeredTrials } from './trial-registry';
import { operations } from './operations';
import { operationVisible } from './operations-store';
import { checkedAttachment } from './attachments';
import { dates, policyAt } from './calendar';
export { dates } from './calendar';
import { randomUUID } from 'node:crypto';
import { Actor, Db, employed, ensure, event, field, hash, Item, uuid, Entry } from './core';
import { Catalog, links } from './catalog';
import { Body, sessionCommand } from './identity';
import { auditRows, decide, eligible, freeze, pendingFile, submit, view } from './workflow';

const direct = [
  'opsBoard',
  'fxBoard',
  'groupBoard',
  'retailBoard',
  'expenseBoard',
  'monitorBoard',
  'tradeBoard',
  'opsReceipt',
  'ncrDetail',
  'ncrExport',
  'inspectionExport',
  'factorBegin',
  'factorFinish',
  'factorRequest',
  'view',
  'history',
  'file',
  'download',
  'password',
  'logout',
  'reinvite',
  'preflight',
  'dates',
  'convert',
  'checkReference',
];
function attachmentCompany(c: Catalog, a: Actor, b: Body) {
  const supplier = {
    id: '',
    company: uuid(b.company),
    kind: 'supplier',
    state: 'ACTIVE',
    data: {},
    version: 0,
  };
  const anchor = b.anchor ? c.index.get(uuid(b.anchor)) : undefined;
  const owner = b.anchor ? anchor : supplier;
  ensure(
    owner &&
      owner.company === supplier.company &&
      (!b.anchor ||
        (anchor &&
          (anchor.kind === 'supplier' ||
            (c.operations &&
              a.office === 'MEMBER' &&
              (['house', 'warehouse', 'location'].includes(anchor.kind) ||
                (c.trading && anchor.kind === 'cash' && c.can(a, 'treasury', anchor))))) &&
          c.active(anchor))) &&
      c.can(a, 'attachment', owner) &&
      c.can(a, 'read', owner),
    '无附件权限',
    403,
  );
  return supplier.company;
}
async function execute(db: Db, c: Catalog, a: Actor, b: Body, trace: string, checkOnly = false) {
  switch (b.action) {
    case 'ops':
    case 'opsBoard':
    case 'groupBoard':
    case 'fxBoard':
    case 'retailBoard':
    case 'expenseBoard':
    case 'monitorBoard':
    case 'tradeBoard':
    case 'opsReceipt':
    case 'ncrDetail':
    case 'ncrExport':
    case 'inspectionExport':
      return operations(db, c, a, b, trace);
    case 'view':
      return { ...(await view(db, a, c)), operations: c.operations, trading: c.trading,
        trials: c.trading && a.office === 'MEMBER' ? await registeredTrials(db) : [] };
    case 'draft':
    case 'submit':
    case 'preflight':
      return submit(db, a, c, b, trace);
    case 'withdraw':
    case 'approve':
    case 'reject':
      return decide(db, a, c, b, trace);
    case 'freeze':
      return freeze(db, a, c, b, trace);
    case 'factorRequest':
    case 'factorApprove':
    case 'factorBegin':
    case 'factorFinish':
    case 'logout':
    case 'revoke':
    case 'disable':
    case 'archive':
    case 'unlock':
    case 'password':
    case 'reinvite':
      return sessionCommand(db, a, b, trace);
    case 'reassign':
    case 'claim':
    case 'fixed':
    case 'recheck': {
      const r = c.index.get(uuid(b.id));
      const recheck = b.action === 'recheck' || b.action === 'reassign';
      ensure(r && c.can(a, 'read', r) && c.can(a, recheck ? 'review' : 'edit', r), '超出质量处理范围', 403);
      const [issue] = await db.query(
        'SELECT q.*,u.person FROM r0_quality q JOIN r0_users u ON u.id=q.owner_id WHERE q.record_id=$1',
        [r.id],
      );
      ensure((issue?.version || 0) === b.version, '处理记录已变化');
      const reason = field(b.reason, '处理记录', 300);
      if (b.action === 'reassign') {
        const [next] = await db.query(
          `SELECT id,person,office FROM r0_users u WHERE id=$1 AND status='ACTIVE' AND ${employed}`,
          [uuid(b.member)],
        );
        ensure(
          issue?.state === 'ASSIGNED' &&
            next &&
            next.person !== issue.person &&
            c.can(next, 'read', r) &&
            c.can(next, 'edit', r),
          '责任人无效或超出范围',
          403,
        );
        await db.query(
          'UPDATE r0_quality SET owner_id=$1,reason=$2,version=version+1,changed_at=now() WHERE record_id=$3',
          [next.id, reason, r.id],
        );
        await event(db, a.id, 'reassign', r.id, trace, 'OK', {
          previous: issue.owner_id,
          next: next.id,
          reason,
        });
      } else if (b.action === 'claim') {
        ensure(!eligible(c, r) && (!issue || issue.state === 'CLOSED'), '问题已分派或无需处理');
        await db.query(
          `INSERT INTO r0_quality(record_id,owner_id,state,reason,version) VALUES($1,$2,'ASSIGNED',$3,1)
          ON CONFLICT(record_id) DO UPDATE SET owner_id=$2,state='ASSIGNED',reason=$3,version=r0_quality.version+1,changed_at=now()`,
          [r.id, a.id, reason],
        );
      } else {
        ensure(issue && eligible(c, r), '请先修正档案并通过准入复检');
        ensure(
          recheck
            ? issue.state === 'FIXED' && issue.person !== a.person
            : issue.state === 'ASSIGNED' && issue.owner_id === a.id,
          '处理阶段或责任人不匹配',
          403,
        );
        await db.query(
          'UPDATE r0_quality SET state=$1,reason=$2,version=version+1,changed_at=now() WHERE record_id=$3',
          [recheck ? 'CLOSED' : 'FIXED', reason, r.id],
        );
      }
      return { id: r.id };
    }
    case 'seen':
      await db.query('UPDATE r0_inbox SET seen_at=now() WHERE uid=$1 AND event=$2', [
        a.id,
        field(b.id, '通知'),
      ]);
      return { ok: true };
    case 'dates':
    case 'number': {
      const company = c.index.get(uuid(b.company));
      ensure(
        company?.kind === 'company' && c.active(company) && c.can(a, 'read', company),
        '公司不可用',
        403,
      );
      const station = b.station ? c.index.get(uuid(b.station)) : undefined;
      if (b.station)
        ensure(
          station?.kind === 'station' &&
            station.company === company.id &&
            c.active(station) &&
            c.can(a, 'read', station),
          '场站不可用',
          403,
        );
      const time = b.action === 'dates' ? new Date(field(b.time, '时刻')) : new Date();
      ensure(Number.isFinite(time.getTime()), '日期无效', 400);
      const days = policyAt(c, company, station, time);
      if (b.action === 'dates') return days;
      ensure(a.office === 'CONFIG', '只允许管理单据编号', 403);
      const year = Number(days.inventory.slice(0, 4));
      const [serial] = await db.query(
        `INSERT INTO r0_numbers(company,kind,year,last_no) VALUES ($1,'MD',$2,1)
        ON CONFLICT(company,kind,year) DO UPDATE SET last_no=r0_numbers.last_no+1 RETURNING last_no`,
        [company.id, year],
      );
      return { number: company.code + '-MD-' + year + '-' + String(serial.last_no).padStart(6, '0') };
    }
    case 'history':
    case 'checkReference': {
      const r = c.index.get(uuid(b.id));
      ensure(r && c.can(a, 'read', r), '无权查看', 403);
      if (b.action === 'checkReference') {
        const company = c.index.get(r.company);
        ensure(
          company &&
            b.businessDate === dates(company.data.timezone, company.data.cutoff, new Date()).inventory,
          'R0 只接受公司当地当日引用',
        );
        ensure(
          r.company === b.company && r.kind === b.kind && r.version === b.version && eligible(c, r),
          '引用已变更或不可用于业务',
        );
        return { id: r.id, version: r.version, code: r.code, name: r.data.name };
      }
      const versions: { snapshot: Item; request_id: string; changed_at: Date }[] = await db.query(
        'SELECT snapshot,request_id,changed_at FROM r0_versions WHERE id=$1 ORDER BY version DESC',
        [r.id],
      );
      await event(db, a.id, 'history', r.id, trace);
      return {
        versions: versions
          .filter((v) => c.can(a, 'read', v.snapshot))
          .map((v) => ({ ...v, snapshot: c.mask(a, v.snapshot) })),
        references: c.items.filter((x) => links(x).includes(r.id) && c.can(a, 'read', x)).map((x) => x.code),
      };
    }
    case 'upload': {
      const company = attachmentCompany(c, a, b);
      const bytes = Buffer.from(field(b.content, '附件', 2800000), 'base64');
      const { mime, content } = await checkedAttachment(bytes);
      const id = randomUUID();
      await db.query('INSERT INTO r0_files(id,owner_id,mime,content,company) VALUES($1,$2,$3,$4,$5)', [
        id,
        a.id,
        mime,
        content,
        company,
      ]);
      if (c.trading && b.anchor && c.index.get(uuid(b.anchor))?.kind !== 'supplier')
        await db.query('INSERT INTO r2_file_scope(file,anchor) VALUES($1,$2)', [id, b.anchor]);
      return { id };
    }
    case 'convert': {
      const pack = c.index.get(uuid(b.id));
      ensure(pack && pack.kind === 'pack' && c.can(a, 'read', pack), '包装规格不可用', 403);
      ensure(pack.version === b.version && c.active(pack), '包装版本已变化');
      const quantity = (v: unknown) => {
        ensure(typeof v === 'string' && /^\d{1,9}$/.test(v), '箱数及包数须为非负整数', 400);
        return BigInt(v);
      };
      const total =
        (quantity(b.boxes) * BigInt(pack.data.packs) + quantity(b.packs)) * BigInt(pack.data.pieces);
      ensure(total > 0n, '换算数量须大于零', 400);
      return { pieces: total.toString(), version: pack.version };
    }
    case 'file': {
      const id = uuid(b.id);
      ensure(!b.document || (a.office === 'MEMBER' && c.operations && !b.request), '单据附件未开放', 403);
      const [business] = b.document
        ? await db.query(
            "SELECT *,data->>'location' AS location FROM r1_documents WHERE id=$1 AND data->>'file'=$2",
            [uuid(b.document), id],
          )
        : [];
      if (business)
        ensure(
          operationVisible(
            c,
            a,
            business,
            await db.query('SELECT * FROM r1_documents WHERE company=$1', [business.company]),
          ),
          '无单据凭据权限',
          403,
        );
      if (business?.kind === 't.fxQuote')
        ensure((await fxProofs(db, c, a, [business])).has(business.id), '无报价凭据权限', 403);
      if (business?.data?.trade?.module === '32') {
        const scopes = await expenseProofScopes(db, business.company, [business]);
        const denied = expenseProofError(c, a, business, scopes);
        ensure(!denied, denied || '无凭据权限', 403);
      } else if (business?.data?.trade?.account) {
        const account = c.index.get(business.data.trade.account);
        ensure(
          account &&
            account.kind === 'cash' &&
            account.company === business.company &&
            c.can(a, 'read', account) &&
            c.can(a, 'attachment', account) &&
            (await db.query('SELECT 1 FROM r2_file_scope WHERE file=$1 AND anchor=$2', [id, account.id]))
              .length,
          '无资金凭据权限',
          403,
        );
      }
      if (business) {
        const data = business.data as import('./operations-store').Data;
        const refs = [
          data.sku,
          data.standard,
          data.location,
          data.target,
          data.house,
          ...(data.openingLots || []).flatMap((l) => [l.sku, l.standard]),
          ...(data.lines || []).flatMap((l) => [l.sku, l.standard]),
          ...(data.measures || []).map((l) => l.id),
        ];
        ensure(
          refs.every((id) => !id || c.active(c.index.get(id))),
          '凭据关联档案已失效',
          403,
        );
      }
      const anchor = business && c.index.get(business.anchor);
      const parent = b.document
        ? anchor &&
          (c.active(anchor) ||
            (business.kind === 't.open' &&
              anchor.kind === 'cash' &&
              business.data.trade?.account === anchor.id)) &&
          c.can(a, 'read', anchor) &&
          c.can(a, 'attachment', anchor) &&
          (!business.location ||
            (c.active(c.index.get(business.location)) &&
              c.can(a, 'read', c.index.get(business.location)!) &&
              c.can(a, 'attachment', c.index.get(business.location)!)))
          ? anchor
          : undefined
        : b.request
          ? await pendingFile(db, c, a, uuid(b.request), id)
          : c.items.find(
              (x) =>
                x.data.attachment === id && c.active(x) && c.can(a, 'read', x) && c.can(a, 'attachment', x),
            );
      ensure(parent, '无附件权限', 403);
      const [file] = await db.query('SELECT content,mime FROM r0_files WHERE id=$1 AND company=$2', [
        id,
        parent.company,
      ]);
      ensure(file, '找不到附件', 404);
      await event(db, a.id, 'attachment', parent.id, trace);
      return { mime: file.mime, bytes: file.content.toString('base64') };
    }
    case 'export':
    case 'download': {
      let kind = String(b.kind || '');
      let selection = b.selection;
      if (b.action === 'download') {
        const [receipt] = await db.query(
          'SELECT filters FROM r0_exports WHERE id=$1 AND uid=$2 AND expires>now()',
          [uuid(b.id), a.id],
        );
        ensure(receipt, '导出已过期或无权限', 403);
        kind = receipt.filters.kind;
        selection = receipt.filters.selection;
      }
      ensure(
        selection === undefined ||
          (Array.isArray(selection) &&
            selection.length <= 20000 &&
            selection.every((id) => typeof id === 'string')),
        '导出范围无效',
        400,
      );
      const wanted = Array.isArray(selection) ? new Set(selection) : undefined;
      const audit: { seq: string }[] | undefined =
        kind === 'audit' ? await auditRows(db, c, a, true) : undefined;
      const rows = c.items.filter(
        (r) =>
          r.kind === kind &&
          c.active(r) &&
          c.can(a, 'read', r) &&
          c.can(a, 'export', r) &&
          (!wanted || wanted.has(r.id)),
      );
      const evidence = audit?.filter((x) => !wanted || wanted.has(x.seq));
      const selected = evidence?.map((x) => x.seq) ?? rows.map((x) => x.id);
      ensure(selected.length && (!wanted || wanted.size === selected.length), '导出范围已变化或无权限', 403);
      if (checkOnly) return { ok: true };
      if (b.action === 'export') {
        const id = randomUUID();
        await db.query('INSERT INTO r0_exports(id,uid,filters) VALUES($1,$2,$3)', [
          id,
          a.id,
          { kind, selection: selected },
        ]);
        return { id };
      }
      await event(db, a.id, 'download', String(b.id), trace, 'OK', { kind });
      return { rows: evidence ?? rows.map((r) => c.mask(a, r, true)) };
    }
    default:
      ensure(false, '未开放的操作', 404);
  }
}
export async function command(db: Db, c: Catalog, a: Actor, b: Body, trace: string) {
  const verb = field(b.action, '动作', 32);
  if (direct.includes(verb)) return execute(db, c, a, b, trace);
  const idem = uuid(b.key);
  const fingerprint = hash(JSON.stringify(b));
  const [prev] = await db.query('SELECT fingerprint,result FROM r0_receipts WHERE uid=$1 AND idem=$2', [
    a.id,
    idem,
  ]);
  if (prev) {
    ensure(prev.fingerprint !== 'retired', '原请求已作废，请重新核对后再办理');
    ensure(prev.fingerprint === fingerprint, '相同请求号的内容不一致');
    if (verb === 'ops') {
      const receipt = await operations(db, c, a, { action: 'opsReceipt', intent: idem }, trace);
      ensure('found' in receipt && receipt.found, '作业请求已作废', 403);
    }
    if (verb === 'upload') attachmentCompany(c, a, b);
    if (verb === 'number') {
      ensure(a.office === 'CONFIG', '权限已变更', 403);
      await execute(db, c, a, { ...b, action: 'dates', time: new Date().toISOString() }, trace);
    }
    if (verb === 'export') await execute(db, c, a, { action: 'download', id: prev.result.id }, trace, true);
    if (['draft', 'submit', 'withdraw', 'approve', 'reject'].includes(verb)) {
      const [q] = await db.query(
        'SELECT entries FROM r0_requests WHERE id=$1 AND (author=$2 OR reviewer=$2)',
        [prev.result.id, a.id],
      );
      const action = ['approve', 'reject'].includes(verb) ? 'review' : verb === 'draft' ? 'read' : 'submit';
      ensure(
        q && q.entries.every((r: Entry) => c.can(a, 'read', r) && c.can(a, action, r)),
        '当前已无申请权限',
        403,
      );
    }
    if (['freeze', 'claim', 'fixed', 'reassign', 'recheck'].includes(verb)) {
      const r = c.index.get(uuid(b.id));
      const action =
        verb === 'freeze' ? 'freeze' : ['reassign', 'recheck'].includes(verb) ? 'review' : 'edit';
      ensure(r && c.can(a, 'read', r) && c.can(a, action, r), '处理权限已变更', 403);
    }
    // Write receipts contain identifiers only. Re-check current access before any read.
    return prev.result;
  }
  const result = await execute(db, c, a, b, trace);
  await db.query('INSERT INTO r0_receipts(uid,idem,fingerprint,result) VALUES($1,$2,$3,$4)', [
    a.id,
    idem,
    fingerprint,
    result,
  ]);
  await event(db, a.id, verb, typeof b.id === 'string' ? b.id.slice(0, 64) : '-', trace);
  return result;
}
