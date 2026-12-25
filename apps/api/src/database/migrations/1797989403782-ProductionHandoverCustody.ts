import { MigrationInterface, QueryRunner } from 'typeorm';

/** @allow-data-dml: DDL only. UPDATE, DELETE and TRUNCATE below are trigger events. */
export class ProductionHandoverCustody1797989403782 implements MigrationInterface {
  async up(q: QueryRunner) {
    await q.query(`
      CREATE TABLE production_handover_custody_events (
        id uuid PRIMARY KEY,
        handover_id uuid NOT NULL REFERENCES production_physical_handovers(id),
        stage text NOT NULL CHECK (stage IN ('STARTED','ACCEPTED','RETURNED','CLOSED')),
        actor text NOT NULL CHECK (btrim(actor) <> ''),
        quantity integer NOT NULL CHECK (quantity > 0),
        location_code text NOT NULL CHECK (btrim(location_code) <> ''),
        source_hash text NOT NULL CHECK (source_hash ~ '^[a-f0-9]{64}$'),
        detail jsonb NOT NULL,
        occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        UNIQUE(handover_id,stage)
      );
      CREATE FUNCTION guard_custody_history() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'CUSTODY_HISTORY_IMMUTABLE' USING ERRCODE='23514';
      END $$;
      CREATE TRIGGER custody_history BEFORE UPDATE OR DELETE OR TRUNCATE
        ON production_handover_custody_events FOR EACH STATEMENT EXECUTE FUNCTION guard_custody_history();

      CREATE FUNCTION guard_custody_stage() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        h production_physical_handovers%ROWTYPE;
        stages text[] := ARRAY['STARTED','ACCEPTED','RETURNED','CLOSED'];
        next_stage text;
      BEGIN
        SELECT * INTO STRICT h FROM production_physical_handovers WHERE id=NEW.handover_id FOR UPDATE;
        SELECT stages[count(*)::int+1] INTO next_stage FROM production_handover_custody_events WHERE handover_id=h.id;
        IF NEW.stage IS DISTINCT FROM next_stage OR h.state<>'CONFIRMED' OR h.confirmed_by IS NULL
          OR h.created_by=h.confirmed_by OR h.content_hash<>NEW.source_hash
          OR jsonb_array_length(h.payload->'sources') IS DISTINCT FROM 1
          OR NEW.quantity IS DISTINCT FROM (h.payload->'sources'->0->>'quantity')::integer
          OR (NEW.stage IN ('STARTED','RETURNED') AND NEW.actor<>h.confirmed_by)
          OR (NEW.stage='ACCEPTED' AND NEW.actor<>h.created_by)
          OR (NEW.stage='CLOSED' AND NEW.actor IN (h.created_by,h.confirmed_by))
          OR (NEW.stage='RETURNED' AND (coalesce(btrim(NEW.detail->>'reason'),'')=''
            OR coalesce(NEW.detail->'evidence'->>'evidenceChecksum','') !~ '^[a-f0-9]{64}$'))
          OR EXISTS (SELECT 1 FROM production_handover_custody_events
            WHERE handover_id=h.id AND location_code<>NEW.location_code)
          OR EXISTS (SELECT 1 FROM production_inbound_documents WHERE company_code=h.company_code
            AND handover_ref=h.handover_ref AND kind='INBOUND' AND state<>'CANCELLED')
        THEN RAISE EXCEPTION 'CUSTODY_STAGE_CONFLICT' USING ERRCODE='23514'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER custody_stage BEFORE INSERT ON production_handover_custody_events
        FOR EACH ROW EXECUTE FUNCTION guard_custody_stage();

      CREATE FUNCTION guard_custody_reference() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_TABLE_NAME='production_physical_handovers' THEN
          IF NEW.state='CANCELLED' AND EXISTS (
            SELECT 1 FROM production_handover_custody_events WHERE handover_id=OLD.id AND stage='STARTED'
          ) AND NOT EXISTS (
            SELECT 1 FROM production_handover_custody_events WHERE handover_id=OLD.id AND stage='CLOSED'
          ) THEN RAISE EXCEPTION 'CUSTODY_REVIEW_REQUIRED' USING ERRCODE='23514'; END IF;
        ELSIF NEW.kind='INBOUND' AND NEW.handover_ref IS NOT NULL AND NEW.state<>'CANCELLED' THEN
          -- Serialize direct writers with the service and the event insert trigger before checking history.
          PERFORM id FROM production_physical_handovers WHERE company_code=NEW.company_code
            AND handover_ref=NEW.handover_ref AND state='CONFIRMED' FOR UPDATE;
          IF EXISTS (
            SELECT 1 FROM production_physical_handovers h JOIN production_handover_custody_events e
              ON e.handover_id=h.id AND e.stage='STARTED'
            WHERE h.company_code=NEW.company_code AND h.handover_ref=NEW.handover_ref AND h.state='CONFIRMED'
          ) THEN RAISE EXCEPTION 'CUSTODY_BLOCKS_INBOUND' USING ERRCODE='23514'; END IF;
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER custody_cancel BEFORE UPDATE OF state ON production_physical_handovers
        FOR EACH ROW EXECUTE FUNCTION guard_custody_reference();
      CREATE TRIGGER custody_inbound BEFORE INSERT OR UPDATE OF state,company_code,handover_ref,kind
        ON production_inbound_documents FOR EACH ROW EXECUTE FUNCTION guard_custody_reference();
    `);
  }

  async down(q: QueryRunner) {
    const own = !q.isTransactionActive;
    if (own) await q.startTransaction();
    try {
      await q.query('LOCK TABLE production_physical_handovers, production_inbound_documents, production_handover_custody_events IN ACCESS EXCLUSIVE MODE');
      if ((await q.query('SELECT 1 FROM production_handover_custody_events LIMIT 1')).length) {
        throw new Error('CUSTODY_DOWN_HOLD: custody evidence exists');
      }
      await q.query(`
        DROP TRIGGER custody_inbound ON production_inbound_documents;
        DROP TRIGGER custody_cancel ON production_physical_handovers;
        DROP TABLE production_handover_custody_events;
        DROP FUNCTION guard_custody_reference();
        DROP FUNCTION guard_custody_history();
        DROP FUNCTION guard_custody_stage();
      `);
      if (own) await q.commitTransaction();
    } catch (error) {
      if (own) await q.rollbackTransaction();
      throw error;
    }
  }
}
