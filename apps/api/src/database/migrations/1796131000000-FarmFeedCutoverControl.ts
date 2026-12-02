import { MigrationInterface, QueryRunner } from 'typeorm';

export class FarmFeedCutoverControl1796131000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner) {
    await queryRunner.query(`CREATE TABLE farm_feed_cutover (
      id smallint PRIMARY KEY CHECK (id=1),
      state text NOT NULL CHECK (state IN ('LEGACY','FROZEN','SIGNED','OPEN','PAUSED')),
      version integer NOT NULL DEFAULT 0 CHECK (version>=0),
      cutover_day date,
      legacy_write_allowed boolean NOT NULL DEFAULT false,
      legacy_retired boolean NOT NULL DEFAULT false,
      CHECK (NOT legacy_retired OR (NOT legacy_write_allowed AND cutover_day IS NOT NULL)),
      farms jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(farms)='array'),
      CHECK ((cutover_day IS NULL AND (state='LEGACY' OR state='FROZEN'))
          OR (cutover_day IS NOT NULL AND state<>'LEGACY' AND state<>'FROZEN'))
    );
    CREATE TABLE farm_feed_cutover_audit (
      receipt text PRIMARY KEY,
      operator text NOT NULL,
      request jsonb NOT NULL,
      response jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp()
    );
    CREATE TABLE farm_feed_day_audit (
      company_code text NOT NULL,
      farm_code text NOT NULL,
      ledger_date date NOT NULL,
      version integer NOT NULL,
      operator text NOT NULL,
      reason text NOT NULL,
      before_items jsonb NOT NULL,
      after_items jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY(company_code,farm_code,ledger_date,version)
    )`);
  }

  async down(queryRunner: QueryRunner) {
    await queryRunner.query(`LOCK TABLE farm_feed_cutover, farm_feed_cutover_audit, farm_feed_day_audit IN ACCESS EXCLUSIVE MODE;
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM farm_feed_cutover_audit)
          OR EXISTS (SELECT 1 FROM farm_feed_day_audit)
          OR EXISTS (SELECT 1 FROM farm_feed_cutover WHERE cutover_day IS NOT NULL)
        THEN RAISE EXCEPTION 'Feed cutover facts prevent a lossy rollback'; END IF;
      END $$;
      DROP TABLE farm_feed_day_audit;
      DROP TABLE farm_feed_cutover_audit;
      DROP TABLE farm_feed_cutover`);
  }
}
