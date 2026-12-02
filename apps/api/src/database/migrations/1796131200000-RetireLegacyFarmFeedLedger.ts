import { MigrationInterface, QueryRunner } from 'typeorm';

export class RetireLegacyFarmFeedLedger1796131200000 implements MigrationInterface {
  async up(queryRunner: QueryRunner) {
    await queryRunner.query(`ALTER TABLE farm_feed_cutover ADD COLUMN IF NOT EXISTS legacy_retired boolean NOT NULL DEFAULT false`);
    const [column] = await queryRunner.query(`SELECT a.atttypid='boolean'::regtype AND a.attnotnull
      AND pg_get_expr(d.adbin,d.adrelid)='false' AS valid
      FROM pg_attribute a
      LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
      WHERE a.attrelid='farm_feed_cutover'::regclass AND a.attname='legacy_retired' AND NOT a.attisdropped`);
    if (column?.valid !== true) throw new Error('Incompatible farm_feed_cutover.legacy_retired column');
    await queryRunner.query(`ALTER TABLE farm_feed_cutover ADD CONSTRAINT ck_farm_feed_legacy_retired
      CHECK (NOT legacy_retired OR (NOT legacy_write_allowed AND cutover_day IS NOT NULL))`);
  }

  async down(queryRunner: QueryRunner) {
    await queryRunner.query(`LOCK TABLE farm_feed_cutover IN ACCESS EXCLUSIVE MODE;
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM farm_feed_cutover WHERE legacy_retired) THEN
          RAISE EXCEPTION 'Legacy feed retirement has taken effect';
        END IF;
      END $$;
      ALTER TABLE farm_feed_cutover DROP CONSTRAINT ck_farm_feed_legacy_retired, DROP COLUMN legacy_retired`);
  }
}
