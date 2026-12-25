import { MigrationInterface, QueryRunner } from 'typeorm';
export class Capital1798135200000 implements MigrationInterface {
  async up(db: QueryRunner) {
    await db.query(`ALTER TYPE r2_book ADD VALUE 'CAPITAL';
 ALTER TABLE r3_trial DROP CONSTRAINT r3_trial_module_check;
 ALTER TABLE r3_trial ADD CONSTRAINT r3_trial_module_check CHECK(module IN ('31','32','33','34','35','36','37'));
 CREATE UNIQUE INDEX r35_cash_ref ON r1_documents(company,(data->'trade'->>'external'))
 WHERE kind IN ('t.payment','t.disburse','t.sendMoney','t.receiveMoney','t.refundMoney','t.reversePayment','t.recoverSpend','t.fxPayment','t.fxUndo','t.capDeposit','t.capPayout')
 AND data->'trade'->>'external' IS NOT NULL;
 CREATE UNIQUE INDEX r35_allocation ON r1_documents((data->>'ref')) WHERE kind='t.capAllocate' AND stage IN ('PENDING','POSTED');
 CREATE UNIQUE INDEX r35_payout ON r1_documents((data->>'ref')) WHERE kind='t.capPayout';
 CREATE TABLE r37_editions(
 issue uuid PRIMARY KEY REFERENCES r1_documents(id), seal uuid NOT NULL REFERENCES r1_documents(id),
 company uuid NOT NULL REFERENCES r0_records(id), topic text NOT NULL CHECK(topic IN ('35','37')),
 signature text NOT NULL, payload jsonb NOT NULL CHECK(jsonb_typeof(payload)='object'),
 UNIQUE(seal,topic));
 `);
  }
  async down(db: QueryRunner) {
    const [guard] =
      await db.query(`SELECT EXISTS(SELECT 1 FROM r1_documents WHERE data->'trade'->>'module' IN ('35','37'))
 OR EXISTS(SELECT 1 FROM r37_editions)
 OR EXISTS(SELECT 1 FROM r2_journal WHERE debit='CAPITAL' OR credit='CAPITAL')
 OR EXISTS(SELECT 1 FROM r0_records WHERE kind IN ('shareholder','shareClass'))
 OR EXISTS(SELECT 1 FROM r3_trial WHERE module IN ('35','37')) AS used`);
    if (guard.used) throw Error('已有权益与报告业务，须前向修复');
    const checks: { conname: string; definition: string }[] = await db.query(
      "SELECT conname,pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid='r2_journal'::regclass AND contype='c' AND pg_get_constraintdef(oid) ~ '(debit|credit)'",
    );
    const quote = (s: string) => '"' + s.replaceAll('"', '""') + '"';
    for (const c of checks) await db.query('ALTER TABLE r2_journal DROP CONSTRAINT ' + quote(c.conname));
    await db.query(`DROP TABLE r37_editions;
 DROP INDEX r35_cash_ref,r35_allocation,r35_payout;
 ALTER TABLE r3_trial DROP CONSTRAINT r3_trial_module_check;
 ALTER TABLE r3_trial ADD CONSTRAINT r3_trial_module_check CHECK(module IN ('31','32','33','34','36'));
 ALTER TYPE r2_book RENAME TO r35_book;
 CREATE TYPE r2_book AS ENUM ('CASH','AP','AR','STOCK','FIELD','CROP','TRANSIT','SALES','COGS','OPEN','DUE_IN','DUE_OUT','LOSS','EXPENSE','CASH_TRANSIT','FX','REVAL');
 ALTER TABLE r2_journal ALTER COLUMN debit TYPE r2_book USING debit::text::r2_book, ALTER COLUMN credit TYPE r2_book USING credit::text::r2_book;
 DROP TYPE r35_book`);
    for (const c of checks)
      await db.query('ALTER TABLE r2_journal ADD CONSTRAINT ' + quote(c.conname) + ' ' + c.definition);
  }
}
