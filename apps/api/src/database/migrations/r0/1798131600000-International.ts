import { MigrationInterface, QueryRunner } from 'typeorm';
export class International1798131600000 implements MigrationInterface {
  async up(db: QueryRunner) {
    await db.query(`ALTER TYPE r2_book ADD VALUE 'FX';
 ALTER TYPE r2_book ADD VALUE 'REVAL';
 ALTER TABLE r3_trial DROP CONSTRAINT r3_trial_module_check;
 ALTER TABLE r3_trial ADD CONSTRAINT r3_trial_module_check CHECK (module IN ('31','32','33','34','36'));
 CREATE UNIQUE INDEX r33_origin ON r1_documents((data->>'ref')) WHERE kind='t.fxDebt' AND stage IN ('PENDING','POSTED');
 CREATE UNIQUE INDEX r33_undo ON r1_documents((data->>'ref')) WHERE kind='t.fxUndo' AND stage IN ('PENDING','POSTED');
 CREATE UNIQUE INDEX r33_mark ON r1_documents(company,(data->'trade'->>'period'),(data->'trade'->>'subject')) WHERE kind='t.fxMark' AND stage IN ('PENDING','POSTED');
 CREATE UNIQUE INDEX r33_cash_ref ON r1_documents(company,(data->'trade'->>'external'))
 WHERE kind IN ('t.payment','t.disburse','t.sendMoney','t.receiveMoney','t.refundMoney','t.reversePayment','t.recoverSpend','t.fxPayment','t.fxUndo') AND data->'trade'->>'external' IS NOT NULL;
 CREATE TABLE r34_snapshot(
 batch uuid PRIMARY KEY REFERENCES r1_documents(id),source uuid NOT NULL REFERENCES r0_records(id),
 period date NOT NULL,currency text NOT NULL,sequence_no bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
 digest text NOT NULL,rows jsonb NOT NULL CHECK(jsonb_typeof(rows)='array'),recorded timestamptz NOT NULL DEFAULT clock_timestamp());
 CREATE INDEX r34_cutoff ON r34_snapshot(source,period,sequence_no DESC);
 CREATE TABLE r34_ledger(
 approval uuid NOT NULL REFERENCES r1_documents(id),batch uuid NOT NULL REFERENCES r34_snapshot(batch),
 mapping uuid NOT NULL REFERENCES r1_documents(id), customer uuid NOT NULL REFERENCES r0_records(id),
 customer_label text NOT NULL,amount numeric(28,0) NOT NULL, PRIMARY KEY(approval,customer));
 CREATE UNIQUE INDEX r34_lease_live ON r1_documents((data->'trade'->>'source'),(data->'trade'->>'period')) WHERE kind='t.pull' AND stage='RUNNING';
 CREATE UNIQUE INDEX r34_effective ON r1_documents((data->'trade'->>'source'),(data->'trade'->>'period')) WHERE kind='t.checkLedger' AND stage='ACTIVE';
 CREATE UNIQUE INDEX r34_mapping ON r1_documents((data->'trade'->>'source'),(data->'trade'->>'stable')) WHERE kind='t.linkCustomer' AND stage='ACTIVE';`);
  }
  async down(db: QueryRunner) {
    const [guard] =
      await db.query(`SELECT EXISTS(SELECT 1 FROM r1_documents WHERE data->'trade'->>'module' IN ('33','34'))
 OR EXISTS(SELECT 1 FROM r34_snapshot) OR EXISTS(SELECT 1 FROM r34_ledger)
 OR EXISTS(SELECT 1 FROM r2_journal WHERE debit IN ('FX','REVAL') OR credit IN ('FX','REVAL'))
 OR EXISTS(SELECT 1 FROM r0_records WHERE kind IN ('fxUnit','fxWallet','bookSource','reportPair'))
 OR EXISTS(SELECT 1 FROM r3_trial WHERE module IN ('33','34')) AS used`);
    if (guard.used) throw Error('已有跨币种或对账业务，须前向修复');
    const checks: { conname: string; definition: string }[] = await db.query(
      "SELECT conname,pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid='r2_journal'::regclass AND contype='c' AND pg_get_constraintdef(oid) ~ '(debit|credit)'",
    );
    const quote = (s: string) => '"' + s.replaceAll('"', '""') + '"';
    for (const c of checks) await db.query('ALTER TABLE r2_journal DROP CONSTRAINT ' + quote(c.conname));
    await db.query(`DROP TABLE r34_ledger,r34_snapshot;
 DROP INDEX r33_origin,r33_undo,r33_mark,r33_cash_ref,r34_lease_live,r34_effective,r34_mapping;
 ALTER TABLE r3_trial DROP CONSTRAINT r3_trial_module_check;
 ALTER TABLE r3_trial ADD CONSTRAINT r3_trial_module_check CHECK(module IN ('31','32','36'));
 ALTER TYPE r2_book RENAME TO r33_book;
 CREATE TYPE r2_book AS ENUM ('CASH','AP','AR','STOCK','FIELD','CROP','TRANSIT','SALES','COGS','OPEN','DUE_IN','DUE_OUT','LOSS','EXPENSE','CASH_TRANSIT');
 ALTER TABLE r2_journal ALTER COLUMN debit TYPE r2_book USING debit::text::r2_book, ALTER COLUMN credit TYPE r2_book USING credit::text::r2_book;
 DROP TYPE r33_book`);
    for (const c of checks)
      await db.query('ALTER TABLE r2_journal ADD CONSTRAINT ' + quote(c.conname) + ' ' + c.definition);
  }
}
