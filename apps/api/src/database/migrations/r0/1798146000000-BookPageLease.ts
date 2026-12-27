import type { MigrationInterface, QueryRunner } from 'typeorm';

// Optional isolated reader upgrade after BookAccess. No grants or row changes on installation.
export class BookPageLease1798146000000 implements MigrationInterface {
  async up(db: QueryRunner) {
    if (!db.isTransactionActive) throw new Error('分页检查安装需要事务');
    await db.query('LOCK TABLE r34.reader, r34.holder, r34.capture IN SHARE MODE');
    await db.query(`CREATE FUNCTION r34.page_budget(s jsonb, token uuid) RETURNS integer
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
      DECLARE who uuid := r34.reader_id(s); remaining integer;
      BEGIN
        SELECT floor(extract(epoch FROM c.expires-clock_timestamp())*1000)::integer INTO remaining
          FROM r34.capture c JOIN r34.holder a USING(run)
          WHERE c.run=token AND c.scope=s AND a.binding=who AND a.login=session_user AND c.state='READING'
          FOR SHARE OF c;
        IF remaining IS NULL OR remaining <= 0 THEN RAISE EXCEPTION '分页租约失效'; END IF;
        RETURN remaining;
      END $$`);
    await db.query('REVOKE ALL ON FUNCTION r34.page_budget(jsonb,uuid) FROM PUBLIC');
  }
  async down(db: QueryRunner) {
    if (!db.isTransactionActive) throw new Error('分页检查回退需要事务');
    await db.query('LOCK TABLE r34.capture IN SHARE MODE');
    const [row] = await db.query(
      "SELECT EXISTS(SELECT FROM r34.capture WHERE state='READING' AND expires>clock_timestamp()) AS busy",
    );
    if (row.busy) throw new Error('仍在采集，禁止回退分页检查');
    await db.query('DROP FUNCTION r34.page_budget(jsonb,uuid)');
  }
}
