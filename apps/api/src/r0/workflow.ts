import { trialEnabled } from './trial-registry';
import { dates } from './calendar';
import { randomUUID } from 'node:crypto';
import {
  Actor,
  employed,
  Refusal,
  Db,
  ensure,
  Entry,
  event,
  field,
  Fields,
  hash,
  invite,
  Item,
  normalize,
  notify,
  uuid,
} from './core';
import {
  Catalog,
  canApprove,
  definitions,
  links,
  makeEntry,
  managed,
  fieldRight,
  privateFields,
  schema,
  actions,
} from './catalog';
import { Body, limits } from './identity';

type RequestRow = {
  id: string;
  author: string;
  reviewer: string;
  stage: string;
  entries: Entry[];
  reason: string;
  decision: string;
  flow: string;
  effective_at: Date;
  submitted: Date;
};
const flow = 'independent-v1';

// The transaction may have started before waiting for the governance lock.
// Timestamp the write inside that lock so a later revision cannot predate
// the cursor returned by a reader who held the lock first.
export async function recordVersion(db: Db, saved: Item, request: string) {
  await db.query(
    'INSERT INTO r0_versions(id,version,snapshot,request_id,changed_at) VALUES($1,$2,$3,$4,clock_timestamp())',
    [saved.id, saved.version, saved, request],
  );
}

