import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Adds explicit provenance and request idempotency to the existing immutable FX snapshots. */
export class FlockArCompanyFxControls1796731300000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE fin_flock_ar_fx_quotes
        ADD COLUMN control_purpose text NOT NULL DEFAULT 'LEGACY_UNVERIFIED'
          CHECK (control_purpose IN ('PRODUCTION','TEST','LEGACY_UNVERIFIED')),
        ADD COLUMN request_key text NOT NULL DEFAULT '';
      ALTER TABLE fin_flock_ar_fx_periods
        ADD COLUMN control_purpose text NOT NULL DEFAULT 'LEGACY_UNVERIFIED'
          CHECK (control_purpose IN ('PRODUCTION','TEST','LEGACY_UNVERIFIED')),
        ADD COLUMN request_key text NOT NULL DEFAULT '';
      CREATE UNIQUE INDEX uq_flock_ar_fx_quote_request_key
        ON fin_flock_ar_fx_quotes(company_code,rate_date,request_key) WHERE request_key<>'';
      CREATE UNIQUE INDEX uq_flock_ar_fx_period_request_key
        ON fin_flock_ar_fx_periods(company_code,period_month,request_key) WHERE request_key<>'';
      COMMENT ON COLUMN fin_flock_ar_fx_quotes.control_purpose IS
        'LEGACY_UNVERIFIED preserves pre-control rows without claiming production provenance; new approved rates use PRODUCTION.';
      COMMENT ON COLUMN fin_flock_ar_fx_periods.control_purpose IS
        'LEGACY_UNVERIFIED preserves pre-control rows without claiming production provenance; production opening requires an appended PRODUCTION version.';
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      LOCK TABLE fin_flock_ar_fx_quotes, fin_flock_ar_fx_periods IN ACCESS EXCLUSIVE MODE;
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM fin_flock_ar_fx_quotes WHERE control_purpose='PRODUCTION')
          OR EXISTS (SELECT 1 FROM fin_flock_ar_fx_periods WHERE control_purpose='PRODUCTION') THEN
          RAISE EXCEPTION 'FLOCK_AR_COMPANY_FX_DOWN_HOLD: production controls have been used';
        END IF;
      END $$;
      DROP INDEX uq_flock_ar_fx_quote_request_key;
      DROP INDEX uq_flock_ar_fx_period_request_key;
      ALTER TABLE fin_flock_ar_fx_quotes DROP COLUMN request_key,DROP COLUMN control_purpose;
      ALTER TABLE fin_flock_ar_fx_periods DROP COLUMN request_key,DROP COLUMN control_purpose;
    `);
  }
}
