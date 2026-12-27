import type { MigrationInterface, QueryRunner } from 'typeorm';

// @allow-data-dml: UPDATE, DELETE and TRUNCATE are trigger events blocking mutations. This installer creates no rows.
// Optional isolated registry only. Never grant the capture login access to mappings.
export class BookMapping1798149600000 implements MigrationInterface {
  async up(db: QueryRunner) {
    if (!db.isTransactionActive) throw new Error('映射安装需要事务');
    await db.query(`CREATE TABLE r34.mapping_grant (
      member uuid NOT NULL REFERENCES public.r0_users(id), company text NOT NULL, book text NOT NULL,
      duty text NOT NULL CHECK(duty IN ('MAKE','CHECK','READ')),
      PRIMARY KEY(member,company,book)
    )`);
    await db.query(`CREATE TABLE r34.proposal (
      id uuid PRIMARY KEY, run uuid NOT NULL REFERENCES r34.capture(run),
      company text NOT NULL, book text NOT NULL, stable text NOT NULL,
      customer uuid NOT NULL REFERENCES public.r0_records(id), version integer NOT NULL CHECK(version>0),
      since date NOT NULL, until_date date NOT NULL CHECK(until_date>since),
      maker uuid NOT NULL REFERENCES public.r0_users(id), person uuid NOT NULL REFERENCES public.r0_people(id),
      proof uuid UNIQUE NOT NULL REFERENCES public.r0_files(id),
      created timestamptz NOT NULL DEFAULT clock_timestamp()
    )`);
    await db.query(`CREATE TABLE r34.decision (
      id uuid PRIMARY KEY REFERENCES r34.proposal(id), verdict text NOT NULL CHECK(verdict IN ('APPROVED','WITHDRAWN')),
      actor uuid NOT NULL REFERENCES public.r0_users(id), person uuid NOT NULL REFERENCES public.r0_people(id),
      decided timestamptz NOT NULL DEFAULT clock_timestamp()
    )`);
    await db.query(`CREATE TABLE r34.stop_request (
      id uuid PRIMARY KEY, proposal uuid NOT NULL REFERENCES r34.decision(id),
      stop_date date NOT NULL, maker uuid NOT NULL REFERENCES public.r0_users(id),
      person uuid NOT NULL REFERENCES public.r0_people(id), proof uuid UNIQUE NOT NULL REFERENCES public.r0_files(id),
      created timestamptz NOT NULL DEFAULT clock_timestamp(), UNIQUE(id,proposal)
    )`);
    await db.query(`CREATE TABLE r34.stopped (
      id uuid PRIMARY KEY, proposal uuid UNIQUE NOT NULL, reviewer uuid NOT NULL REFERENCES public.r0_users(id),
      person uuid NOT NULL REFERENCES public.r0_people(id), decided timestamptz NOT NULL DEFAULT clock_timestamp(),
      FOREIGN KEY (id,proposal) REFERENCES r34.stop_request(id,proposal)
    )`);
    await db.query(`CREATE VIEW r34.mapping_period AS SELECT p.id,
      COALESCE(r.stop_date,p.until_date) AS ends FROM r34.proposal p
      LEFT JOIN r34.stopped s ON s.proposal=p.id LEFT JOIN r34.stop_request r ON r.id=s.id`);
    await db.query('REVOKE ALL ON r34.stop_request,r34.stopped,r34.mapping_period FROM PUBLIC');
    await db.query('CREATE INDEX mapping_book ON r34.proposal(company,book,stable,customer)');
    await db.query('REVOKE ALL ON r34.mapping_grant,r34.proposal,r34.decision FROM PUBLIC');
    for (const table of ['proposal', 'decision', 'stop_request', 'stopped']) {
      await db.query(`CREATE TRIGGER keep_history BEFORE UPDATE OR DELETE ON r34.${table}
        FOR EACH ROW EXECUTE FUNCTION r34.protect_history()`);
      await db.query(`CREATE TRIGGER no_truncate BEFORE TRUNCATE ON r34.${table}
        FOR EACH STATEMENT EXECUTE FUNCTION r34.protect_history()`);
    }
  }
  async down(db: QueryRunner) {
    if (!db.isTransactionActive) throw new Error('映射回退需要事务');
    await db.query(
      'LOCK TABLE r34.mapping_grant,r34.proposal,r34.decision,r34.stop_request,r34.stopped IN ACCESS EXCLUSIVE MODE',
    );
    const [row] = await db.query(`SELECT EXISTS(SELECT FROM r34.mapping_grant)
      OR EXISTS(SELECT FROM r34.proposal) OR EXISTS(SELECT FROM r34.decision) AS used`);
    if (row.used) throw new Error('存在映射授权或历史，拒绝回退');
    await db.query('DROP VIEW r34.mapping_period');
    await db.query('DROP TABLE r34.stopped,r34.stop_request,r34.decision,r34.proposal,r34.mapping_grant');
  }
}