export async function load(db: Db) {
  const records: Item[] = await db.query(
    'SELECT id,kind,company,code,data,version,state FROM r0_records ORDER BY code',
  );
  const history: { snapshot: Item }[] = await db.query(
    "SELECT snapshot FROM r0_versions WHERE snapshot->>'kind'='policy' ORDER BY version DESC",
  );
  const [{ installed, trading }] = await db.query(
    "SELECT EXISTS(SELECT FROM r0_migrations WHERE name='Operations1798120800000' AND timestamp=1798120800000) AS installed, EXISTS(SELECT FROM r0_migrations WHERE name='Trading1798124400000' AND timestamp=1798124400000) AS trading",
  );
  const safe: { anchor: string }[] = installed
    ? await db.query(
        "SELECT anchor FROM r1_documents WHERE kind='flock' AND stage='ACTIVE' AND data->>'file' IS NOT NULL AND (data->>'safe')::timestamptz<=now()",
      )
    : [];
  return new Catalog(
    records,
    history.map((r) => r.snapshot),
    Date.now(),
    new Set(safe.map((r) => r.anchor)),
    installed,
    trading,
  );
}
const person = async (db: Db, id: string): Promise<Actor> => {
  const [u] = await db.query(
    `SELECT id,person,office,login,label FROM r0_users u WHERE id=$1 AND status='ACTIVE' AND ${employed}`,
    [id],
  );
  ensure(u, '人员已停用', 403);
  return u;
};
async function actors(db: Db): Promise<Actor[]> {
  return db.query(
    `SELECT id,person,office,login,label FROM r0_users u WHERE status='ACTIVE' AND ${employed}`,
  );
}
function allowed(c: Catalog, a: Actor, r: Entry, review = false) {
  const old = c.index.get(r.id);
  const action = review ? 'review' : old ? 'edit' : 'create';
  return (
    c.can(a, action, r) &&
    (!old || c.can(a, action, old)) &&
    (!old || c.can(a, 'read', old)) &&
    c.can(a, 'read', r)
  );
}
function hasPrivate(c: Catalog, a: Actor, r: Entry) {
  const old = c.index.get(r.id);
  return privateFields.some(
    (k) => !managed(r.kind) && r.data[k] !== old?.data[k] && !c.can(a, fieldRight(k), r),
  );
}
async function protectTill(db: Db, c: Catalog, r: Entry) {
  if (!c.trading || !['cash', 'shop'].includes(r.kind)) return;
  const [inTransit] = await db.query(
    `SELECT 1 FROM r1_documents WHERE kind='t.tillOut' AND stage='SENT'
       AND ((data->'trade'->>'destination')=ANY($1::text[]) OR (data->'trade'->>'account')=ANY($1::text[])) LIMIT 1`,
    [r.kind === 'cash' ? [r.id] : [r.data.till, r.data.clearing]],
  );
  ensure(!inTransit, '门店交存仍在途，账户不可变更、冻结或绑定门店');
}
export async function protectStock(db: Db, c: Catalog, r: Item) {
  await protectTill(db, c, r);
  if (
    !c.operations ||
    ![
      'company',
      'station',
      'farm',
      'house',
      'warehouse',
      'zone',
      'location',
      'sku',
      'source',
      'grade',
      'product',
      'standard',
    ].includes(r.kind)
  )
    return;
  // Dependency reachability is broader than permission inheritance. Never use this set for can().
  const dependents = new Map<string, string[]>();
  for (const i of c.items) {
    for (const key of links(i)) {
      const rows = dependents.get(key) ?? [];
      rows.push(i.id);
      dependents.set(key, rows);
    }
  }
  const affected = new Set([r.id]);
  for (const key of affected) for (const child of dependents.get(key) ?? []) affected.add(child);
  const ids = Array.from(affected);
  const [used] = await db.query(
    `SELECT 1 FROM inv_batches b JOIN r1_lots l ON l.id=b.lot
    WHERE b.location=ANY($1::uuid[]) OR l.sku=ANY($1::uuid[]) OR l.warehouse=ANY($1::uuid[])
      OR l.company::text=$2 OR l.origin->>'source'=ANY($3::text[]) OR l.origin->>'standard'=ANY($3::text[])
      OR EXISTS(SELECT FROM r1_documents report WHERE report.id::text=l.origin->>'report' AND report.anchor=ANY($1::uuid[]))
    UNION ALL SELECT 1 FROM r1_documents WHERE anchor=ANY($1::uuid[]) AND kind='flock' AND stage IN ('ACTIVE','CLEAN') LIMIT 1`,
    [ids, r.id, ids],
  );
  ensure(!used, '须先处理在库批次或在栏鸡群');
  if (c.trading) {
    const [inFlight] = await db.query(
      `SELECT FROM r1_documents
      WHERE ((kind='t.transferOut' AND stage='POSTED') OR
        (kind IN ('t.count','t.work','t.transfer','t.cost') AND stage='PENDING'))
      AND (company::text=$2 OR anchor=ANY($1::uuid[]) OR data->>'sku'=ANY($3::text[]) OR
        data->>'target'=ANY($3::text[]) OR data->>'location'=ANY($3::text[]) OR data->>'house'=ANY($3::text[])) LIMIT 1`,
      [ids, r.id, ids],
    );
    ensure(!inFlight, '须先处理待复核或在途交易');
  }
}
async function check(db: Db, c: Catalog, a: Actor, r: Entry, review = false) {
  if (['shop', 'shelf'].includes(r.kind)) ensure(await trialEnabled(db, '31'), '模块已停用，仅可查看历史', 403);
  if (['fxUnit', 'internalSupplier', 'internalCustomer'].includes(r.kind)) ensure(await trialEnabled(db, '33'), '模块已停用，仅可查看历史', 403);
  if (r.kind === 'sensor') ensure(await trialEnabled(db, '36'), '模块已停用，仅可查看历史', 403);
  ensure(allowed(c, a, r, review) && !hasPrivate(c, a, r), '档案或字段超出授权', 403);
  const old = c.index.get(r.id);
  await protectTill(db, c, r);
  // Each offer pins the exact relationship version. Check on submit and
  // approval, as a new declaration can arrive between these two operations.
  if (old && c.trading && ['internalCustomer', 'internalSupplier'].includes(r.kind)) {
    const [open] = await db.query(
      `SELECT 1 FROM r1_documents WHERE kind='t.groupOffer' AND stage='ACTIVE'
         AND data->'trade'->>'scopeId'=$1 LIMIT 1`,
      [r.id],
    );
    ensure(!open, '须先解除配对占用并撤回该关系的有效申报');
  }
  if (old && r.kind === 'shop') {
    const [open] = await db.query(
      "SELECT 1 FROM r1_documents WHERE data->'trade'->>'shop'=$1 AND kind IN ('t.shift','t.ticket','t.restock','t.shopReturn','t.shrink','t.shopExcess','t.tillOut') AND (stage<>'APPROVED' OR kind='t.restock') AND stage IN ('OPEN','COUNTED','DIFFERENCE','PENDING','HELD','VERIFY','SENT','APPROVED','REFUND','CUSTODY') LIMIT 1",
      [r.id],
    );
    ensure(!open, '门店还有未结班次、补货或退款');
    ensure(
      ['warehouse', 'location', 'till', 'clearing', 'terminal', 'supply'].every(
        (k) => r.data[k] === old.data[k],
      ),
      '门店归属与资金绑定变更应建立新档',
    );
  }
  if (old && r.kind === 'company')
    ensure(
      old.data.currency === r.data.currency &&
        old.data.digits === r.data.digits &&
        old.data.cutoff === r.data.cutoff &&
        old.data.timezone === r.data.timezone,
      '请使用受控的场站参数版本',
    );
  if (
    old &&
    ['material', 'pack', 'sku', 'cash', 'location', 'zone', 'warehouse', 'station', 'farm', 'house'].includes(
      r.kind,
    )
  ) {
    const pinned = [
      'unit',
      'purchaseUnit',
      'ratio',
      'pieces',
      'packs',
      'split',
      'use',
      'pack',
      'material',
      'product',
      'source',
      'grade',
      'zone',
      'warehouse',
      'purpose',
      'station',
      'currency',
      'farm',
      'parent',
      'timezone',
      'type',
    ];
    ensure(
      pinned.every((k) => old.data[k] === r.data[k]),
      '请新增版本，禁止改写计量或归属',
    );
  }
  if (old && r.state !== 'ACTIVE') {
    await protectStock(db, c, old);
    ensure(
      JSON.stringify(Object.entries(old.data).sort()) === JSON.stringify(Object.entries(r.data).sort()),
      '停用不能同时修改内容',
    );
  }
  if (r.kind === 'successor') {
    const [candidate] = await db.query(
      `SELECT id FROM r0_users u WHERE u.id=$1 AND u.office='MEMBER' AND u.status='ACTIVE'
      AND NOT EXISTS(SELECT FROM r0_records t WHERE t.kind='tenure' AND t.state='ACTIVE' AND t.data->>'member'=u.id::text) AND u.factor IS NOT NULL AND u.last_login IS NOT NULL AND u.reset_session IS NULL AND u.person<>$2
      AND NOT EXISTS(SELECT 1 FROM r0_users v WHERE v.person=u.person AND v.id<>u.id AND v.status<>'ARCHIVED')
      AND NOT EXISTS(SELECT 1 FROM r0_records g WHERE g.kind='grant' AND g.state='ACTIVE' AND g.data->>'member'=u.id::text)`,
      [uuid(r.data.member), a.person],
    );
    ensure(candidate, '候补须独立、已完成验证且无在用业务授权', 403);
  }
  if (r.kind === 'tenure') {
    const [member] = await db.query(
      "SELECT id FROM r0_users WHERE id=$1 AND office='MEMBER' AND status='ACTIVE'",
      [uuid(r.data.member)],
    );
    ensure(
      member && !r.data.start && !r.data.end && (!old || old.data.member === r.data.member),
      '任职截止仅限指定在职成员',
    );
  }
  if (r.kind === 'grant' || r.kind === 'restore') {
    const [owner] = await db.query('SELECT person,office,status FROM r0_users WHERE id=$1', [
      uuid(r.data.member),
    ]);
    ensure(
      owner &&
        owner.person !== a.person &&
        owner.office === 'MEMBER' &&
        (r.kind === 'restore'
          ? owner.status === 'DISABLED'
          : r.state !== 'ACTIVE' || owner.status === 'ACTIVE'),
      '不可自授、恢复或向该账号授权',
      403,
    );
  }
  if (r.kind === 'account') {
    const [owner] = await db.query('SELECT id FROM r0_people WHERE roster_hash=$1', [
      hash(normalize(field(r.data.roster, '名册编号'))),
    ]);
    ensure(!owner || owner.id !== a.person, '同一自然人不可登记自身别名', 403);
  }
  if (r.kind === 'company') {
    const [{ first_company }] = await db.query('SELECT first_company FROM r0_installation');
    if (!first_company) {
      ensure(!r.version && !r.data.start && !r.data.end, '首建必须立即生效');
      const [owners] = await db.query(
        "SELECT count(DISTINCT person)::int AS n FROM r0_users WHERE office<>'MEMBER' AND status='ACTIVE'",
      );
      ensure(owners.n === 2, '需要两名独立管理人完成激活');
      const [other] = await db.query(
        "SELECT 1 FROM r0_requests WHERE stage='PENDING' AND entries->0->>'kind'='company' AND entries->0->>'id'<>$1",
        [r.id],
      );
      ensure(!other, '仅允许一份首建申请');
    }
  } else {
    const [initialized] = await db.query('SELECT 1 FROM r0_installation WHERE first_company IS NOT NULL');
    ensure(initialized, '请先完成首家公司复核');
  }
  if (old && ['material', 'product', 'company'].includes(r.kind))
    ensure(old.data.unit === r.data.unit && old.data.currency === r.data.currency, '不得覆盖基础单位或本币');
  if (r.data.attachment && old?.data.attachment !== r.data.attachment) {
    const [file] = await db.query('SELECT owner_id FROM r0_files WHERE id=$1 AND company=$2', [
      uuid(r.data.attachment),
      r.company,
    ]);
    if (c.trading)
      ensure(
        !(await db.query('SELECT FROM r2_file_scope WHERE file=$1', [r.data.attachment])).length,
        '业务凭据不可用作档案附件',
        403,
      );
    ensure(file && (review || file.owner_id === a.id), '附件未授权', 403);
  }
  if (!managed(r.kind)) {
    for (const id of links(r)) {
      const ref = c.index.get(id);
      ensure(ref && c.can(a, 'read', ref), '引用对象不在可读范围', 403);
    }
  }
  const result = c.validate(r);
  if (r.state === 'ACTIVE') {
    const dependencies = Object.fromEntries(links(r).map((id) => [id, c.index.get(id)?.version || 0]));
    if (r.dependencies)
      ensure(
        Object.entries(dependencies).every(([id, version]) => r.dependencies?.[id] === version),
        '引用版本已变化，请重新核对',
      );
    r.dependencies = dependencies;
  }
  return r.kind === 'tenure' ? { key: r.data.member } : result;
}
function canReview(c: Catalog, a: Actor, q: RequestRow, users: Actor[]) {
  const author = users.find((u) => u.id === q.author);
  return !!author && q.flow === flow && canApprove(c, author, a, q.entries);
}
export async function pendingFile(db: Db, c: Catalog, a: Actor, request: string, id: string) {
  const [q]: RequestRow[] = await db.query("SELECT * FROM r0_requests WHERE id=$1 AND stage='PENDING'", [
    uuid(request),
  ]);
  ensure(q && canReview(c, a, q, await actors(db)), '没有待审原件权限', 403);
  const r = q.entries.find(
    (e) =>
      e.data.attachment === id &&
      links(e).every((link) => c.active(c.index.get(link))) &&
      c.can(a, 'attachment', e),
  );
  ensure(r, '没有待审原件权限', 403);
  return r;
}
async function apply(db: Db, c: Catalog, q: RequestRow, reviewer: Actor, trace: string) {
  const author = await person(db, q.author);
  ensure(canApprove(c, author, reviewer, q.entries) && q.flow === flow, '复核身份或流程失效', 403);
  for (const r of q.entries) {
    ensure(c.can(author, 'submit', r), '经办人已无提交权限', 403);
    const { key } = await check(db, c, author, r);
    await check(db, c, reviewer, r, true);
    const d = r.data;
    if (r.kind === 'account') {
      const user = await invite(db, d.login, d.name, d.roster, 'MEMBER', reviewer.id);
      // The operator explicitly issues a one-time ticket after approval. Never store it in receipts.
      d.member = user.id;
      d.roster = '已核验';
    }
    if (r.kind === 'successor') {
      const [[outgoing]] = await db.query(
        `UPDATE r0_users SET office='MEMBER',status='ARCHIVED',version=version+1
        WHERE office=$1 AND status='ACTIVE' RETURNING id`,
        [d.office],
      );
      ensure(outgoing, '交接身份已变更');
      await db.query('UPDATE r0_users SET office=$1,version=version+1 WHERE id=$2', [d.office, d.member]);
      await db.query('UPDATE r0_sessions SET revoked=now() WHERE revoked IS NULL AND uid IN ($1,$2)', [
        d.member,
        outgoing.id,
      ]);
      await event(db, reviewer.id, 'handoff', r.id, trace, 'OK', {
        office: d.office,
        from: outgoing.id,
        to: d.member,
      });
      await notify(db, d.member, q.id, '管理交接已生效，请重新登录');
    }
    if (r.kind === 'tenure') {
      const [[member]] = await db.query(
        "UPDATE r0_users SET version=version+1 WHERE id=$1 AND office='MEMBER' AND status='ACTIVE' RETURNING id",
        [d.member],
      );
      ensure(member, '仅允许调整在职业务成员');
      await db.query('UPDATE r0_sessions SET revoked=now() WHERE uid=$1 AND revoked IS NULL', [d.member]);
    }
    if (r.kind === 'restore') {
      await db.query(
        "UPDATE r0_users SET status='ACTIVE',version=version+1 WHERE id=$1 AND status='DISABLED'",
        [d.member],
      );
    }
    const old = c.index.get(r.id);
    const { id, company, kind, state } = r;
    const code =
      old?.code || kind.toUpperCase() + '-' + (await db.query("SELECT nextval('r0_code') AS n"))[0].n;
    const [saved] = await db.query(
      `INSERT INTO r0_records(id,kind,company,code,state,version,data,key_name,barcode)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT(id) DO UPDATE SET state=excluded.state,version=excluded.version,data=excluded.data,
         key_name=excluded.key_name,barcode=excluded.barcode,changed_at=now()
       WHERE r0_records.version=excluded.version-1 RETURNING id,kind,company,code,state,version,data`,
      [
        id,
        kind,
        company,
        code,
        state,
        r.version + 1,
        d,
        key || null,
        d.barcode ? normalize(d.barcode) : null,
      ],
    );
    ensure(saved, '版本已变化');
    await recordVersion(db, saved, q.id);
    if (kind === 'company' && !c.items.some((item) => item.kind === 'company')) {
      const [[claimed]] = await db.query(
        'UPDATE r0_installation SET first_company=$1 WHERE first_company IS NULL RETURNING singleton',
        [id],
      );
      ensure(claimed, '首家公司已由其他申请启用');
    }
    if (kind === 'grant') await notify(db, d.member, q.id, '数据范围已变更，请重新核对权限');
    c.index.set(id, saved);
    if (old) c.items[c.items.indexOf(old)] = saved;
    else c.items.push(saved);
    await event(db, reviewer.id, 'apply', id, trace, 'OK', {
      request: q.id,
      version: saved.version,
      kind,
      state,
      changed: Object.keys(d).filter((k) => old?.data[k] !== d[k]),
    });
  }
  await db.query("UPDATE r0_requests SET stage='APPROVED',reviewer=$2,entries=$3,decided=now() WHERE id=$1", [
    q.id,
    reviewer.id,
    JSON.stringify(q.entries),
  ]);
  await notify(db, q.author, q.id + ':approved', '申请已核准并生效');
}
export async function activateDue(db: Db) {
  const due: RequestRow[] = await db.query(
    "SELECT * FROM r0_requests WHERE stage='SCHEDULED' AND effective_at<=now() ORDER BY effective_at FOR UPDATE",
  );
  for (const q of due) {
    await db.query('SAVEPOINT r0_due');
    try {
      await apply(db, await load(db), q, await person(db, q.reviewer), randomUUID());
    } catch (e) {
      await db.query('ROLLBACK TO SAVEPOINT r0_due');
      if (!(e instanceof Refusal) && (e as { code?: string }).code !== '23505') throw e;
      await db.query(
        "UPDATE r0_requests SET stage='REJECTED',decision='到期复验失败，请核对权限、引用和版本' WHERE id=$1",
        [q.id],
      );
      await notify(db, q.author, q.id + ':stale', '到期复验失败，请修改并重提');
      await event(db, 'scheduler', 'activate', q.id, randomUUID(), 'DENIED');
    }
    await db.query('RELEASE SAVEPOINT r0_due');
  }
}
export async function submit(db: Db, a: Actor, c: Catalog, b: Body, trace: string) {
  ensure(
    Array.isArray(b.entries) && b.entries.length && b.entries.length <= 1000,
    '需要 1–1,000 条档案',
    400,
  );
  const entries: Entry[] = [],
    keys = new Set<string>(),
    targets = new Set<string>();
  for (const [i, value] of b.entries.entries()) {
    try {
      const r = makeEntry(value, randomUUID);
      if (r.kind === 'policy') {
        ensure(Date.parse(r.data.start) > Date.now(), '须从下一完整生产日起生效');
        const [overlap] = await db.query(
          `SELECT 1 FROM r0_requests WHERE stage IN ('PENDING','SCHEDULED')
        AND entries->0->>'kind'='policy' AND entries->0->>'company'=$1
        AND coalesce(entries->0->'data'->>'station','')=$2 LIMIT 1`,
          [r.company, r.data.station || ''],
        );
        ensure(!overlap, '同一层级已有待生效参数');
      }
      const old = c.index.get(r.id);
      if (old && c.can(a, 'read', old)) {
        const masked = c.mask(a, old);
        for (const k of privateFields)
          if (masked.data[k] !== old.data[k] && r.data[k] === masked.data[k]) r.data[k] = old.data[k];
      }
      ensure(
        !entries.length ||
          (r.kind === entries[0].kind &&
            r.company === entries[0].company &&
            r.data.start === entries[0].data.start),
        '每批只允许同公司、同类型、同生效时间',
      );
      ensure(!targets.has(r.id), '存在重复记录');
      targets.add(r.id);
      ensure(!managed(r.kind) || b.entries.length === 1, '管理事项请逐笔复核');
      if (b.action !== 'draft') ensure(c.can(a, 'submit', r), '无提交权限', 403);
      const { key } = await check(db, c, a, r);
      if (key) {
        ensure(!keys.has(key), '业务键重复');
        keys.add(key);
        const [dup] = await db.query(
          'SELECT id FROM r0_records WHERE company=$1 AND kind=$2 AND key_name=$3 AND id<>$4',
          [r.company, r.kind, key, r.id],
        );
        ensure(!dup, '同域唯一标识已占用');
      }
      if (r.data.barcode) {
        const barcode = normalize(r.data.barcode);
        ensure(!keys.has('barcode:' + barcode), '批内条码重复');
        keys.add('barcode:' + barcode);
        const [dup] = await db.query('SELECT id FROM r0_records WHERE company=$1 AND barcode=$2 AND id<>$3', [
          r.company,
          barcode,
          r.id,
        ]);
        ensure(!dup, '公司内条码已存在');
      }
      entries.push(r);
    } catch (e) {
      if (e instanceof Error) e.message = '第 ' + (i + 1) + ' 行 · ' + e.message;
      throw e;
    }
  }
  const users = await actors(db),
    id = randomUUID();
  const stage = b.action === 'draft' ? 'DRAFT' : 'PENDING';
  const q = {
    id,
    stage,
    entries,
    author: a.id,
    reason: field(b.reason, '提交理由', 300),
    flow,
  } as RequestRow;
  const reviewers = users.filter((u) => canReview(c, u, q, users));
  if (!reviewers.length && stage === 'PENDING' && b.action !== 'preflight') {
    await notify(db, a.id, id + ':waiting', '待分派，当前没有合格复核人');
    for (const u of users.filter((u) => u.office !== 'MEMBER'))
      await notify(db, u.id, id + ':assign', '有未分派的复核事项，请检查岗位与范围');
  }
  if (b.action === 'preflight') {
    const r = entries[0];
    const grants = c.items.filter(
      (x) =>
        x.kind === 'grant' &&
        c.active(x) &&
        (x.data.role === r.id || c.index.get(x.data.role)?.data.set === r.id),
    );
    const affected = new Set(grants.map((x) => x.data.member));
    if (r.kind === 'grant') affected.add(r.data.member);
    const duplicateNames = entries.filter(
      (e, i) =>
        entries.slice(0, i).some((t) => normalize(t.data.name) === normalize(e.data.name)) ||
        c.items.some(
          (t) =>
            t.id !== e.id &&
            t.kind === e.kind &&
            t.company === e.company &&
            c.can(a, 'read', t) &&
            normalize(t.data.name) === normalize(e.data.name),
        ),
    ).length;
    return { count: entries.length, reviewers: reviewers.length, affected: affected.size, duplicateNames };
  }
  if (b.draftId) {
    const [draft] = await db.query('SELECT author,stage FROM r0_requests WHERE id=$1 FOR UPDATE', [
      uuid(b.draftId),
    ]);
    ensure(draft?.author === a.id && ['DRAFT', 'REJECTED'].includes(draft.stage), '草稿不可覆盖');
    await db.query("UPDATE r0_requests SET stage='WITHDRAWN' WHERE id=$1", [b.draftId]);
  }
  await db.query('INSERT INTO r0_requests(id,author,stage,entries,reason,flow) VALUES($1,$2,$3,$4,$5,$6)', [
    id,
    a.id,
    stage,
    JSON.stringify(entries),
    q.reason,
    flow,
  ]);
  if (stage === 'PENDING') for (const u of reviewers) await notify(db, u.id, id, '有新的待复核事项');
  await event(db, a.id, String(b.action), id, trace, 'OK', { count: entries.length, kind: entries[0].kind });
  return { id, stage, count: entries.length, reviewers: reviewers.length };
}
export async function decide(db: Db, a: Actor, c: Catalog, b: Body, trace: string) {
  const [q]: RequestRow[] = await db.query('SELECT * FROM r0_requests WHERE id=$1 FOR UPDATE', [uuid(b.id)]);
  ensure(q, '申请不可用', 404);
  const action = String(b.action);
  ensure(['approve', 'reject', 'withdraw'].includes(action), '审批动作无效', 400);
  if (action === 'withdraw') {
    ensure(q.author === a.id && ['DRAFT', 'PENDING'].includes(q.stage), '请核对申请状态和发起人', 403);
    await db.query("UPDATE r0_requests SET stage='WITHDRAWN' WHERE id=$1", [q.id]);
  } else {
    // The saved version has advanced. Only the original reviewer may retrieve this outcome.
    if (action === 'approve' && q.stage === 'APPROVED' && q.reviewer === a.id) {
      ensure(
        q.entries.every((r) => c.can(a, 'read', r) && c.can(a, 'review', r)),
        '复核权限已变更',
        403,
      );
      return { id: q.id, stage: q.stage };
    }
    ensure(canReview(c, a, q, await actors(db)), '不可自审或越权审批', 403);
    ensure(q.stage === 'PENDING', '事项已处理');
    const reason = field(b.reason, '审核意见', 300);
    await db.query('UPDATE r0_requests SET decision=$2,reviewer=$3,decided=now() WHERE id=$1', [
      q.id,
      reason,
      a.id,
    ]);
    if (action === 'reject') {
      await db.query("UPDATE r0_requests SET stage='REJECTED' WHERE id=$1", [q.id]);
      await notify(db, q.author, q.id + ':reject', '申请已退回，请核对原因');
    } else {
      const date = Date.parse(q.entries[0].data.start);
      ensure(q.entries[0].kind !== 'policy' || date > Date.now(), '已错过生效时间，请选择下一完整业务日');
      if (date > Date.now()) {
        for (const entry of q.entries) await check(db, c, a, entry, true);
        await db.query("UPDATE r0_requests SET stage='SCHEDULED',effective_at=$2 WHERE id=$1", [
          q.id,
          new Date(date),
        ]);
      } else await apply(db, c, q, a, trace);
    }
  }
  await event(db, a.id, action, q.id, trace);
  return { id: q.id, stage: (await db.query('SELECT stage FROM r0_requests WHERE id=$1', [q.id]))[0].stage };
}
export async function freeze(db: Db, a: Actor, c: Catalog, b: Body, trace: string) {
  const r = c.index.get(uuid(b.id));
  ensure(
    r &&
      c.can(a, 'freeze', r) &&
      c.can(a, 'read', r) &&
      !r.data.system &&
      !['security', 'group', 'restore', 'successor', 'hold', 'policy', 'account', 'tenure'].includes(r.kind),
    '不可冻结',
    403,
  );
  ensure(r.kind !== 'grant' || r.data.effect !== '拒绝', '解除明确拒绝需要独立复核', 403);
  ensure(r.state === 'ACTIVE' && r.version === b.version, '版本已变化');
  ensure(!(['shop', 'shelf'].includes(r.kind)), '扩围档案停用须独立复核', 403);
  ensure(!['sensor', 'fxUnit', 'internalSupplier', 'internalCustomer'].includes(r.kind), '扩围档案停用须独立复核', 403);
  await protectStock(db, c, r);
  const reason = field(b.reason, '冻结理由');
  await db.query("UPDATE r0_records SET state='FROZEN',version=version+1,changed_at=now() WHERE id=$1", [
    r.id,
  ]);
  await recordVersion(db, { ...r, version: r.version + 1, state: 'FROZEN' }, trace);
  await event(db, a.id, 'freeze', r.id, trace, 'OK', { reason });
  if (r.kind === 'grant') await notify(db, r.data.member, trace, '授权已撤回');
  return { id: r.id };
}
export function eligible(c: Catalog, r: Item) {
  return (
    c.active(r) &&
    !(r.kind === 'source' && !c.safeHouses.has(r.data.house)) &&
    !(
      r.kind === 'sku' &&
      r.data.source &&
      (r.data.use !== '原料蛋' || !c.safeHouses.has(c.index.get(r.data.source)?.data.house || ''))
    ) &&
    !(
      r.kind === 'warehouse' &&
      !c.items.some((p) => p.kind === 'location' && c.contains(p, r.id) && c.active(p))
    ) &&
    !(
      r.data.qualification &&
      r.data.qualification < dates(c.index.get(r.company)!.data.timezone, '00:00', new Date()).inventory
    )
  );
}
export async function auditRows(db: Db, c: Catalog, a: Actor, download = false) {
  // Gate business rows using the current record, before ordering and limiting the result.
  const ids = c.items
    .filter((x) => c.can(a, 'read', x) && c.can(a, 'audit', x) && (!download || c.can(a, 'export', x)))
    .map((x) => x.id);
  return db.query(
    `SELECT * FROM r0_events WHERE target=ANY($1::text[]) OR
    ($2 AND verb IN ('first-use','login','login.recovery','enroll','enroll.begin','password','revoke','logout','disable','archive','unlock','reinvite','factorRequest','factorApprove','factorFinish','refused'))
    ORDER BY seq DESC LIMIT 500`,
    [ids, a.office !== 'MEMBER'],
  );
}
export async function view(db: Db, a: Actor, c: Catalog) {
  const users = await actors(db);
  const viewActions = c.viewActions(a);
  const permitted = c.items.filter((r) => c.can(a, 'read', r));
  const refs = new Map<string, string[]>();
  for (const x of permitted)
    for (const id of links(x)) {
      const codes = refs.get(id) || [];
      codes.push(x.code);
      refs.set(id, codes);
    }
  const items = permitted.map((r) => ({
    ...c.mask(a, r),
    active: c.active(r),
    usable: eligible(c, r),
    rights: viewActions.filter((k) => c.can(a, k, r)),
    refs: refs.get(r.id) || [],
  }));
  const qs: RequestRow[] = await db.query(
    "SELECT * FROM r0_requests WHERE stage='PENDING' OR author=$1 OR reviewer=$1 ORDER BY submitted DESC",
    [a.id],
  );
  const requests = qs
    .filter(
      (q) =>
        (q.author === a.id || q.reviewer === a.id || (q.stage === 'PENDING' && canReview(c, a, q, users))) &&
        q.entries.every(
          (r) =>
            c.can(a, 'read', r) &&
            (!r.version || (!!c.index.get(r.id) && c.can(a, 'read', c.index.get(r.id)!))),
        ),
    )
    .map((q) => ({
      ...q,
      entries: q.entries.map((r) => c.mask(a, r)),
      review: q.stage === 'PENDING' && canReview(c, a, q, users),
    }));
  const kinds: Record<string, DefinitionView> = {};
  for (const [kind, def] of Object.entries(definitions)) {
    if ((a.office === 'MEMBER' && managed(kind)) || (a.office !== 'MEMBER' && !managed(kind))) continue;
    if (
      a.office === 'MEMBER' &&
      !c.items.some(
        (r) =>
          r.kind === 'grant' &&
          r.data.member === a.id &&
          r.data.effect === '允许' &&
          c.active(r) &&
          [kind, '*'].includes(r.data.target),
      )
    )
      continue;
    const create =
      a.office === 'CONFIG' ||
      (a.office === 'MEMBER' &&
        c.items.some((g) => {
          if (
            g.kind !== 'grant' ||
            g.data.member !== a.id ||
            g.data.effect !== '允许' ||
            !c.active(g) ||
            ![kind, '*'].includes(g.data.target)
          )
            return false;
          const role = c.index.get(g.data.role);
          return role && c.index.get(role.data.set)?.data.actions.split(',').includes('create');
        }));
    kinds[kind] = { title: def.title, fields: schema(kind), create };
  }
  const admin = a.office !== 'MEMBER';
  const accounts = admin
    ? await db.query(
        'SELECT id,login,label,office,status,locked_until,version,last_login,reset_until>now() AND reset_by IS NULL AS needs_reset FROM r0_users ORDER BY login',
      )
    : [];
  const policy = await limits(db);
  const sessions = await db.query(
    `SELECT s.id,u.label,u.login,s.seen,s.started,s.device,s.instance,s.revoked,
     CASE WHEN revoked IS NOT NULL THEN '已撤销' WHEN seen<now()-make_interval(mins=>$3) OR started<now()-make_interval(hours=>$4)
     THEN '已过期' ELSE '有效' END AS status FROM r0_sessions s JOIN r0_users u ON u.id=s.uid
     WHERE ($1 OR uid=$2) AND started>now()-interval '90 days' ORDER BY seen DESC LIMIT 200`,
    [admin, a.id, policy.idle, policy.hours],
  );
  // Inbox delivery can be retried on a later visit without re-applying the original request.
  const queue = await db.query(
    'SELECT event,label FROM r0_outbox WHERE uid=$1 AND delivered_at IS NULL ORDER BY queued_at LIMIT 100',
    [a.id],
  );
  let delayed = 0;
  for (const note of queue) {
    const request = qs.find((q) => q.id === note.event);
    const permitted =
      note.label !== '有新的待复核事项' || (request?.stage === 'PENDING' && canReview(c, a, request, users));
    await db.query('SAVEPOINT r0_delivery');
    try {
      if (permitted)
        await db.query('INSERT INTO r0_inbox(uid,event,label) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [
          a.id,
          note.event,
          note.label,
        ]);
      await db.query(
        'UPDATE r0_outbox SET delivered_at=now(),attempts=attempts+1 WHERE uid=$1 AND event=$2',
        [a.id, note.event],
      );
    } catch {
      await db.query('ROLLBACK TO SAVEPOINT r0_delivery');
      await db.query('UPDATE r0_outbox SET attempts=attempts+1 WHERE uid=$1 AND event=$2', [
        a.id,
        note.event,
      ]);
      delayed++;
    }
    await db.query('RELEASE SAVEPOINT r0_delivery');
  }
  const inbox = await db.query(
    'SELECT event,label,sent_at,seen_at FROM r0_inbox WHERE uid=$1 ORDER BY sent_at DESC LIMIT 100',
    [a.id],
  );
  const audit = await auditRows(db, c, a);
  const [reset] = await db.query(
    'SELECT reset_by IS NOT NULL AS approved FROM r0_users WHERE id=$1 AND reset_session=$2 AND reset_until>now()',
    [a.id, a.sid],
  );
  const trend = await db.query(
    `SELECT id,version,changed_at FROM r0_versions WHERE id=ANY($1::uuid[])
     AND changed_at>=now()-interval '30 days' ORDER BY changed_at DESC`,
    [permitted.map((r) => r.id)],
  );
  const quality = await db.query(
    'SELECT q.*,u.label AS owner FROM r0_quality q JOIN r0_users u ON u.id=q.owner_id WHERE q.record_id=ANY($1::uuid[])',
    [permitted.map((x) => x.id)],
  );
  for (const q of quality) {
    const record = c.index.get(q.record_id)!;
    const owner = users.find((u) => u.id === q.owner_id);
    if (q.state === 'ASSIGNED' && c.can(a, 'review', record))
      q.delegates = users
        .filter(
          (u) =>
            u.person !== owner?.person &&
            u.office === 'MEMBER' &&
            c.can(u, 'read', record) &&
            c.can(u, 'edit', record),
        )
        .map((u) => ({ id: u.id, label: u.label }));
  }
  return {
    me: a,
    modules: [],
    items,
    kinds,
    requests,
    accounts,
    sessions,
    inbox,
    delayed,
    audit,
    reset,
    quality,
    trend,
    policy,
    actions,
    targets: Object.keys(definitions).filter((k) => !managed(k)),
  };
}
type DefinitionView = { title: string; fields: Fields; create: boolean };
