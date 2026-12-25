import { MigrationInterface, QueryRunner } from 'typeorm';

/** The previous function remains intact for an exact, evidence-safe rollback. */
export class ProductionCustodySplit1797991676658 implements MigrationInterface {
  async up(q: QueryRunner) {
    await q.query(`
      DROP TRIGGER custody_stage ON production_handover_custody_events;
      ALTER FUNCTION guard_custody_stage() RENAME TO guard_custody_stage_v1;
      CREATE FUNCTION guard_custody_stage() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        h production_physical_handovers%ROWTYPE;
        stages text[] := ARRAY['STARTED','ACCEPTED','RETURNED','CLOSED'];
        next_stage text;
        parts jsonb := NEW.detail->'parts';
      BEGIN
        SELECT * INTO STRICT h FROM production_physical_handovers WHERE id=NEW.handover_id FOR UPDATE;
        SELECT stages[count(*)::int+1] INTO next_stage FROM production_handover_custody_events WHERE handover_id=h.id;
        IF NEW.stage IS DISTINCT FROM next_stage OR h.state<>'CONFIRMED' OR h.confirmed_by IS NULL
          OR h.created_by=h.confirmed_by OR h.content_hash<>NEW.source_hash
          OR h.payload ? 'rawCollection'
          OR (parts IS NULL AND (jsonb_array_length(h.payload->'sources') IS DISTINCT FROM 1
            OR NEW.quantity IS DISTINCT FROM (h.payload->'sources'->0->>'quantity')::integer))
          OR EXISTS (SELECT 1 FROM production_handover_custody_events WHERE handover_id=h.id
            AND (detail->'parts' IS DISTINCT FROM parts OR quantity<>NEW.quantity))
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
        IF parts IS NOT NULL AND (
          jsonb_array_length(parts) IS DISTINCT FROM jsonb_array_length(h.payload->'sources')
          OR NEW.quantity IS DISTINCT FROM (SELECT sum((p->>'returnQty')::integer) FROM jsonb_array_elements(parts) p)
          OR EXISTS (
            SELECT 1 FROM jsonb_array_elements(parts) WITH ORDINALITY AS part(p,n)
            CROSS JOIN LATERAL (SELECT h.payload->'sources'->(n::integer-1) AS src) s
            WHERE p->'dailyLogId' IS DISTINCT FROM src->'dailyLogId' OR p->'gradeCode' IS DISTINCT FROM src->'gradeCode'
              OR (p->>'returnQty')::integer < 0 OR (p->>'retainedQty')::integer < 0
              OR (p->>'returnQty')::integer + (p->>'retainedQty')::integer IS DISTINCT FROM (src->>'quantity')::integer
          )
        ) THEN RAISE EXCEPTION 'CUSTODY_SPLIT_CONFLICT' USING ERRCODE='23514'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER custody_stage BEFORE INSERT ON production_handover_custody_events
        FOR EACH ROW EXECUTE FUNCTION guard_custody_stage();

    `);
  }

  async down(q: QueryRunner) {
    await q.query(`
      LOCK TABLE production_handover_custody_events IN ACCESS EXCLUSIVE MODE;
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM production_handover_custody_events WHERE detail ? 'parts') THEN
          RAISE EXCEPTION 'CUSTODY_SPLIT_DOWN_HOLD' USING ERRCODE='23514';
        END IF;
      END $$;
      DROP TRIGGER custody_stage ON production_handover_custody_events;
      DROP FUNCTION guard_custody_stage();
      ALTER FUNCTION guard_custody_stage_v1() RENAME TO guard_custody_stage;
      CREATE TRIGGER custody_stage BEFORE INSERT ON production_handover_custody_events
        FOR EACH ROW EXECUTE FUNCTION guard_custody_stage();
    `);
  }
}
