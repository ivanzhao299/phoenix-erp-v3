import { MigrationInterface, QueryRunner } from 'typeorm';

export class Expansion1798128000000 implements MigrationInterface {
  async up(db: QueryRunner) {
    await db.query(`ALTER TYPE r2_book ADD VALUE 'EXPENSE';
 ALTER TYPE r2_book ADD VALUE 'CASH_TRANSIT';
 CREATE UNIQUE INDEX r3_shift ON r1_documents((data->'trade'->>'shop')) WHERE kind='t.shift' AND stage IN ('OPEN','COUNTED','DIFFERENCE');
 CREATE UNIQUE INDEX r3_bank_reference ON r1_documents(company,(data->'trade'->>'external'))
 WHERE kind IN ('t.payment','t.disburse','t.sendMoney','t.receiveMoney','t.refundMoney','t.reversePayment','t.recoverSpend') AND data->'trade'->>'external' IS NOT NULL;
 CREATE UNIQUE INDEX r3_payment_proof ON r1_documents(company,(data->'trade'->>'providerRef')) WHERE data->'trade'->>'providerRef' IS NOT NULL;
 CREATE TABLE r3_trial(module text PRIMARY KEY CHECK(module IN ('31','32','36')),instance uuid NOT NULL,candidate text NOT NULL,enabled boolean NOT NULL DEFAULT false);
 CREATE TABLE r3_merchant(shop uuid PRIMARY KEY REFERENCES r0_records(id), merchant text NOT NULL UNIQUE);
 CREATE TABLE r3_channel(
 merchant text NOT NULL REFERENCES r3_merchant(merchant), reference text NOT NULL, ticket uuid NOT NULL REFERENCES r1_documents(id),
 direction text NOT NULL CHECK(direction IN ('PAY','REFUND')),currency text NOT NULL, amount numeric(28,0) NOT NULL CHECK(amount>0),
 outcome text NOT NULL CHECK(outcome IN ('CONFIRMED','FAILED')), verified_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(merchant,reference), UNIQUE(ticket,direction));
 CREATE TABLE r3_lease(id uuid PRIMARY KEY, binding uuid NOT NULL REFERENCES r0_records(id), owner_id uuid NOT NULL REFERENCES r0_users(id),
 issued timestamptz NOT NULL DEFAULT clock_timestamp(), until_at timestamptz NOT NULL, CHECK(until_at>issued));
 CREATE INDEX r3_lease_time ON r3_lease(binding,issued DESC);
 CREATE TABLE r3_readings(
 stream text NOT NULL, event_key text NOT NULL, revision integer NOT NULL CHECK(revision>0),binding uuid NOT NULL REFERENCES r0_records(id),
 binding_version integer NOT NULL, sample timestamptz NOT NULL, received timestamptz NOT NULL DEFAULT clock_timestamp(),
 batch uuid NOT NULL REFERENCES r3_lease(id), payload jsonb NOT NULL, reading numeric(24,6) NOT NULL, quality text NOT NULL,
 PRIMARY KEY(stream,event_key,revision));
 CREATE INDEX r3_sample ON r3_readings(binding,sample);
 CREATE VIEW r3_latest AS SELECT DISTINCT ON (stream,event_key) * FROM r3_readings ORDER BY stream,event_key,revision DESC;
 CREATE VIEW r3_hourly AS SELECT binding,max(binding_version) AS binding_version,date_trunc('hour',sample,'UTC') AS hour,count(*)::int AS samples,
 min(reading) AS minimum,max(reading) AS maximum,round(avg(reading),6) AS average
 FROM r3_latest WHERE quality='VALID' GROUP BY 1,3;`);
  }
  async down(db: QueryRunner) {
    // Hold every source of the empty-state check until DROP and enum conversion commit.
    await db.query(`LOCK TABLE r0_records,r1_documents,r2_journal,r3_trial,
      r3_merchant,r3_channel,r3_lease,r3_readings IN ACCESS EXCLUSIVE MODE`);
    const [guard] = await db.query(`SELECT EXISTS(SELECT 1 FROM r3_trial)
 OR EXISTS(SELECT 1 FROM r3_lease) OR EXISTS(SELECT 1 FROM r3_merchant)
 OR EXISTS(SELECT 1 FROM r0_records WHERE kind IN ('shop','sensor','shelf'))
 OR EXISTS(SELECT 1 FROM r1_documents WHERE data->'trade' ? 'module') AS used`);
    if (guard.used) throw new Error('已有扩围业务，请使用前向修复');
    // Preserve journal rows, keys and grants. PostgreSQL cannot drop a single enum member.
    const checks: { conname: string; definition: string }[] = await db.query(
      `SELECT conname,pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid='r2_journal'::regclass AND contype='c' AND pg_get_constraintdef(oid) ~ '(debit|credit)'`,
    );
    const quote = (s: string) => '"' + s.replaceAll('"', '""') + '"';
    for (const c of checks) await db.query('ALTER TABLE r2_journal DROP CONSTRAINT ' + quote(c.conname));
    await db.query(`DROP VIEW r3_hourly,r3_latest; DROP TABLE r3_readings,r3_lease,r3_channel,r3_merchant,r3_trial;
 DROP INDEX r3_shift,r3_bank_reference,r3_payment_proof;
 ALTER TYPE r2_book RENAME TO r3_old_book;
 CREATE TYPE r2_book AS ENUM ('CASH','AP','AR','STOCK','FIELD','CROP','TRANSIT','SALES','COGS','OPEN','DUE_IN','DUE_OUT','LOSS');
 ALTER TABLE r2_journal ALTER COLUMN debit TYPE r2_book USING debit::text::r2_book, ALTER COLUMN credit TYPE r2_book USING credit::text::r2_book;
 DROP TYPE r3_old_book`);
    for (const c of checks)
      await db.query('ALTER TABLE r2_journal ADD CONSTRAINT ' + quote(c.conname) + ' ' + c.definition);
  }
}
