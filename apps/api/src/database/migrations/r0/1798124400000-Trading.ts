import { MigrationInterface, QueryRunner } from 'typeorm';

export class Trading1798124400000 implements MigrationInterface {
  async up(db: QueryRunner) {
    await db.query(`CREATE TYPE r2_book AS ENUM ('CASH','AP','AR','STOCK','FIELD','CROP','TRANSIT','SALES','COGS','OPEN','DUE_IN','DUE_OUT','LOSS');
 CREATE TABLE r2_journal(
 doc uuid NOT NULL, version int NOT NULL, line int NOT NULL CHECK(line>0),
 company uuid NOT NULL REFERENCES r0_records(id), day date NOT NULL, currency text NOT NULL,
 debit r2_book NOT NULL, credit r2_book NOT NULL, amount numeric(28,0) NOT NULL CHECK(amount>0),
 debt uuid NOT NULL REFERENCES r1_documents(id), party uuid REFERENCES r0_records(id),
 account uuid REFERENCES r0_records(id), lot uuid REFERENCES r1_lots(id),
 PRIMARY KEY(doc,version,line), CHECK(debit<>credit),
 CHECK((debit='CASH' OR credit='CASH')=(account IS NOT NULL)),
 FOREIGN KEY(doc,version) REFERENCES r1_steps(doc,version));
 CREATE INDEX r2_period ON r2_journal(company,day,debt);
 CREATE TABLE r2_values(
 lot uuid PRIMARY KEY REFERENCES r1_lots(id), doc uuid NOT NULL,version int NOT NULL,
 amount numeric(28,0) NOT NULL CHECK(amount>=0), basis jsonb NOT NULL,
 FOREIGN KEY(doc,version) REFERENCES r1_steps(doc,version));
 CREATE UNIQUE INDEX r2_open_cash ON r1_documents(anchor) WHERE kind='t.open' AND stage='POSTED';
 CREATE UNIQUE INDEX r2_external ON r1_documents(company,kind,(data->'trade'->>'external'))
 WHERE data->'trade'->>'external' IS NOT NULL;
 CREATE UNIQUE INDEX r2_month ON r1_documents(company,(data->'trade'->>'period'))
 WHERE kind='t.month' AND stage='SEALED';
 ALTER TABLE r0_users ADD COLUMN valid_until timestamptz;`);
  }
  async down(db: QueryRunner) {
    const [guard] = await db.query(
      "SELECT EXISTS(SELECT 1 FROM r1_documents WHERE kind LIKE 't.%') OR EXISTS(SELECT 1 FROM r0_users WHERE valid_until IS NOT NULL) OR EXISTS(SELECT 1 FROM r0_records WHERE kind IN ('tenure','cash','price','driver','vehicle')) AS used",
    );
    if (guard.used) throw new Error('交易或任职数据已存在，请前向修复');
    await db.query(`ALTER TABLE r0_users DROP COLUMN valid_until;
 DROP INDEX r2_month,r2_external,r2_open_cash;
 DROP TABLE r2_values,r2_journal; DROP TYPE r2_book`);
  }
}
