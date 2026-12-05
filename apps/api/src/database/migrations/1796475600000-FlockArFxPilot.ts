import type { MigrationInterface, QueryRunner } from 'typeorm';

/** @allow-data-dml: UPDATE and DELETE only declare immutable trigger events. This migration creates empty schema structures. */
export class FlockArFxPilot1796475600000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE fin_flock_ar_fx_quotes (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        company_code text NOT NULL,
        rate_date date NOT NULL,
        rate numeric(18,8) NOT NULL CHECK (rate > 0),
        revision integer NOT NULL CHECK (revision > 0),
        source_reference text NOT NULL CHECK (btrim(source_reference) <> ''),
        approved_by text NOT NULL,
        approved_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (company_code, rate_date, revision)
      );
      COMMENT ON TABLE fin_flock_ar_fx_quotes IS 'Approved daily direct quotations in CNY per LAK for the flock receivables pilot';
      CREATE TABLE fin_flock_ar_fx_periods (
        company_code text NOT NULL,
        period_month date NOT NULL CHECK (extract(day from period_month) = 1),
        state text NOT NULL CHECK (state IN ('OPEN','CLOSED')),
        version integer NOT NULL CHECK (version > 0),
        source_reference text NOT NULL CHECK (btrim(source_reference) <> ''),
        approved_by text NOT NULL,
        approved_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (company_code, period_month, version)
      );
      ALTER TABLE fin_ar_invoices ADD COLUMN flock_fx_quote_id bigint REFERENCES fin_flock_ar_fx_quotes(id);
      ALTER TABLE fin_ar_receipts ADD COLUMN flock_fx_quote_id bigint REFERENCES fin_flock_ar_fx_quotes(id);
      CREATE TABLE fin_flock_ar_fx_events (
        receipt_id bigint NOT NULL REFERENCES fin_ar_receipts(id),
        direction text NOT NULL CHECK (direction IN ('IN','OUT')),
        invoice_id bigint NOT NULL REFERENCES fin_ar_invoices(id),
        allocation_id bigint NOT NULL REFERENCES fin_ar_receipt_allocations(id),
        cash_transaction_id bigint NOT NULL UNIQUE REFERENCES fin_cash_transactions(id),
        receipt_quote_id bigint NOT NULL REFERENCES fin_flock_ar_fx_quotes(id),
        payment_reference text NOT NULL CHECK (btrim(payment_reference) <> ''),
        account_id bigint NOT NULL REFERENCES fin_cash_accounts(id),
        posting_date date NOT NULL,
        period_version integer NOT NULL CHECK (period_version > 0),
        cash_base numeric(18,2) NOT NULL,
        ar_release_base numeric(18,2) NOT NULL,
        fx_difference numeric(18,2) NOT NULL,
        refund_quote_id bigint REFERENCES fin_flock_ar_fx_quotes(id),
        refund_cash_base numeric(18,2),
        refund_cash_delta numeric(18,2),
        actor text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (receipt_id, direction),
        UNIQUE (account_id, direction, payment_reference),
        CHECK (fx_difference = cash_base - ar_release_base),
        CHECK ((direction = 'IN' AND cash_base > 0 AND ar_release_base >= 0
                AND refund_quote_id IS NULL AND refund_cash_base IS NULL AND refund_cash_delta IS NULL)
            OR (direction = 'OUT' AND cash_base < 0 AND ar_release_base <= 0 AND refund_quote_id IS NOT NULL
                AND refund_cash_base IS NOT NULL AND refund_cash_base < 0 AND refund_cash_delta IS NOT NULL
                AND refund_cash_delta = refund_cash_base - cash_base))
      );
      CREATE INDEX fin_flock_ar_fx_events_invoice_date_idx ON fin_flock_ar_fx_events(invoice_id, posting_date);
      CREATE FUNCTION protect_flock_ar_fx_fact() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'FLOCK_AR_FX_IMMUTABLE' USING ERRCODE='23514';
      END $$;
      CREATE TRIGGER protect_flock_ar_fx_quotes BEFORE UPDATE OR DELETE ON fin_flock_ar_fx_quotes
        FOR EACH ROW EXECUTE FUNCTION protect_flock_ar_fx_fact();
      CREATE TRIGGER protect_flock_ar_fx_periods BEFORE UPDATE OR DELETE ON fin_flock_ar_fx_periods
        FOR EACH ROW EXECUTE FUNCTION protect_flock_ar_fx_fact();
      CREATE TRIGGER protect_flock_ar_fx_events BEFORE UPDATE OR DELETE ON fin_flock_ar_fx_events
        FOR EACH ROW EXECUTE FUNCTION protect_flock_ar_fx_fact();
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      LOCK TABLE fin_flock_ar_fx_quotes, fin_flock_ar_fx_periods, fin_flock_ar_fx_events IN ACCESS EXCLUSIVE MODE;
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM fin_flock_ar_fx_quotes) OR EXISTS (SELECT 1 FROM fin_flock_ar_fx_periods)
           OR EXISTS (SELECT 1 FROM fin_flock_ar_fx_events) THEN
          RAISE EXCEPTION 'FLOCK_AR_FX_DOWN_HOLD: approved quotes or accounting events exist';
        END IF;
      END $$;
      DROP TABLE fin_flock_ar_fx_events;
      ALTER TABLE fin_ar_receipts DROP COLUMN flock_fx_quote_id;
      ALTER TABLE fin_ar_invoices DROP COLUMN flock_fx_quote_id;
      DROP TABLE fin_flock_ar_fx_quotes;
      DROP TABLE fin_flock_ar_fx_periods;
      DROP FUNCTION protect_flock_ar_fx_fact();
    `);
  }
}
