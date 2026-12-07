import type { MigrationInterface, QueryRunner } from 'typeorm';

const ordinaryGuard = `NEW.qty<OLD.qty OR (NEW.qty_available IS DISTINCT FROM OLD.qty_available AND NEW.status IN ('AVAILABLE','RESERVED'))
  OR NEW.status IS DISTINCT FROM OLD.status AND NEW.status IN ('RESERVED','AVAILABLE')`;
const availabilityCredit = `OLD.status='AVAILABLE' AND NEW.status='AVAILABLE' AND NEW.qty=OLD.qty AND NEW.qty_available>OLD.qty_available`;

/** @allow-data-dml: installs narrowly scoped trigger guards only. */
export class DongpengTestBaselineInventory1796644800000 implements MigrationInterface {
  name = 'DongpengTestBaselineInventory1796644800000';

  async up(q: QueryRunner): Promise<void> {
    if ((await q.query('SHOW transaction_isolation'))[0]?.transaction_isolation !== 'read committed') {
      throw new Error('DONGPENG_TEST_BASELINE_MIGRATION_ISOLATION_HOLD');
    }
    for (const table of ['inv_batches', 'inv_ledger', 'md_egg_source_cutover_records']) {
      if (!(await q.hasTable(table))) throw new Error('DONGPENG_TEST_BASELINE_CORE_SCHEMA_HOLD: ' + table);
    }

    await q.query(`
      CREATE TABLE wms_dongpeng_test_baseline_debits (
        batch_no text PRIMARY KEY,
        cutover_request_id uuid NOT NULL REFERENCES md_egg_source_cutover_records(request_id),
        original_ledger_id bigint NOT NULL REFERENCES inv_ledger(id),
        prior_qty numeric NOT NULL CHECK (prior_qty > 0),
        prior_available numeric,
        prior_unit text,
        actor_username text NOT NULL,
        action_ref text NOT NULL CHECK (action_ref ~ '^https://github[.]com/ivanzhao299/phoenix-erp-v3/actions/runs/[0-9]+$'),
        recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CHECK (batch_no IN (
          'EGG-20261116-00009','EGG-20261116-00010','EGG-20261116-00011','EGG-20261116-00012',
          'EGG-20261116-00013','EGG-20261116-00014','EGG-20261116-00015','EGG-20261116-00016',
          'EGG-20261116-00017','EGG-20261116-00018','EGG-20261116-00019','EGG-20261116-00020',
          'EGG-20261116-00021','EGG-20261116-00022','EGG-20261116-00023','EGG-20261116-00024'
        ))
      );

      CREATE FUNCTION wms_dongpeng_test_baseline_receipt_matches(
        target_batch text, target_ledger_id bigint, target_qty numeric, target_available numeric,
        target_actor text, target_action_ref text, target_request_id uuid
      ) RETURNS boolean LANGUAGE sql VOLATILE AS $body$
        SELECT EXISTS (
          SELECT 1 FROM md_egg_source_cutover_records r
          WHERE r.request_id=target_request_id
            AND r.request_id='288da453-35a0-42d8-8a0f-202612070001'::uuid
            AND r.kind='ARCHIVE' AND r.actor_id=target_actor
            AND r.receipt->>'snapshotSha256' ~ '^[0-9a-f]{64}$'
            AND r.receipt->>'backupSha256' ~ '^[0-9a-f]{64}$'
            AND r.receipt->>'caseReference'='DONGPENG-TEST-BASELINE-20261207'
            AND r.receipt->>'actionRef'=target_action_ref
            AND r.receipt->>'actorUsername'=target_actor
            AND r.receipt->'inventory' @> jsonb_build_array(jsonb_build_object(
              'batchNo',target_batch,'originalLedgerId',target_ledger_id::text,
              'qty',target_qty::text,'available',target_available::text))
        )
      $body$;

      CREATE FUNCTION wms_dongpeng_test_baseline_ledger_matches(
        target_batch text, target_ledger_id bigint, target_qty numeric, target_available numeric,
        target_unit text, target_actor text, target_action_ref text, target_request_id uuid
      ) RETURNS boolean LANGUAGE sql VOLATILE AS $body$
        SELECT EXISTS (
          SELECT 1 FROM wms_dongpeng_test_baseline_debits d
          JOIN inv_batches b ON b.batch_no=d.batch_no
          JOIN inv_ledger original ON original.id=d.original_ledger_id
          JOIN inv_ledger correction ON correction.batch_no=d.batch_no
          WHERE d.batch_no=target_batch AND d.original_ledger_id=target_ledger_id
            AND d.prior_qty=target_qty AND d.prior_available IS NOT DISTINCT FROM target_available
            AND d.prior_unit IS NOT DISTINCT FROM target_unit
            AND d.actor_username=target_actor AND d.action_ref=target_action_ref
            AND d.cutover_request_id=target_request_id
            AND original.batch_no=d.batch_no AND original.company_code='COMP-LAO-XINGCHI'
            AND original.warehouse_code='LPH_DP_EGG_FARM' AND original.qty_change=d.prior_qty
            AND original.change_type='TEMP_PRODUCTION_INBOUND'
            AND original.ref_no=b.source_no AND original.unit IS NULL AND original.cost_change IS NULL
            AND correction.change_type='TEST_INVENTORY_CORRECTION'
            AND correction.business_type='TEST_INVENTORY_CORRECTION'
            AND correction.ref_no='DONGPENG-TEST-BASELINE-20261207'
            AND correction.note=d.action_ref AND correction.qty_change=-d.prior_qty
            AND correction.operator=d.actor_username AND correction.company_code='COMP-LAO-XINGCHI'
            AND correction.warehouse_code='LPH_DP_EGG_FARM'
            AND correction.unit IS NOT DISTINCT FROM d.prior_unit AND correction.cost_change IS NULL
            AND vet_egg_own_write(correction.xmin)
            AND wms_dongpeng_test_baseline_receipt_matches(
              d.batch_no,d.original_ledger_id,d.prior_qty,d.prior_available,d.actor_username,d.action_ref,d.cutover_request_id)
        )
      $body$;

      CREATE FUNCTION wms_dongpeng_test_baseline_stock_matches(prior inv_batches, candidate inv_batches)
      RETURNS boolean LANGUAGE sql VOLATILE AS $body$
        SELECT EXISTS (
          SELECT 1 FROM wms_dongpeng_test_baseline_debits d
          JOIN inv_ledger original ON original.id=d.original_ledger_id
          WHERE d.batch_no=prior.batch_no AND d.cutover_request_id='288da453-35a0-42d8-8a0f-202612070001'::uuid
            AND prior.company_code='COMP-LAO-XINGCHI' AND prior.warehouse_code='LPH_DP_EGG_FARM'
            AND prior.source_type='TEMP_PRODUCTION' AND prior.material_code IS NULL
            AND prior.egg_date=DATE '2026-11-16'
            AND prior.qty=d.prior_qty AND prior.qty_available IS NOT DISTINCT FROM d.prior_available
            AND prior.unit IS NOT DISTINCT FROM d.prior_unit
            AND prior.source_no=CASE WHEN right(d.batch_no,5)::integer<=16
              THEN 'DAILY-2026-11-16-HOUSE_DP_01-79bda0f5'
              ELSE 'DAILY-2026-11-16-HOUSE_DP_02-76bd9c3c' END
            AND d.original_ledger_id=CASE WHEN right(d.batch_no,5)::integer<=16
              THEN 603+right(d.batch_no,5)::integer ELSE 606+right(d.batch_no,5)::integer END
            AND d.prior_qty=CASE WHEN right(d.batch_no,5)::integer BETWEEN 9 AND 10 THEN 10
              WHEN right(d.batch_no,5)::integer=11 THEN 20 WHEN right(d.batch_no,5)::integer=12 THEN 30
              WHEN right(d.batch_no,5)::integer=13 THEN 40 WHEN right(d.batch_no,5)::integer=14 THEN 50
              WHEN right(d.batch_no,5)::integer BETWEEN 15 AND 16 THEN 10 ELSE 30 END
            AND d.prior_available=CASE WHEN right(d.batch_no,5)::integer<=14 OR right(d.batch_no,5)::integer BETWEEN 17 AND 22
              THEN d.prior_qty ELSE 0 END
            AND prior.status=CASE WHEN right(d.batch_no,5)::integer<=14 OR right(d.batch_no,5)::integer BETWEEN 17 AND 22
              THEN 'AVAILABLE' WHEN right(d.batch_no,5)::integer IN (15,23) THEN 'QUARANTINE' ELSE 'DAMAGED' END
            AND candidate.qty=0 AND candidate.qty_available=0
            AND (to_jsonb(prior)-ARRAY['qty','qty_available','updated_at'])
              = (to_jsonb(candidate)-ARRAY['qty','qty_available','updated_at'])
            AND original.id=d.original_ledger_id AND original.batch_no=d.batch_no
            AND original.company_code='COMP-LAO-XINGCHI' AND original.warehouse_code='LPH_DP_EGG_FARM'
            AND original.qty_change=d.prior_qty
            AND NOT EXISTS (
              SELECT 1 FROM vet_egg_batch_sources(d.batch_no) s
              WHERE s.flock_no IS NOT NULL AND (
                s.flock_no=CASE WHEN right(d.batch_no,5)::integer<=16 THEN 'HOUSE_DP_01' ELSE 'HOUSE_DP_02' END
                AND s.production_date=DATE '2026-11-16'
                AND NOT EXISTS (SELECT 1 FROM brd_flocks f WHERE f.flock_no=s.flock_no)
                AND NOT EXISTS (SELECT 1 FROM brd_flock_occupancies o WHERE o.house_code=s.flock_no
                  AND o.began_on<=s.production_date AND (o.ended_on IS NULL OR o.ended_on>s.production_date))
              ) IS NOT TRUE
            )
            AND wms_dongpeng_test_baseline_receipt_matches(
              d.batch_no,d.original_ledger_id,d.prior_qty,d.prior_available,d.actor_username,d.action_ref,d.cutover_request_id)
            AND wms_dongpeng_test_baseline_ledger_matches(
              d.batch_no,d.original_ledger_id,d.prior_qty,d.prior_available,d.prior_unit,
              d.actor_username,d.action_ref,d.cutover_request_id)
        )
      $body$;

      CREATE FUNCTION wms_dongpeng_test_baseline_reject_unbound_ledger() RETURNS trigger LANGUAGE plpgsql AS $body$
      BEGIN
        IF NEW.change_type IS DISTINCT FROM 'TEST_INVENTORY_CORRECTION'
          OR NEW.ref_no IS DISTINCT FROM 'DONGPENG-TEST-BASELINE-20261207' THEN RETURN NEW; END IF;
        IF NOT EXISTS (
          SELECT 1 FROM wms_dongpeng_test_baseline_debits d
          JOIN inv_batches b ON b.batch_no=d.batch_no
          JOIN inv_ledger original ON original.id=d.original_ledger_id
          WHERE d.batch_no=NEW.batch_no AND d.cutover_request_id='288da453-35a0-42d8-8a0f-202612070001'::uuid
            AND b.company_code='COMP-LAO-XINGCHI' AND b.warehouse_code='LPH_DP_EGG_FARM'
            AND b.source_type='TEMP_PRODUCTION' AND b.material_code IS NULL AND b.egg_date=DATE '2026-11-16'
            AND b.qty=d.prior_qty AND b.qty_available IS NOT DISTINCT FROM d.prior_available
            AND b.unit IS NOT DISTINCT FROM d.prior_unit
            AND b.source_no=CASE WHEN right(d.batch_no,5)::integer<=16
              THEN 'DAILY-2026-11-16-HOUSE_DP_01-79bda0f5'
              ELSE 'DAILY-2026-11-16-HOUSE_DP_02-76bd9c3c' END
            AND d.original_ledger_id=CASE WHEN right(d.batch_no,5)::integer<=16
              THEN 603+right(d.batch_no,5)::integer ELSE 606+right(d.batch_no,5)::integer END
            AND d.prior_qty=CASE WHEN right(d.batch_no,5)::integer BETWEEN 9 AND 10 THEN 10
              WHEN right(d.batch_no,5)::integer=11 THEN 20 WHEN right(d.batch_no,5)::integer=12 THEN 30
              WHEN right(d.batch_no,5)::integer=13 THEN 40 WHEN right(d.batch_no,5)::integer=14 THEN 50
              WHEN right(d.batch_no,5)::integer BETWEEN 15 AND 16 THEN 10 ELSE 30 END
            AND d.prior_available=CASE WHEN right(d.batch_no,5)::integer<=14 OR right(d.batch_no,5)::integer BETWEEN 17 AND 22
              THEN d.prior_qty ELSE 0 END
            AND NEW.business_type='TEST_INVENTORY_CORRECTION' AND NEW.qty_change=-d.prior_qty
            AND NEW.operator=d.actor_username AND NEW.company_code='COMP-LAO-XINGCHI'
            AND NEW.warehouse_code='LPH_DP_EGG_FARM' AND NEW.unit IS NOT DISTINCT FROM d.prior_unit
            AND NEW.note=d.action_ref AND NEW.cost_change IS NULL
            AND original.id=d.original_ledger_id AND original.batch_no=d.batch_no
            AND original.qty_change=d.prior_qty AND original.change_type='TEMP_PRODUCTION_INBOUND'
            AND original.ref_no=b.source_no AND original.unit IS NULL AND original.cost_change IS NULL
            AND wms_dongpeng_test_baseline_receipt_matches(
              d.batch_no,d.original_ledger_id,d.prior_qty,d.prior_available,d.actor_username,d.action_ref,d.cutover_request_id)
        ) THEN
          RAISE EXCEPTION 'DONGPENG_TEST_BASELINE_LEDGER_NOT_AUTHORIZED: %',NEW.batch_no USING ERRCODE='23514';
        END IF;
        RETURN NEW;
      END
      $body$;
      CREATE TRIGGER aa_wms_dongpeng_test_baseline_reject_unbound_ledger BEFORE INSERT ON inv_ledger
        FOR EACH ROW EXECUTE FUNCTION wms_dongpeng_test_baseline_reject_unbound_ledger();

      CREATE FUNCTION wms_dongpeng_test_baseline_verify_debit() RETURNS trigger LANGUAGE plpgsql AS $body$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM wms_dongpeng_test_baseline_debits d JOIN inv_batches b USING (batch_no)
          WHERE d.batch_no=NEW.batch_no AND vet_egg_own_write(d.xmin) AND vet_egg_own_write(b.xmin)
            AND b.qty=0 AND b.qty_available=0
            AND wms_dongpeng_test_baseline_ledger_matches(
              d.batch_no,d.original_ledger_id,d.prior_qty,d.prior_available,d.prior_unit,
              d.actor_username,d.action_ref,d.cutover_request_id)
        ) THEN RAISE EXCEPTION 'DONGPENG_TEST_BASELINE_INCOMPLETE_DEBIT: %',NEW.batch_no USING ERRCODE='23514'; END IF;
        RETURN NULL;
      END
      $body$;
      CREATE CONSTRAINT TRIGGER wms_dongpeng_test_baseline_verify_debit
        AFTER INSERT ON wms_dongpeng_test_baseline_debits DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION wms_dongpeng_test_baseline_verify_debit();

      CREATE FUNCTION wms_dongpeng_test_baseline_immutable() RETURNS trigger LANGUAGE plpgsql AS $body$
      BEGIN RAISE EXCEPTION 'DONGPENG_TEST_BASELINE_EVIDENCE_IMMUTABLE' USING ERRCODE='23514'; END
      $body$;
      CREATE TRIGGER wms_dongpeng_test_baseline_debits_immutable BEFORE UPDATE OR DELETE ON wms_dongpeng_test_baseline_debits
        FOR EACH ROW EXECUTE FUNCTION wms_dongpeng_test_baseline_immutable();
      CREATE TRIGGER wms_dongpeng_test_baseline_ledger_immutable BEFORE UPDATE OR DELETE ON inv_ledger
        FOR EACH ROW WHEN (OLD.change_type='TEST_INVENTORY_CORRECTION' AND OLD.ref_no='DONGPENG-TEST-BASELINE-20261207')
        EXECUTE FUNCTION wms_dongpeng_test_baseline_immutable();
      CREATE UNIQUE INDEX wms_dongpeng_test_baseline_ledger_batch_unique ON inv_ledger(batch_no)
        WHERE change_type='TEST_INVENTORY_CORRECTION' AND ref_no='DONGPENG-TEST-BASELINE-20261207';

      -- The existing 1203 correction guard remains in place for every old case.
      -- Skip only this exact reference because the Dongpeng guard above checks it.
      DROP TRIGGER aa_wms_egg_test_case_reject_unbound_ledger ON inv_ledger;
      CREATE TRIGGER aa_wms_egg_test_case_reject_unbound_ledger BEFORE INSERT ON inv_ledger
        FOR EACH ROW WHEN (NEW.change_type='TEST_INVENTORY_CORRECTION'
          AND NEW.ref_no IS DISTINCT FROM 'DONGPENG-TEST-BASELINE-20261207')
        EXECUTE FUNCTION wms_egg_test_case_reject_unbound_ledger();

      DROP TRIGGER vet_check_stock ON inv_batches;
      CREATE TRIGGER vet_check_stock BEFORE UPDATE ON inv_batches
        FOR EACH ROW WHEN ((${ordinaryGuard}) AND (${availabilityCredit}) IS NOT TRUE
          AND NOT wms_egg_test_case_stock_matches(OLD,NEW)
          AND NOT wms_dongpeng_test_baseline_stock_matches(OLD,NEW))
        EXECUTE FUNCTION vet_egg_check_stock();
      DROP TRIGGER vet_verify_disposition ON inv_batches;
      CREATE CONSTRAINT TRIGGER vet_verify_disposition AFTER UPDATE ON inv_batches DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW WHEN (NEW.qty<OLD.qty AND NOT wms_egg_test_case_stock_matches(OLD,NEW)
          AND NOT wms_dongpeng_test_baseline_stock_matches(OLD,NEW))
        EXECUTE FUNCTION vet_egg_verify_disposition();
    `);
  }

