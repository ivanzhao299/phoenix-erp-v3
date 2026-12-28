import { createHash, randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { type Actor, type Db, employed, ensure, uuid } from './core';
import { load } from './workflow';
import {
  bookScope,
  compareBooks,
  intact,
  mappingDate,
  type BookScope,
  type Mapping,
  type Snapshot,
} from './books-comparison';

type Plan = {
  stable: string;
  customer: string;
  version: number;
  since: string;
  until: string;
  proof: string;
  digest: string;
  revision: string;
};
type Proposal = {
  id: string;
  run: string;
  stable: string;
  customer: string;
  version: number;
  maker: string;
  person: string;
  proof: string;
  since: string;
  until: string;
};

// The adapter receives calendar dates, not trustworthy source timestamps.
// For new decisions the ERP company's local day governs. Read the clock in
// the guarded INSERT, after serialization and any authorization waits.
const cutoffGuard = (dateParam: number, zoneParam: number) =>
  `$${dateParam}::date = LEAST((clock_timestamp() AT TIME ZONE $${zoneParam}::text)::date,
    (date_trunc('month', $${dateParam}::date::timestamp) + interval '1 month - 1 day')::date)`;

// Internal adapter for an authenticated review service. Bind the principal and book on the
// server. Capture logins and the ERP runtime have no access to this registry.
export function bookMapping(db: DataSource, authorized: BookScope, principal: string) {
  const scope = bookScope(authorized);
  const { company, book, cutoff } = scope;
  async function work<T>(perform: (tx: Db, c: Awaited<ReturnType<typeof load>>) => Promise<T>) {
    return db.transaction('READ COMMITTED', async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(1798117200)');
      await tx.query(
        'SELECT pg_advisory_xact_lock(hashtextextended(jsonb_build_array($1::text,$2::text,$3::text)::text,0))',
        [company, book, scope.period],
      );
      return perform(tx, await load(tx));
    });
  }
  async function access(tx: Db, c: Awaited<ReturnType<typeof load>>, uid: string, duty: string) {
    const [actor]: Actor[] = await tx.query(
      `SELECT u.id,u.person,u.office FROM r0_users u JOIN r34.mapping_grant g ON g.member=u.id
       WHERE u.id=$1 AND g.company=$2 AND g.book=$3 AND g.duty=$4 AND u.status='ACTIVE' AND u.office='MEMBER'
         AND ${employed} FOR SHARE OF u,g`,
      [uuid(uid), company, book, duty],
    );
    const org = c.items.find((i) => i.kind === 'company' && i.code === company);
    ensure(
      actor &&
        org &&
        c.active(org) &&
        c.can(actor, 'read', org) &&
        org.data.currency === scope.currency &&
        org.data.digits === String(scope.digits),
      '无账套授权',
      403,
    );
    return {
      actor,
      zone: org.data.timezone,
      companyId: org.id,
      customer(id: string, version?: number) {
        const item = c.index.get(uuid(id));
        ensure(
          item?.kind === 'customer' &&
            item.company === org.id &&
            c.active(item) &&
            c.can(actor, 'read', item) &&
            c.can(actor, 'financeView', item) &&
            (duty === 'READ' || c.can(actor, 'attachment', item)),
          '无客户核对权限',
          403,
        );
        if (version !== undefined) ensure(item.version === version, '客户版本已变化');
        return item;
      },
    };
  }
  // work() holds the same transaction lock as ERP month close/reopen.
  // Use the first date a decision changes, even when the capture is newer.
  async function requireOpen(tx: Db, companyId: string, effective: string) {
    const [sealed] = await tx.query(
      `SELECT 1 FROM r1_documents
       WHERE company=$1 AND kind='t.month' AND stage='SEALED'
         AND (coalesce(data->'trade'->>'period','') !~ '^20[0-9]{2}-(0[1-9]|1[0-2])$'
           OR data->'trade'->>'period'>=$2) LIMIT 1`,
      [companyId, mappingDate(effective).slice(0, 7)],
    );
    ensure(!sealed, '映射生效期间已封存，请先按流程重开');
  }
  async function basis(tx: Db, stable: string, run?: string) {
    const [row] = await tx.query(
      `SELECT c.run,c.state,c.snapshot,b.lines,c.content,
        c.scope=$4::jsonb AND c.snapshot->'scope'=c.scope AS exact
      FROM r34.capture c LEFT JOIN r34.content b ON b.digest=c.content
      WHERE c.company=$1 AND c.book=$2 AND c.period=$3 AND ($5::uuid IS NULL OR c.run=$5)
      ORDER BY seq DESC LIMIT 1`,
      [company, book, scope.period, scope, run ?? null],
    );
    ensure(row?.state === 'COMPLETE' && row.exact, '须重新完成当前期间采集');
    const snapshot: Snapshot = { ...row.snapshot, rows: row.lines };
    ensure(
      snapshot.content === row.content &&
        intact(snapshot) &&
        snapshot.rows.some((r) => r.customer === stable),
      '未找到来源客户或原始快照无效',
    );
    return { run: row.run as string, snapshot };
  }
  async function evidence(tx: Db, customer: string, maker: string, proof: string) {
    const [found] = await tx.query(
      `SELECT f.id FROM r0_files f JOIN r2_file_scope s ON s.file=f.id
      JOIN r0_records p ON p.id=f.company WHERE f.id=$1 AND f.owner_id=$2 AND s.anchor=$3 AND p.code=$4
        AND octet_length(f.content)>0`,
      [uuid(proof), maker, customer, company],
    );
    ensure(found, '凭据未绑定经办人与客户', 403);
  }
  async function propose(plan: Plan) {
    const p = { ...plan };
    return work(async (tx, c) => {
      const who = await access(tx, c, principal, 'MAKE');
      const item = who.customer(p.customer, p.version);
      ensure(
        p.version === item.version && mappingDate(p.since) <= cutoff && cutoff < mappingDate(p.until),
        '生效区间或客户版本不符',
      );
      await requireOpen(tx, who.companyId, p.since);
      await evidence(tx, item.id, who.actor.id, p.proof);
      const { run, snapshot } = await basis(tx, p.stable);
      ensure(snapshot.digest === p.digest && snapshot.version === p.revision, '采集版本已变化');
      const id = randomUUID();
      const [submitted] = await tx.query(
        `INSERT INTO r34.proposal(id,run,company,book,stable,customer,version,since,until_date,maker,person,proof)
        SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12 WHERE ${cutoffGuard(13, 14)} RETURNING id`,
        [
          id,
          run,
          company,
          book,
          p.stable,
          item.id,
          item.version,
          p.since,
          p.until,
          who.actor.id,
          who.actor.person,
          p.proof,
          cutoff,
          who.zone,
        ],
      );
      ensure(submitted, '映射截止日须为公司当地当日或历史月末');
      return id;
    });
  }
  async function decide(id: string, verdict: 'APPROVED' | 'WITHDRAWN') {
    ensure(verdict === 'APPROVED' || verdict === 'WITHDRAWN', '无效决定');
    return work(async (tx, c) => {
      const approve = verdict === 'APPROVED';
      const who = await access(tx, c, principal, approve ? 'CHECK' : 'MAKE');
      const [p]: Proposal[] = await tx.query(
        `SELECT p.*,p.since::text,p.until_date::text AS until
        FROM r34.proposal p JOIN r34.capture a ON a.run=p.run
        WHERE p.company=$1 AND p.book=$2 AND p.id=$3 AND a.scope=$4::jsonb
          AND NOT EXISTS(SELECT FROM r34.decision d WHERE d.id=p.id) FOR UPDATE OF p`,
        [company, book, uuid(id), scope],
      );
      ensure(p, '申请不存在或已处理');
      if (approve) {
        who.customer(p.customer, p.version);
        const maker = await access(tx, c, p.maker, 'MAKE');
        maker.customer(p.customer, p.version);
        ensure(
          maker.actor.person === p.person && who.actor.person !== p.person && who.actor.id !== p.maker,
          '须独立复核',
          403,
        );
        await requireOpen(tx, who.companyId, p.since);
        await evidence(tx, p.customer, p.maker, p.proof);
        // Polls get distinct run IDs. Preserve the proposal's original run and
        // revalidate both snapshots. Never fall back to a stale successful poll.
        const current = await basis(tx, p.stable);
        if (current.run !== p.run) {
          const pinned = await basis(tx, p.stable, p.run);
          ensure(
            pinned.snapshot.version === current.snapshot.version &&
              pinned.snapshot.digest === current.snapshot.digest,
            '采集批次已变化，请重新申报',
          );
        }
        const [conflict] = await tx.query(
          `SELECT 1 FROM r34.proposal p JOIN r34.decision d USING(id) JOIN r34.mapping_period m USING(id)
          WHERE p.company=$1 AND p.book=$2 AND d.verdict='APPROVED' AND (p.stable=$3 OR p.customer=$4)
            AND p.since<$6::date AND m.ends>$5::date`,
          [company, book, p.stable, p.customer, p.since, p.until],
        );
        ensure(!conflict, '客户映射有效期重叠');
      } else ensure(who.actor.id === p.maker && who.actor.person === p.person, '仅经办人可撤回', 403);
      // An obsolete proposal must still be withdrawable by its own maker.
      const [decided] = await tx.query(
        `INSERT INTO r34.decision(id,verdict,actor,person)
          SELECT $1,$2::text,$3,$4 WHERE $2::text='WITHDRAWN' OR ${cutoffGuard(5, 6)} RETURNING id`,
        [id, verdict, who.actor.id, who.actor.person, cutoff, who.zone],
      );
      ensure(decided, '映射截止日已变化，请重新采集后申报');
      return id;
    });
  }
  // Shorten a future interval by appending an independently approved stop.
  // An unapproved request never changes historical or current projections.
  async function stopTarget(tx: Db, id: string, until: string, zone: string) {
    const [row] = await tx.query(
      `SELECT p.customer FROM r34.proposal p JOIN r34.decision d USING(id)
      WHERE p.id=$1 AND p.company=$2 AND p.book=$3 AND d.verdict='APPROVED'
        AND $4::date>(clock_timestamp() AT TIME ZONE $5)::date
        AND $4::date>p.since AND $4::date<p.until_date
        AND NOT EXISTS(SELECT FROM r34.stopped s WHERE s.proposal=p.id) FOR UPDATE OF p`,
      [uuid(id), company, book, mappingDate(until), zone],
    );
    ensure(row, '仅可提前停止已核准且未停止的未来映射区间');
    return row.customer as string;
  }
  async function requestStop(proposal: string, until: string, proof: string) {
    return work(async (tx, c) => {
      const who = await access(tx, c, principal, 'MAKE');
      const customer = await stopTarget(tx, proposal, until, who.zone);
      who.customer(customer);
      await requireOpen(tx, who.companyId, until);
      await evidence(tx, customer, principal, proof);
      const id = randomUUID();
      const [request] = await tx.query(
        `INSERT INTO r34.stop_request(id,proposal,stop_date,maker,person,proof)
        SELECT $1,$2,$3::date,$4,$5,$6 WHERE $3::date>(clock_timestamp() AT TIME ZONE $7)::date RETURNING id`,
        [id, proposal, until, principal, who.actor.person, proof, who.zone],
      );
      ensure(request, '仅可申请未来停用，请重新选择日期');
      return id;
    });
  }
  async function approveStop(id: string) {
    return work(async (tx, c) => {
      const who = await access(tx, c, principal, 'CHECK');
      const [r] = await tx.query(
        `SELECT r.*,r.stop_date::text AS until FROM r34.stop_request r
        JOIN r34.proposal p ON p.id=r.proposal WHERE r.id=$1 AND p.company=$2 AND p.book=$3`,
        [uuid(id), company, book],
      );
      ensure(r, '无可核对的停用申请');
      const maker = await access(tx, c, r.maker, 'MAKE');
      ensure(
        r.person === maker.actor.person && r.person !== who.actor.person && r.maker !== who.actor.id,
        '须独立复核',
        403,
      );
      const customer = await stopTarget(tx, r.proposal, r.until, who.zone);
      who.customer(customer);
      maker.customer(customer);
      await requireOpen(tx, who.companyId, r.until);
      await evidence(tx, customer, r.maker, r.proof);
      const [stopped] = await tx.query(
        `INSERT INTO r34.stopped(id,proposal,reviewer,person)
        SELECT $1,$2,$3,$4 WHERE $5::date>(clock_timestamp() AT TIME ZONE $6)::date RETURNING id`,
        [id, r.proposal, principal, who.actor.person, r.until, who.zone],
      );
      ensure(stopped, '仅可批准未来停用，请重新申请');
      return id;
    });
  }
  // Preserve the original validity interval when rebuilding an earlier ledger
  // edition. The database supplies a microsecond cursor after taking the lock.
  // Current read rights are rechecked even when replaying historical mappings.
  type Edition = { cursor: string; rows: Mapping[] };
  async function withEdition<T>(
    cursor: string | undefined,
    compare: boolean,
    use: (edition: Edition, tx: Db, who: Awaited<ReturnType<typeof access>>,
      c: Awaited<ReturnType<typeof load>>) => Promise<T>,
  ) {
    return work(async (tx, c) => {
      const who = await access(tx, c, principal, 'READ');
      if (compare) {
        // Acquisition shares the scope lock. A poll already in flight publishes
        // under a row lock, so wait for it before taking the common read cursor.
        await tx.query(
          `SELECT run FROM r34.capture WHERE company=$1 AND book=$2 AND period=$3
            AND scope=$4::jsonb AND state='READING' FOR SHARE`,
          [company, book, scope.period, scope],
        );
      }
      const [{ now }] = await tx.query(
        'SELECT (extract(epoch FROM clock_timestamp())*1000000)::bigint::text AS now',
      );
      const at = cursor === undefined ? now : cursor;
      ensure(
        typeof at === 'string' && /^[1-9]\d{0,17}$/.test(at) && BigInt(at) <= BigInt(now),
        '映射回放时点无效',
      );
      // A contact edit is harmless. A changed legal identity requires a fresh
      // decision, even after a subsequent rename back. Never change an old
      // edition for a later customer revision or trust an incomplete history.
      const rows: Mapping[] = await tx.query(
        `SELECT p.company,p.book,p.stable,p.customer,p.id AS revision,
        p.since::text,COALESCE(r.stop_date,p.until_date)::text AS until,
        CASE WHEN (
          customer.version>=p.version AND original.id IS NOT NULL
          AND EXISTS(SELECT FROM r0_versions last_revision
             WHERE last_revision.id=p.customer AND last_revision.version=customer.version
             AND last_revision.snapshot->'data'=customer.data)
          AND (SELECT count(*) FROM r0_versions h
               WHERE h.id=p.customer AND h.version BETWEEN p.version AND customer.version)
                =customer.version-p.version+1
          AND NOT EXISTS(SELECT FROM r0_versions h
             WHERE h.id=p.customer AND h.version BETWEEN p.version AND customer.version
             AND extract(epoch FROM h.changed_at)*1000000<=$4::numeric
             AND (h.snapshot->>'kind' IS DISTINCT FROM 'customer'
               OR h.snapshot->>'company' IS DISTINCT FROM customer.company
               OR h.snapshot->>'id' IS DISTINCT FROM customer.id::text
               OR h.snapshot->>'code' IS DISTINCT FROM customer.code
               OR h.snapshot->>'version' IS DISTINCT FROM h.version::text
               OR h.snapshot->'data'->>'registration' IS DISTINCT FROM original.snapshot->'data'->>'registration'
               OR h.snapshot->'data'->>'name' IS DISTINCT FROM original.snapshot->'data'->>'name'))
        ) THEN d.verdict ELSE 'PENDING' END AS status,
        p.person AS maker,d.person AS reviewer,p.proof,
        floor(extract(epoch FROM d.decided)*1000)::float8 AS "approvedAt"
        FROM r34.proposal p JOIN r34.decision d ON p.id=d.id
        JOIN r0_records customer ON customer.id=p.customer
        LEFT JOIN r0_versions original ON original.id=p.customer AND original.version=p.version
        LEFT JOIN r34.stopped s ON s.proposal=p.id AND extract(epoch FROM s.decided)*1000000<=$4::numeric
        LEFT JOIN r34.stop_request r ON r.id=s.id
        WHERE p.company=$1 AND p.book=$2 AND d.verdict='APPROVED' AND p.since<=$3
          AND COALESCE(r.stop_date,p.until_date)>$3 AND extract(epoch FROM d.decided)*1000000<=$4::numeric
        ORDER BY p.id`,
        [company, book, cutoff, at],
      );
      for (const row of rows) who.customer(row.customer);
      return use({ cursor: at as string, rows }, tx, who, c);
    });
  }
  function edition(cursor?: string) {
    return withEdition(cursor, false, async (value) => value);
  }

  // Server-side reader only. The two internal columns come from trusted
  // projections, never from a command body. Raw capture lines stay in this scope.
  function reconcile(
    erp: Parameters<typeof compareBooks>[1],
    ledger: Parameters<typeof compareBooks>[2],
    replay?: { cursor: string; basis: string },
  ) {
    return withEdition(replay?.cursor, true, async (version, tx, who, c) => {
      const customers = new Set<string>();
      for (const item of c.items) {
        if (item.kind === 'customer' && item.company === who.companyId && c.active(item))
          customers.add(who.customer(item.id).id);
      }
      ensure(customers.size > 0, '客户核对范围为空', 403);
      const [row] = await tx.query(
        `WITH attempts AS (
           SELECT seq, state, snapshot, content, extract(epoch FROM finished)*1000000 AS completed
           FROM r34.capture
           WHERE company=$1 AND book=$2 AND period=$3 AND scope=$4::jsonb
             AND extract(epoch FROM started)*1000000 <= $5::numeric
         )
         SELECT a.snapshot, a.content, b.lines,
           EXISTS(SELECT FROM attempts newer WHERE newer.seq>a.seq) AS stale
         FROM attempts a LEFT JOIN r34.content b ON b.digest=a.content
         WHERE a.state='COMPLETE' AND a.completed <= $5::numeric
         ORDER BY a.seq DESC LIMIT 1`,
        [company, book, scope.period, scope, version.cursor],
      );
      ensure(row && Array.isArray(row.lines), '指定时点没有完整的来源快照');
      const snapshot: Snapshot = { ...row.snapshot, rows: row.lines };
      ensure(snapshot.content === row.content && intact(snapshot) &&
        JSON.stringify(bookScope(snapshot.scope)) === JSON.stringify(scope), '来源快照与账套口径不符');
      const view = compareBooks(
        { company, book, complete: true, customers, asOf: Number(BigInt(version.cursor) / 1000n) },
        erp, ledger, { snapshot, stale: row.stale, duplicate: false }, version.rows,
      );
      // Pin both independent internal columns as well. Replaying the source
      // cursor against a newer ERP balance would invent a historical difference.
      const basis = createHash('sha256')
        .update(JSON.stringify([version.cursor, view, ledger?.receipt.basis]))
        .digest('hex');
      ensure(replay === undefined || (replay.cursor === version.cursor && replay.basis === basis),
        '历史核对依据已变化，请读取原业务和总账版本');
      return { ...view, cursor: version.cursor, basis, historical: replay !== undefined };
    });
  }
  return {
    reconcile,
    propose,
    decide,
    edition,
    projection: async () => (await edition()).rows,
    requestStop,
    approveStop,
  };
}
