import type { MigrationInterface, QueryRunner } from 'typeorm';

/** @allow-data-dml: UPDATE/DELETE/TRUNCATE tokens occur only in immutable-history trigger declarations. */
export class FlockArManualFxRanges1796821200000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE fin_flock_ar_fx_range_events (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        company_code text NOT NULL CHECK (btrim(company_code) <> ''),
        event_type text NOT NULL CHECK (event_type IN ('SUBMITTED','APPROVED','REJECTED')),
        request_kind text CHECK (request_kind IN ('PUBLISH','REPLACE','STOP')),
        valid_from date,
        valid_through_exclusive date,
        rate numeric(18,8),
        source_reference text NOT NULL CHECK (btrim(source_reference) <> ''),
        actor text NOT NULL CHECK (btrim(actor) <> ''),
        request_key text NOT NULL CHECK (btrim(request_key) <> ''),
        target_request_id bigint,
        expected_days jsonb,
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (company_code, id),
        UNIQUE (company_code, id, event_type),
        UNIQUE (company_code, request_key),
        FOREIGN KEY (company_code, target_request_id)
          REFERENCES fin_flock_ar_fx_range_events(company_code, id),
        CHECK (
          (event_type='SUBMITTED' AND request_kind IS NOT NULL AND valid_from IS NOT NULL
            AND valid_through_exclusive IS NOT NULL AND valid_from < valid_through_exclusive
            AND valid_through_exclusive-valid_from <= 31
            AND date_trunc('month', valid_from)::date = date_trunc('month', valid_through_exclusive - 1)::date
            AND expected_days IS NOT NULL AND jsonb_typeof(expected_days)='array'
            AND target_request_id IS NULL
            AND ((request_kind='STOP' AND rate IS NULL)
              OR (request_kind IN ('PUBLISH','REPLACE') AND rate IS NOT NULL AND rate > 0)))
          OR
          (event_type IN ('APPROVED','REJECTED') AND request_kind IS NULL AND valid_from IS NULL
            AND valid_through_exclusive IS NULL AND rate IS NULL AND expected_days IS NULL
            AND target_request_id IS NOT NULL)
        )
      );
      CREATE UNIQUE INDEX uq_flock_ar_fx_range_terminal
        ON fin_flock_ar_fx_range_events(company_code, target_request_id)
        WHERE event_type IN ('APPROVED','REJECTED');
      CREATE INDEX ix_flock_ar_fx_range_company_date
        ON fin_flock_ar_fx_range_events(company_code, valid_from, valid_through_exclusive)
        WHERE event_type='SUBMITTED';

      CREATE UNIQUE INDEX uq_flock_ar_fx_quotes_company_id
        ON fin_flock_ar_fx_quotes(company_code, id);

      CREATE TABLE fin_flock_ar_fx_day_decisions (
        company_code text NOT NULL CHECK (btrim(company_code) <> ''),
        rate_date date NOT NULL,
        version integer NOT NULL CHECK (version > 0),
        approval_event_id bigint NOT NULL,
        decision_event_type text NOT NULL DEFAULT 'APPROVED' CHECK (decision_event_type='APPROVED'),
        action text NOT NULL CHECK (action IN ('APPLY','STOP')),
        quote_id bigint,
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (company_code, rate_date, version),
        CONSTRAINT fk_flock_ar_fx_day_approval
          FOREIGN KEY (company_code, approval_event_id, decision_event_type)
          REFERENCES fin_flock_ar_fx_range_events(company_code, id, event_type),
        FOREIGN KEY (company_code, quote_id)
          REFERENCES fin_flock_ar_fx_quotes(company_code, id),
        CHECK ((action='APPLY' AND quote_id IS NOT NULL) OR (action='STOP' AND quote_id IS NULL))
      );
    `);
    await queryRunner.query(`
      CREATE INDEX ix_flock_ar_fx_day_approval_event
        ON fin_flock_ar_fx_day_decisions(company_code, approval_event_id);
    `);
    await queryRunner.query(`
      CREATE FUNCTION validate_flock_ar_fx_range_event() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE request_row fin_flock_ar_fx_range_events%ROWTYPE;
      BEGIN
        IF NEW.event_type IN ('APPROVED','REJECTED') THEN
          SELECT * INTO request_row FROM fin_flock_ar_fx_range_events
          WHERE company_code=NEW.company_code AND id=NEW.target_request_id AND event_type='SUBMITTED';
          IF NOT FOUND THEN
            RAISE EXCEPTION 'FLOCK_AR_FX_REQUEST_REQUIRED' USING ERRCODE='23514';
          END IF;
          IF NEW.actor=request_row.actor THEN
            RAISE EXCEPTION 'FLOCK_AR_FX_INDEPENDENT_REVIEW_REQUIRED' USING ERRCODE='23514';
          END IF;
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER validate_flock_ar_fx_range_event
        BEFORE INSERT ON fin_flock_ar_fx_range_events
        FOR EACH ROW EXECUTE FUNCTION validate_flock_ar_fx_range_event();

      CREATE FUNCTION validate_flock_ar_fx_day_decision() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE approval_row fin_flock_ar_fx_range_events%ROWTYPE;
              request_row fin_flock_ar_fx_range_events%ROWTYPE;
              quote_row fin_flock_ar_fx_quotes%ROWTYPE;
      BEGIN
        SELECT * INTO approval_row FROM fin_flock_ar_fx_range_events
        WHERE company_code=NEW.company_code AND id=NEW.approval_event_id AND event_type='APPROVED';
        IF NOT FOUND THEN
          RAISE EXCEPTION 'FLOCK_AR_FX_APPROVAL_REQUIRED' USING ERRCODE='23514';
        END IF;
        SELECT * INTO request_row FROM fin_flock_ar_fx_range_events
        WHERE company_code=approval_row.company_code AND id=approval_row.target_request_id
          AND event_type='SUBMITTED'
          AND valid_from<=NEW.rate_date AND NEW.rate_date<valid_through_exclusive
          AND ((NEW.action='STOP' AND request_kind='STOP')
            OR (NEW.action='APPLY' AND request_kind IN ('PUBLISH','REPLACE')));
        IF NOT FOUND THEN
          RAISE EXCEPTION 'FLOCK_AR_FX_DAY_OUTSIDE_APPROVED_RANGE' USING ERRCODE='23514';
        END IF;
        IF NEW.action='APPLY' THEN
          SELECT * INTO quote_row FROM fin_flock_ar_fx_quotes WHERE id=NEW.quote_id AND company_code=NEW.company_code;
          IF NOT FOUND OR quote_row.rate_date<>NEW.rate_date OR quote_row.control_purpose<>'PRODUCTION'
             OR quote_row.rate<>request_row.rate OR quote_row.source_reference<>request_row.source_reference
             OR quote_row.approved_by<>approval_row.actor
             OR upper(regexp_replace(btrim(quote_row.source_reference), '[[:space:]]+', '', 'g')) = 'ISSUE-677-SYNTHETIC-2026-12-05' THEN
            RAISE EXCEPTION 'FLOCK_AR_FX_PRODUCTION_QUOTE_REQUIRED' USING ERRCODE='23514';
          END IF;
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER validate_flock_ar_fx_day_decision
        BEFORE INSERT ON fin_flock_ar_fx_day_decisions
        FOR EACH ROW EXECUTE FUNCTION validate_flock_ar_fx_day_decision();

      CREATE FUNCTION protect_flock_ar_fx_range_history() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'FLOCK_AR_FX_RANGE_IMMUTABLE' USING ERRCODE='23514';
      END $$;
      CREATE TRIGGER protect_flock_ar_fx_range_events
        BEFORE UPDATE OR DELETE ON fin_flock_ar_fx_range_events
        FOR EACH ROW EXECUTE FUNCTION protect_flock_ar_fx_range_history();
      CREATE TRIGGER protect_flock_ar_fx_range_events_truncate
        BEFORE TRUNCATE ON fin_flock_ar_fx_range_events
        FOR EACH STATEMENT EXECUTE FUNCTION protect_flock_ar_fx_range_history();
      CREATE TRIGGER protect_flock_ar_fx_day_decisions
        BEFORE UPDATE OR DELETE ON fin_flock_ar_fx_day_decisions
        FOR EACH ROW EXECUTE FUNCTION protect_flock_ar_fx_range_history();
      CREATE TRIGGER protect_flock_ar_fx_day_decisions_truncate
        BEFORE TRUNCATE ON fin_flock_ar_fx_day_decisions
        FOR EACH STATEMENT EXECUTE FUNCTION protect_flock_ar_fx_range_history();

      CREATE VIEW fin_flock_ar_fx_production_daily_quotes AS
      WITH latest_decision AS (
        SELECT DISTINCT ON (company_code, rate_date)
          company_code, rate_date, version, action, quote_id, approval_event_id
        FROM fin_flock_ar_fx_day_decisions
        ORDER BY company_code, rate_date, version DESC
      ), controlled AS (
        SELECT q.*, d.approval_event_id, d.version AS decision_version
        FROM latest_decision d
        JOIN fin_flock_ar_fx_quotes q ON q.id=d.quote_id AND q.company_code=d.company_code
        WHERE d.action='APPLY'
          AND q.control_purpose='PRODUCTION'
          AND upper(regexp_replace(btrim(q.source_reference), '[[:space:]]+', '', 'g')) <> 'ISSUE-677-SYNTHETIC-2026-12-05'
      ), standalone_latest AS (
        SELECT DISTINCT ON (q.company_code, q.rate_date) q.*
        FROM fin_flock_ar_fx_quotes q
        WHERE q.control_purpose='PRODUCTION'
          AND NOT EXISTS (SELECT 1 FROM latest_decision d WHERE d.company_code=q.company_code AND d.rate_date=q.rate_date)
        ORDER BY q.company_code, q.rate_date, q.revision DESC
      )
      SELECT * FROM controlled
      UNION ALL
      SELECT standalone_latest.*, NULL::bigint AS approval_event_id, NULL::integer AS decision_version
      FROM standalone_latest
      WHERE upper(regexp_replace(btrim(source_reference), '[[:space:]]+', '', 'g')) <> 'ISSUE-677-SYNTHETIC-2026-12-05';
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      LOCK TABLE fin_flock_ar_fx_range_events, fin_flock_ar_fx_day_decisions IN ACCESS EXCLUSIVE MODE;
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM fin_flock_ar_fx_range_events)
          OR EXISTS (SELECT 1 FROM fin_flock_ar_fx_day_decisions) THEN
          RAISE EXCEPTION 'FLOCK_AR_FX_RANGE_DOWN_HOLD: approved quote or accounting history exists';
        END IF;
      END $$;
      DROP VIEW fin_flock_ar_fx_production_daily_quotes;
      DROP TABLE fin_flock_ar_fx_day_decisions;
      DROP TABLE fin_flock_ar_fx_range_events;
      DROP INDEX uq_flock_ar_fx_quotes_company_id;
      DROP FUNCTION protect_flock_ar_fx_range_history();
      DROP FUNCTION validate_flock_ar_fx_day_decision();
      DROP FUNCTION validate_flock_ar_fx_range_event();
    `);
  }
}