  async down(q: QueryRunner): Promise<void> {
    if (await q.hasTable('wms_dongpeng_test_baseline_debits')) {
      const executed = (await q.query('SELECT EXISTS(SELECT 1 FROM wms_dongpeng_test_baseline_debits) AS executed'))[0]?.executed;
      if (executed === true || executed === 't') throw new Error('DONGPENG_TEST_BASELINE_ROLLBACK_HOLD: immutable evidence exists');
    }
    await q.query(`
      DROP TRIGGER IF EXISTS vet_check_stock ON inv_batches;
      CREATE TRIGGER vet_check_stock BEFORE UPDATE ON inv_batches
        FOR EACH ROW WHEN ((${ordinaryGuard}) AND (${availabilityCredit}) IS NOT TRUE
          AND NOT wms_egg_test_case_stock_matches(OLD,NEW)) EXECUTE FUNCTION vet_egg_check_stock();
      DROP TRIGGER IF EXISTS vet_verify_disposition ON inv_batches;
      CREATE CONSTRAINT TRIGGER vet_verify_disposition AFTER UPDATE ON inv_batches DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW WHEN (NEW.qty<OLD.qty AND NOT wms_egg_test_case_stock_matches(OLD,NEW))
        EXECUTE FUNCTION vet_egg_verify_disposition();
      DROP TRIGGER IF EXISTS aa_wms_egg_test_case_reject_unbound_ledger ON inv_ledger;
      CREATE TRIGGER aa_wms_egg_test_case_reject_unbound_ledger BEFORE INSERT ON inv_ledger
        FOR EACH ROW EXECUTE FUNCTION wms_egg_test_case_reject_unbound_ledger();
      DROP INDEX IF EXISTS wms_dongpeng_test_baseline_ledger_batch_unique;
      DROP TRIGGER IF EXISTS wms_dongpeng_test_baseline_ledger_immutable ON inv_ledger;
      DROP TRIGGER IF EXISTS wms_dongpeng_test_baseline_debits_immutable ON wms_dongpeng_test_baseline_debits;
      DROP TRIGGER IF EXISTS wms_dongpeng_test_baseline_verify_debit ON wms_dongpeng_test_baseline_debits;
      DROP TRIGGER IF EXISTS aa_wms_dongpeng_test_baseline_reject_unbound_ledger ON inv_ledger;
      DROP FUNCTION IF EXISTS wms_dongpeng_test_baseline_immutable();
      DROP FUNCTION IF EXISTS wms_dongpeng_test_baseline_verify_debit();
      DROP FUNCTION IF EXISTS wms_dongpeng_test_baseline_reject_unbound_ledger();
      DROP FUNCTION IF EXISTS wms_dongpeng_test_baseline_stock_matches(inv_batches,inv_batches);
      DROP FUNCTION IF EXISTS wms_dongpeng_test_baseline_ledger_matches(text,bigint,numeric,numeric,text,text,text,uuid);
      DROP FUNCTION IF EXISTS wms_dongpeng_test_baseline_receipt_matches(text,bigint,numeric,numeric,text,text,uuid);
      DROP TABLE IF EXISTS wms_dongpeng_test_baseline_debits;
    `);
  }
}
