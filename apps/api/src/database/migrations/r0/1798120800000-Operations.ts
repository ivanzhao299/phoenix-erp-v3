import { MigrationInterface, QueryRunner } from 'typeorm';

// Only the isolated installer registers this migration. No historical balances are imported.
export class Operations1798120800000 implements MigrationInterface {
  async up(db: QueryRunner) {
    await db.query(`CREATE SEQUENCE r1_no;
    CREATE TABLE r1_documents(
      id uuid PRIMARY KEY, code text UNIQUE NOT NULL DEFAULT 'OP-'||nextval('r1_no'),
      company uuid NOT NULL REFERENCES r0_records(id), anchor uuid NOT NULL REFERENCES r0_records(id),
      kind text NOT NULL, stage text NOT NULL, version int NOT NULL CHECK(version>0),
      author uuid NOT NULL REFERENCES r0_users(id), data jsonb NOT NULL CHECK(jsonb_typeof(data)='object'),
      changed_at timestamptz NOT NULL DEFAULT now(),
      CHECK(kind<>'close' OR stage<>'SEALED' OR
        (data->>'day' IS NOT NULL AND data->>'day' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
          AND (data->>'day')::date::text=data->>'day')));
    CREATE INDEX r1_scope ON r1_documents(company,anchor,kind);
    CREATE UNIQUE INDEX r1_occupied ON r1_documents(anchor) WHERE kind='flock' AND stage IN ('ACTIVE','CLEAN');
    CREATE UNIQUE INDEX r1_opened ON r1_documents(anchor) WHERE kind='opening' AND stage='POSTED';
    CREATE UNIQUE INDEX r1_sealed ON r1_documents(anchor,(data->>'day')) WHERE kind='close' AND stage='SEALED';
    CREATE TABLE r1_steps(
      doc uuid NOT NULL REFERENCES r1_documents(id), version int NOT NULL, actor uuid NOT NULL REFERENCES r0_users(id),
      op text NOT NULL, snapshot jsonb NOT NULL, trace uuid NOT NULL, at_time timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY(doc,version));
    CREATE TABLE r1_lots(
      id uuid PRIMARY KEY, doc uuid NOT NULL REFERENCES r1_documents(id), line int NOT NULL CHECK(line>0),
      sku uuid NOT NULL REFERENCES r0_records(id), warehouse uuid NOT NULL REFERENCES r0_records(id),
      company uuid NOT NULL REFERENCES r0_records(id), qty int NOT NULL CHECK(qty>0),
      production date NOT NULL, expires date NOT NULL, origin jsonb NOT NULL,
      cost_state text NOT NULL DEFAULT 'UNKNOWN' CHECK(cost_state='UNKNOWN'),
      UNIQUE(doc,line),CHECK(expires>production));
    CREATE TABLE inv_ledger(
      seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      lot uuid NOT NULL REFERENCES r1_lots(id), location uuid NOT NULL REFERENCES r0_records(id),
      doc uuid NOT NULL REFERENCES r1_documents(id), version int NOT NULL, leg int NOT NULL CHECK(leg>0),
      actor uuid NOT NULL REFERENCES r0_users(id), inventory date NOT NULL, at_time timestamptz NOT NULL DEFAULT now(),
      policy jsonb NOT NULL, intent uuid NOT NULL, qty int NOT NULL CHECK(qty<>0),
      status text NOT NULL CHECK(status IN ('AVAILABLE','RESERVED','QUARANTINE','DAMAGED','FROZEN')),
      reversal bigint REFERENCES inv_ledger(seq), UNIQUE(doc,version,leg),
      FOREIGN KEY(doc,version) REFERENCES r1_steps(doc,version) DEFERRABLE INITIALLY DEFERRED);
    CREATE UNIQUE INDEX r1_reverse_once ON inv_ledger(reversal) WHERE reversal IS NOT NULL;
    CREATE INDEX r1_movements ON inv_ledger(lot,location,status,inventory);
    CREATE VIEW inv_batches AS
      SELECT lot,location,status,sum(qty) AS qty FROM inv_ledger GROUP BY lot,location,status HAVING sum(qty)<>0;
    CREATE TABLE r1_runs(
      warehouse uuid NOT NULL REFERENCES r0_records(id), day date NOT NULL, result jsonb NOT NULL,
      mode text NOT NULL CHECK(mode IN ('TIMER','CATCHUP','SIMULATION')), at_time timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY(warehouse,day));
    CREATE UNIQUE INDEX r1_office ON r0_users(office) WHERE office IN ('CONFIG','CONTROL')`);
  }
  async down(db: QueryRunner) {
    if (!db.isTransactionActive) throw new Error('回退必须在事务内执行');
    await db.query('LOCK TABLE r1_runs,inv_ledger,r1_lots,r1_steps,r1_documents IN ACCESS EXCLUSIVE MODE');
    const [row] = await db.query(`SELECT EXISTS(SELECT FROM r1_runs) OR EXISTS(SELECT FROM inv_ledger)
      OR EXISTS(SELECT FROM r1_lots) OR EXISTS(SELECT FROM r1_steps) OR EXISTS(SELECT FROM r1_documents) AS used`);
    if (row?.used !== false) throw new Error('拒绝回退已有业务记录的专库');
    // Only the installer creates these two reserved groups. A failed rollback restores the seeds too.
    const [removed] = await db.query(`WITH removed AS (
      DELETE FROM r0_records WHERE kind='dict' AND company='ROOT' AND state='ACTIVE' AND version=1
      AND data->>'system'='1' AND data->>'group' IN ('R1_FLOCK_EVENT','R1_INSPECTION')
      AND code=(data->>'group')||'.'||(data->>'value') RETURNING id)
      SELECT count(*)::int AS n FROM removed`);
    if (removed.n !== 12) throw new Error('作业字典已变化，拒绝回退');
    await db.query(`DROP INDEX r1_office; DROP VIEW inv_batches;
    DROP TABLE r1_runs,inv_ledger,r1_lots,r1_steps,r1_documents;
    DROP SEQUENCE r1_no`);
  }
}
