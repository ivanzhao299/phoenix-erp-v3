/** @allow-data-dml: CREATE TRIGGER handles immutable-row UPDATE/DELETE events; migration contains no business data writes. */
import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Append-only company/currency eligibility requests and decisions for flock AR rollout. */
export class FlockArCurrencyPolicies1796731200000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS fin_flock_ar_currency_policy_events (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        company_code text NOT NULL CHECK (btrim(company_code) <> ''),
        currency_code varchar(3) NOT NULL CHECK (currency_code IN ('CNY','LAK')),
        functional_currency varchar(3) NOT NULL DEFAULT 'CNY' CHECK (functional_currency = 'CNY'),
        event_version integer NOT NULL CHECK (event_version > 0),
        event_type text NOT NULL CHECK (event_type IN ('SUBMITTED','APPROVED','REJECTED','SUSPENDED')),
        valid_from date,
        valid_through_exclusive date,
        approval_reference text NOT NULL DEFAULT '',
        request_key text NOT NULL DEFAULT '',
        target_version integer,
        effective_date date,
        submitted_by text NOT NULL CHECK (btrim(submitted_by) <> ''),
        actor text NOT NULL CHECK (btrim(actor) <> ''),
        decision_reference text NOT NULL DEFAULT '',
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE(company_code, currency_code, event_version),
        FOREIGN KEY (company_code,currency_code,target_version)
          REFERENCES fin_flock_ar_currency_policy_events(company_code,currency_code,event_version),
        CHECK ((event_type = 'SUBMITTED'
                AND valid_from IS NOT NULL AND valid_through_exclusive IS NOT NULL
                AND valid_from < valid_through_exclusive
                AND btrim(approval_reference) <> '' AND btrim(request_key) <> ''
                AND target_version IS NULL AND effective_date IS NULL AND actor=submitted_by)
            OR ((event_type='APPROVED' OR event_type='REJECTED')
                AND valid_from IS NULL AND valid_through_exclusive IS NULL
                AND target_version IS NOT NULL AND target_version > 0 AND target_version < event_version
                AND effective_date IS NULL AND actor<>submitted_by)
            OR (event_type = 'SUSPENDED'
                AND valid_from IS NULL AND valid_through_exclusive IS NULL
                AND target_version IS NOT NULL AND target_version > 0 AND target_version < event_version AND effective_date IS NOT NULL
                AND btrim(decision_reference) <> ''))
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uq_flock_ar_currency_policy_terminal_decision
        ON fin_flock_ar_currency_policy_events(company_code,currency_code,target_version)
        WHERE event_type='APPROVED' OR event_type='REJECTED';
      CREATE UNIQUE INDEX IF NOT EXISTS uq_flock_ar_currency_policy_suspension
        ON fin_flock_ar_currency_policy_events(company_code,currency_code,target_version)
        WHERE event_type='SUSPENDED';
      CREATE UNIQUE INDEX IF NOT EXISTS uq_flock_ar_currency_policy_request_key
        ON fin_flock_ar_currency_policy_events(company_code, currency_code, request_key)
        WHERE request_key <> '';
      CREATE INDEX IF NOT EXISTS ix_flock_ar_currency_policy_history
        ON fin_flock_ar_currency_policy_events(company_code, currency_code, event_version DESC);
      CREATE INDEX IF NOT EXISTS ix_flock_ar_currency_policy_submissions
        ON fin_flock_ar_currency_policy_events(company_code, currency_code, valid_from, valid_through_exclusive)
        WHERE event_type = 'SUBMITTED';
      CREATE INDEX IF NOT EXISTS ix_flock_ar_currency_policy_target
        ON fin_flock_ar_currency_policy_events(company_code,currency_code,target_version,event_type);
      CREATE FUNCTION protect_flock_ar_currency_policy_event() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'FLOCK_AR_CURRENCY_POLICY_IMMUTABLE' USING ERRCODE='23514';
      END $$;
      DROP TRIGGER IF EXISTS protect_flock_ar_currency_policy_event ON fin_flock_ar_currency_policy_events;
      CREATE TRIGGER protect_flock_ar_currency_policy_event
        BEFORE UPDATE OR DELETE ON fin_flock_ar_currency_policy_events
        FOR EACH ROW EXECUTE FUNCTION protect_flock_ar_currency_policy_event();
      DROP TRIGGER IF EXISTS protect_flock_ar_currency_policy_truncate ON fin_flock_ar_currency_policy_events;
      CREATE TRIGGER protect_flock_ar_currency_policy_truncate
        BEFORE TRUNCATE ON fin_flock_ar_currency_policy_events
        FOR EACH STATEMENT EXECUTE FUNCTION protect_flock_ar_currency_policy_event();
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      LOCK TABLE fin_flock_ar_currency_policy_events IN ACCESS EXCLUSIVE MODE;
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM fin_flock_ar_currency_policy_events) THEN
          RAISE EXCEPTION 'FLOCK_AR_CURRENCY_POLICY_DOWN_HOLD: policy history exists';
        END IF;
      END $$;
      DROP TABLE fin_flock_ar_currency_policy_events;
      DROP FUNCTION protect_flock_ar_currency_policy_event();
    `);
  }
}
