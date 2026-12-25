// Opt-in benchmark. Never operate on an existing DB or count generated history as business UAT.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
const require = createRequire(new URL('../../apps/api/package.json', import.meta.url));
const { database } = require('./dist/r0/core.js');
const { WmsService } = require('./dist/modules/wms/wms.service.js');
async function history(ds, { company, warehouse, actor, sku, location, day }) {
  // Bulk synthetic source records carry a distinct operation and a receipt per version.
  // All stock movements, including fixture rows, pass through the same transactional WMS guard.
  let next = 0;
  await Promise.all(
    Array.from({ length: 6 }, async () => {
      while (next < 100) {
        const index = ++next;
        await ds.transaction(async (db) => {
          const lot = randomUUID(),
            origin = randomUUID(),
            quality = randomUUID();
          const policy = { fixture: 'capacity', inventory: day };
          const base = { actor, location, lot, inventory: day, policy };
          const leg = (doc, version, intent, leg, status, qty) =>
            WmsService.postPilotLeg(db, { ...base, doc, version, intent, leg, status, qty });
          const step = async (doc, version) => {
            const intent = randomUUID();
            await db.query(
              `WITH step AS (INSERT INTO r1_steps(doc,version,actor,op,snapshot,trace)
          SELECT id,version,$3,'synthetic-capacity',to_jsonb(d),$4 FROM r1_documents d WHERE id=$1 AND version=$2 RETURNING doc,version)
          INSERT INTO r0_receipts(uid,idem,fingerprint,result) SELECT $3,$4,'synthetic-capacity',jsonb_build_object('id',doc,'version',version) FROM step`,
              [doc, version, actor, intent],
            );
            return intent;
          };
          const move = { lot, location, status: 'QUARANTINE', qty: 100 };
          await db.query(
            `INSERT INTO r1_documents(id,kind,stage,company,anchor,author,version,data) VALUES
          ($1,'t.receipt','POSTED',$3,$4,$5,1,$6),($2,'inspection','APPLIED',$3,$4,$5,1,$7)`,
            [
              origin,
              quality,
              company,
              warehouse,
              actor,
              { moves: [move], trade: { fixture: 'capacity' }, sku, location },
              { lot, sku, location, proof: 'synthetic-capacity' },
            ],
          );
          await db.query(
            `INSERT INTO r1_lots(id,doc,line,sku,warehouse,company,qty,production,expires,origin)
         VALUES($1,$2,1,$3,$4,$5,100,$6::date,$6::date+10,$7)`,
            [
              lot,
              origin,
              sku,
              warehouse,
              company,
              day,
              { unit: 'g', name: '合成容量批次', code: 'V' + index },
            ],
          );
          await leg(origin, 1, await step(origin, 1), 1, 'QUARANTINE', 100);
          for (let i = 1; i <= 500; i++) {
            if (i > 1) await db.query('UPDATE r1_documents SET version=$2 WHERE id=$1', [quality, i]);
            const intent = await step(quality, i);
            const from = i % 2 ? 'QUARANTINE' : 'AVAILABLE',
              to = i % 2 ? 'AVAILABLE' : 'QUARANTINE';
            await leg(quality, i, intent, 1, from, -100);
            await leg(quality, i, intent, 2, to, 100);
          }
        });
        if (index % 20 === 0) console.log('VOLUME_SEED_GROUP=' + index);
      }
    }),
  );
}
export async function capacity({
  fixture,
  user,
  grant,
  call,
  cmd,
  a,
  b,
  receipt,
  company,
  warehouse,
  account,
  feed,
  loc,
  day,
  ref,
  pixel,
  secondary,
  outsider,
}) {
  assert.equal(process.env.R0_DATABASE, 'phoenix_r0_first');
  assert.equal(process.env.R0_HOST, '127.0.0.1');
  assert.equal(process.env.R0_PACKAGE, 'core');
  assert.equal(fixture('SELECT count(*) FROM r3_trial'), '0'); // also checks Docker owner label
  const ds = await database().initialize();
  const clients = [],
    jobs = [];
  try {
    for (let i = 0; i < 20; i++) {
      const u = await user('volume' + (100 + i), 'load' + (100 + i));
      await grant(u, 'read,treasury,pay,attachment', company);
      clients.push(u);
      if (i >= 10) u.file = (await call(u, 'upload', { company, content: pixel })).id;
    }
    assert.equal(new Set(clients.map((u) => u.cookie)).size, 20);
    for (let i = 0; i < 50; i++) {
      const applied = await cmd(a, 'payment', { ...ref(receipt), account, amount: '0.01' });
      const ready = await cmd(b, 'approvePayment', ref(applied));
      jobs.push({
        ...ref(ready),
        file: clients[10 + (i % 10)].file,
        external: 'VOLUME' + i,
        amount: '0.01',
        key: randomUUID(),
      });
    }
    console.log('CAPACITY_PREPARED sessions=20 payments=50');
    const stock = () => Number(fixture('SELECT sum(qty) FROM inv_batches'));
    const initial = stock();
    await history(ds, { company, warehouse, actor: a.id, sku: feed, location: loc, day });
    assert.equal(stock(), initial + 10000);
    const count = Number(fixture('SELECT count(*) FROM inv_ledger'));
    assert.ok(count >= 100000);
    assert.equal(
      fixture(
        'SELECT count(*) FROM inv_ledger e LEFT JOIN r0_receipts r ON r.uid=e.actor AND r.idem=e.intent WHERE r.uid IS NULL',
      ),
      '0',
    );
    assert.equal(fixture('SELECT count(*) FROM inv_batches WHERE qty<0'), '0');
    const page = await call(clients[0], 'opsBoard', { company });
    assert.equal(page.ledger.length, 100);
    const next = await call(clients[0], 'opsBoard', { company, beforeSeq: page.nextLedger });
    assert.equal(next.ledger.length, 100);
    assert.ok(next.ledger.every((l) => BigInt(l.seq) < BigInt(page.nextLedger) && l.company === company));
    assert.equal((await call(outsider, 'opsBoard', { company })).ledger.length, 0);
    const timing = { list: [], post: [] };
    let failures = 0,
      waiters = 0,
      rssKB = 0;
    const sample = async () => {
      for (const pid of process.env.R0_LOCAL_PIDS.split(',')) {
        const rss = readFileSync('/proc/' + Number(pid) + '/status', 'utf8').match(/VmRSS:\s*(\d+)/);
        if (rss) rssKB = Math.max(rssKB, Number(rss[1]));
      }
      const [q] = await ds.query(
        "SELECT count(*) AS n FROM pg_locks WHERE locktype='advisory' AND NOT granted",
      );
      waiters = Math.max(waiters, +q.n);
    };
    const timer = setInterval(
      () =>
        void sample().catch(() => {
          failures++;
        }),
      100,
    );
    try {
      for (let round = 0; round < 5; round++) {
        await Promise.all(
          clients.map(async (u, i) => {
            const key = i < 10 ? 'list' : 'post',
              start = performance.now(),
              origin = i % 2 ? secondary : undefined;
            try {
              if (i < 10) {
                const result = await call(u, 'opsBoard', { company }, 200, origin);
                assert.ok(result.ledger.length === 100 && result.ledger.every((l) => l.company === company));
              } else {
                const job = jobs[round * 10 + i - 10];
                const result = await cmd(u, 'execute', job, 200, origin);
                assert.equal(result.id, job.id);
                assert.equal(result.stage, 'POSTED');
              }
            } catch {
              failures++;
            } finally {
              timing[key].push(Math.round(performance.now() - start));
            }
          }),
        );
      }
    } finally {
      clearInterval(timer);
    }
    const p95 = (values) => values.sort((a, b) => a - b)[Math.ceil(0.95 * values.length) - 1];
    const list = p95(timing.list),
      post = p95(timing.post);
    console.log(
      'R2_VOLUME=' +
        JSON.stringify({
          count,
          sessions: 20,
          list: list,
          post: post,
          failures,
          waiters,
          rssKB,
          lists: timing.list.length,
          posts: timing.post.length,
        }),
    );
    assert.equal(failures, 0);
    assert.equal((await cmd(clients[10], 'execute', jobs[0], 200, secondary)).id, jobs[0].id);
    await cmd(clients[10], 'execute', { ...jobs[0], amount: '0.02' }, 409);
    assert.equal(
      fixture(
        "SELECT count(*) FROM r2_journal j JOIN r1_documents d ON j.doc=d.id WHERE d.kind='t.payment' AND d.data->'trade'->>'external' LIKE 'volume%'",
      ),
      '50',
    );
    const totals = (await call(a, 'tradeBoard', { warehouse })).totals;
    assert.equal(totals.CASH, '23950');
    assert.equal(totals.AP, '5950');
    assert.equal(stock(), initial + 10000);
    console.log('R2_VOLUME_INTEGRITY=PASS replay=1 conflict=1 separation=1 cash=239.50 AP=59.50');
    assert.ok(list <= 2000 && post <= 3000, 'capacity threshold');
  } finally {
    await ds.destroy();
  }
}
