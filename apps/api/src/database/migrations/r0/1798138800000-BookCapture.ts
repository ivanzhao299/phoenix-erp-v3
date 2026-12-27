import type { MigrationInterface, QueryRunner } from 'typeorm';

// @allow-data-dml: UPDATE, DELETE and TRUNCATE occur only in immutable-history trigger definitions. No business rows are written.
// Staged separately from the five installed versions. No runtime grants or startup migration.
export class BookCapture1798138800000 implements MigrationInterface {
  async up(db: QueryRunner) {
    if (!db.isTransactionActive) throw new Error('核对库安装需要事务');
    await db.query('CREATE SCHEMA r34');
    await db.query('REVOKE ALL ON SCHEMA r34 FROM PUBLIC');
    await db.query(`CREATE TABLE r34.content (
      digest text PRIMARY KEY, lines jsonb NOT NULL CHECK(jsonb_typeof(lines)='array')
    )`);
    await db.query('REVOKE ALL ON r34.content FROM PUBLIC');
    await db.query(`CREATE TABLE r34.capture (
      seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      run uuid UNIQUE NOT NULL,
      company text NOT NULL, book text NOT NULL, period text NOT NULL,
      scope jsonb NOT NULL,
      started timestamptz NOT NULL DEFAULT clock_timestamp(),
      expires timestamptz NOT NULL,
      finished timestamptz,
      state text NOT NULL CHECK(state IN ('READING','LOST','FAILED','COMPLETE')),
      content text REFERENCES r34.content(digest),
      snapshot jsonb,
      CHECK ((state = 'COMPLETE') = (content IS NOT NULL)),
      manifest jsonb,
      CHECK ((state = 'READING') = (finished IS NULL)),
      CHECK ((state = 'COMPLETE') = (snapshot IS NOT NULL)),
      CHECK ((state = 'COMPLETE') = (manifest IS NOT NULL)),
      CHECK (expires > started AND (finished IS NULL OR finished >= started)),
      CHECK ((company = scope->>'company' AND book = scope->>'book' AND period = scope->>'period') IS TRUE)
    )`);
    await db.query(
      "CREATE UNIQUE INDEX capture_lease ON r34.capture(company,book,period) WHERE state='READING'",
    );
    await db.query('CREATE INDEX capture_history ON r34.capture(company,book,period,seq DESC)');
    await db.query('REVOKE ALL ON r34.capture FROM PUBLIC');
    await db.query(`CREATE FUNCTION r34.protect_history() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_TABLE_NAME='capture' AND TG_OP='UPDATE' THEN
          IF OLD.state='READING' AND NEW.state IN ('COMPLETE','FAILED','LOST')
            AND (OLD.seq,OLD.run,OLD.company,OLD.book,OLD.period,OLD.scope,OLD.started,OLD.expires)
            IS NOT DISTINCT FROM (NEW.seq,NEW.run,NEW.company,NEW.book,NEW.period,NEW.scope,NEW.started,NEW.expires)
          THEN RETURN NEW; END IF;
        END IF;
        RAISE EXCEPTION '只读采集历史禁止改写';
      END;
    $$`);
    await db.query('REVOKE ALL ON FUNCTION r34.protect_history() FROM PUBLIC');
    for (const table of ['capture', 'content']) {
      await db.query(`CREATE TRIGGER immutable_rows BEFORE UPDATE OR DELETE ON r34.${table}
        FOR EACH ROW EXECUTE FUNCTION r34.protect_history()`);
      await db.query(`CREATE TRIGGER no_truncate BEFORE TRUNCATE ON r34.${table}
        FOR EACH STATEMENT EXECUTE FUNCTION r34.protect_history()`);
    }
  }
  async down(db: QueryRunner) {
    if (!db.isTransactionActive) throw new Error('核对库回退需要事务');
    await db.query('LOCK TABLE r34.capture,r34.content IN ACCESS EXCLUSIVE MODE');
    const [row] = await db.query(
      'SELECT EXISTS(SELECT FROM r34.capture) OR EXISTS(SELECT FROM r34.content) AS used',
    );
    if (row.used) throw new Error('存在采集历史，须前向修复');
    await db.query('DROP TABLE r34.capture');
    await db.query('DROP TABLE r34.content');
    await db.query('DROP FUNCTION r34.protect_history()');
    await db.query('DROP SCHEMA r34 RESTRICT');
  }
}
