import type { MigrationInterface, QueryRunner } from 'typeorm';

/** @allow-data-dml: immutable history guards are trigger declarations, and no grants are seeded. */
export class FlockArRuntimeActivations1796731400000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE fin_flock_ar_currency_runtime_events (
        company_code text NOT NULL CHECK (btrim(company_code) <> ''),
        currency_code varchar(3) NOT NULL CHECK (currency_code IN ('CNY','LAK')),
        event_version integer NOT NULL CHECK (event_version > 0),
        action text NOT NULL CHECK (action IN ('ACTIVATED','HOLD')),
        effective_from date NOT NULL,
        policy_approval_version integer,
        source_reference text NOT NULL CHECK (btrim(source_reference) <> ''),
        actor text NOT NULL CHECK (btrim(actor) <> ''),
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (company_code, currency_code, event_version),
        FOREIGN KEY (company_code, currency_code, policy_approval_version)
          REFERENCES fin_flock_ar_currency_policy_events(company_code, currency_code, event_version),
        CHECK ((action = 'ACTIVATED' AND policy_approval_version IS NOT NULL)
          OR (action = 'HOLD' AND policy_approval_version IS NULL))
      );
      CREATE INDEX ix_flock_ar_currency_runtime_effective
        ON fin_flock_ar_currency_runtime_events(company_code, currency_code, effective_from DESC, event_version DESC);
      CREATE FUNCTION require_flock_ar_runtime_approved_policy() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.action = 'ACTIVATED' AND NOT EXISTS (
          SELECT 1
          FROM fin_flock_ar_currency_policy_events approval
          JOIN fin_flock_ar_currency_policy_events submission ON submission.company_code=approval.company_code
            AND submission.currency_code=approval.currency_code AND submission.event_version=approval.target_version
            AND submission.event_type='SUBMITTED'
          WHERE approval.company_code=NEW.company_code AND approval.currency_code=NEW.currency_code
            AND approval.event_version=NEW.policy_approval_version AND approval.event_type='APPROVED'
            AND submission.valid_from<=NEW.effective_from AND NEW.effective_from<submission.valid_through_exclusive
            AND NOT EXISTS (
              SELECT 1 FROM fin_flock_ar_currency_policy_events suspension
              WHERE suspension.company_code=approval.company_code AND suspension.currency_code=approval.currency_code
                AND suspension.event_type='SUSPENDED' AND suspension.target_version=submission.event_version
                AND suspension.effective_date<=NEW.effective_from
            )
        ) THEN
          RAISE EXCEPTION 'FLOCK_AR_RUNTIME_APPROVED_POLICY_REQUIRED' USING ERRCODE='23514';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER require_flock_ar_runtime_approved_policy
        BEFORE INSERT ON fin_flock_ar_currency_runtime_events
        FOR EACH ROW EXECUTE FUNCTION require_flock_ar_runtime_approved_policy();
      CREATE TRIGGER protect_flock_ar_runtime_history
        BEFORE UPDATE OR DELETE ON fin_flock_ar_currency_runtime_events
        FOR EACH ROW EXECUTE FUNCTION protect_flock_ar_currency_policy_event();
      CREATE TRIGGER protect_flock_ar_runtime_history_from_truncate
        BEFORE TRUNCATE ON fin_flock_ar_currency_runtime_events
        FOR EACH STATEMENT EXECUTE FUNCTION protect_flock_ar_currency_policy_event();
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      LOCK TABLE fin_flock_ar_currency_runtime_events IN ACCESS EXCLUSIVE MODE;
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM fin_flock_ar_currency_runtime_events) THEN
          RAISE EXCEPTION 'FLOCK_AR_RUNTIME_DOWN_HOLD: rollout history exists';
        END IF;
      END $$;
      DROP TABLE fin_flock_ar_currency_runtime_events;
      DROP FUNCTION require_flock_ar_runtime_approved_policy();
    `);
  }
}
