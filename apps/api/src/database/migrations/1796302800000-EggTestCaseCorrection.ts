import { MigrationInterface, QueryRunner } from 'typeorm';

const ordinaryGuard = `NEW.qty<OLD.qty OR (NEW.qty_available IS DISTINCT FROM OLD.qty_available AND NEW.status IN ('AVAILABLE','RESERVED'))
  OR NEW.status IS DISTINCT FROM OLD.status AND NEW.status IN ('RESERVED','AVAILABLE')`;
const availabilityCredit = `OLD.status='AVAILABLE' AND NEW.status='AVAILABLE' AND NEW.qty=OLD.qty AND NEW.qty_available>OLD.qty_available`;

/** @allow-data-dml: DDL trigger event declarations and a sys_dict value only; up never changes business rows. */
export class EggTestCaseCorrection1796302800000 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    if ((await q.query("SHOW transaction_isolation"))[0].transaction_isolation !== 'read committed') {
      throw new Error('EGG_TEST_CASE_MIGRATION_ISOLATION_HOLD');
    }
    for (const table of ['inv_batches','inv_ledger','wms_outbound','wms_outbound_items','sys_audit_log','brd_egg_disposition_receipts']) {
      if (!(await q.hasTable(table))) throw new Error('EGG_TEST_CASE_CORE_SCHEMA_HOLD: ' + table);
    }
    await q.query(`
      CREATE TABLE wms_egg_test_case_debits (
        batch_no text PRIMARY KEY,
        company_code text NOT NULL,
        warehouse_code text NOT NULL,
        outbound_no text NOT NULL CHECK (outbound_no='WO-86968808'),
        action_ref text NOT NULL CHECK (
          action_ref ~ '^https://github[.]com/ivanzhao299/phoenix-erp-v3/actions/runs/[0-9]+$'
        ),
        prior_qty numeric NOT NULL CHECK (prior_qty>0),
        prior_available numeric,
        actor_username text NOT NULL CHECK (actor_username ~ '^github:[A-Za-z0-9-]{1,39}$'),
        recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CHECK (
          (batch_no IN (
            'EGG-20261008-00001','EGG-20261008-00002','EGG-20261008-00003','EGG-20261008-00004',
            'EGG-20261008-00005','EGG-20261008-00006','EGG-20261008-00007','EGG-20261008-00008',
            'EGG-20261008-00009','EGG-20261009-00001','EGG-20261026-00001','EGG-20261029-00001',
            'EGG-20261029-00002','EGG-20261105-00001','EGG-20261105-00002','EGG-20261107-00001',
            'EGG-20261107-00002','EGG-20261110-00001','EGG-20261110-00002','EGG-20261110-00003',
            'EGG-20261110-00004','EGG-20261110-00005','EGG-20261110-00006'
          ) AND company_code='COMP-LAO-AGRI' AND warehouse_code='LPH_MS_EGG_FARM')
          OR (batch_no IN ('EGG-20261104-00001','EGG-20261104-00002')
            AND company_code='COMP-LAO-XINGCHI' AND warehouse_code='LPH_DP_EGG_FARM')
        )
      );
      CREATE FUNCTION wms_egg_test_case_outbound_cancelled(
        expected_username text, expected_action_ref text
      ) RETURNS boolean LANGUAGE sql VOLATILE AS $body$
        SELECT EXISTS (
          SELECT 1 FROM wms_outbound o
          JOIN sys_audit_log a ON a.entity_type='WMS_OUTBOUND_EGG_TEST_CASE' AND a.entity_id=o.outbound_no
            AND a.action='EGG_TEST_CASE_OUTBOUND_CANCELLED'
          WHERE o.outbound_no='WO-86968808' AND o.type='SALE' AND o.status='CANCELLED'
            AND o.batch_no='EGG-20261008-00001' AND o.company_code='COMP-LAO-AGRI'
            AND o.warehouse_code='LPH_MS_EGG_FARM'
            AND a.user_id=0 AND a.user_name=expected_username AND a.user_agent='github-actions'
            AND a.before_value->>'actionRef'=expected_action_ref AND a.after_value->>'actionRef'=expected_action_ref
            AND a.before_value->>'status'='PENDING' AND a.after_value->>'status'='CANCELLED'
            AND a.before_value->>'type'='SALE' AND a.after_value->>'type'='SALE'
            AND a.before_value->>'batchNo'='EGG-20261008-00001'
            AND a.after_value->>'batchNo'='EGG-20261008-00001'
            AND a.before_value->>'warehouseCode'='LPH_MS_EGG_FARM'
            AND a.after_value->>'warehouseCode'='LPH_MS_EGG_FARM'
            AND a.before_value->>'qty' IN ('1890000','1890000.000')
            AND a.before_value->>'companyCode'='COMP-LAO-AGRI'
            AND (a.before_value-'status')=(a.after_value-'status') AND o.qty=1890000
            AND vet_egg_own_write(o.xmin) AND vet_egg_own_write(a.xmin)
            AND NOT EXISTS (SELECT 1 FROM wms_outbound_items i WHERE i.outbound_no=o.outbound_no)
            AND NOT EXISTS (SELECT 1 FROM inv_ledger l WHERE l.ref_no=o.outbound_no)
        )
      $body$;
      CREATE FUNCTION wms_egg_test_case_outbound_immutable() RETURNS trigger LANGUAGE plpgsql AS $body$
      BEGIN
        IF OLD.outbound_no='WO-86968808' AND EXISTS (
          SELECT 1 FROM sys_audit_log a WHERE a.entity_type='WMS_OUTBOUND_EGG_TEST_CASE'
            AND a.entity_id=OLD.outbound_no AND a.action='EGG_TEST_CASE_OUTBOUND_CANCELLED'
        ) THEN
          RAISE EXCEPTION 'EGG_TEST_CASE_OUTBOUND_IMMUTABLE: WO-86968808' USING ERRCODE='23514';
        END IF;
        IF TG_OP='DELETE' THEN RETURN OLD; END IF;
        RETURN NEW;
      END
      $body$;
      CREATE TRIGGER wms_egg_test_case_outbound_immutable BEFORE UPDATE OR DELETE ON wms_outbound
        FOR EACH ROW EXECUTE FUNCTION wms_egg_test_case_outbound_immutable();
      CREATE FUNCTION wms_egg_test_case_accept_receipt() RETURNS trigger LANGUAGE plpgsql AS $body$
      BEGIN
        IF NOT wms_egg_test_case_outbound_cancelled(NEW.actor_username,NEW.action_ref) THEN
          RAISE EXCEPTION 'EGG_TEST_CASE_CANCELLED_OUTBOUND_RECEIPT_REQUIRED' USING ERRCODE='23514';
        END IF;
        RETURN NEW;
      END
      $body$;
      CREATE TRIGGER wms_egg_test_case_accept_receipt BEFORE INSERT ON wms_egg_test_case_debits
        FOR EACH ROW EXECUTE FUNCTION wms_egg_test_case_accept_receipt();
      CREATE FUNCTION wms_egg_test_case_receipt_matches(
        target_batch text, target_company text, target_warehouse text,
        target_prior_qty numeric, target_prior_available numeric
      ) RETURNS boolean LANGUAGE sql VOLATILE AS $body$
        SELECT EXISTS (
          SELECT 1 FROM wms_egg_test_case_debits d
          WHERE d.batch_no=target_batch AND d.company_code=target_company AND d.warehouse_code=target_warehouse
            AND d.outbound_no='WO-86968808'
            AND d.prior_qty=target_prior_qty AND d.prior_available IS NOT DISTINCT FROM target_prior_available
            AND vet_egg_own_write(d.xmin)
            AND wms_egg_test_case_outbound_cancelled(d.actor_username,d.action_ref)
            AND NOT EXISTS (
              SELECT 1 FROM vet_egg_batch_sources(d.batch_no) s
              WHERE s.flock_no IS NOT NULL
            )
        )
      $body$;
      CREATE FUNCTION wms_egg_test_case_ledger_matches(
        target_batch text, target_company text, target_warehouse text,
        target_qty numeric, target_operator text
      ) RETURNS boolean LANGUAGE sql VOLATILE AS $body$
        SELECT EXISTS (
          SELECT 1 FROM wms_egg_test_case_debits d
          JOIN inv_ledger l ON l.batch_no=d.batch_no AND l.company_code=d.company_code
            AND l.warehouse_code=d.warehouse_code
          WHERE d.batch_no=target_batch AND d.company_code=target_company AND d.warehouse_code=target_warehouse
            AND l.change_type='TEST_INVENTORY_CORRECTION'
            AND l.business_type='TEST_INVENTORY_CORRECTION'
            AND l.qty_change=-target_qty AND l.operator=target_operator
            AND l.ref_no='EGG-UAT-20261203-25' AND l.note LIKE '%'||d.outbound_no||'%'
            AND l.cost_change IS NULL AND vet_egg_own_write(l.xmin)
            AND d.actor_username=target_operator
            AND wms_egg_test_case_outbound_cancelled(d.actor_username,d.action_ref)
        )
      $body$;

      -- Evaluate the exception on the exact old and new rows. All other
      -- updates still run the original immediate and deferred vet guards.
      CREATE FUNCTION wms_egg_test_case_stock_matches(prior inv_batches, candidate inv_batches)
      RETURNS boolean LANGUAGE sql VOLATILE AS $body$
        SELECT EXISTS (
          SELECT 1 FROM wms_egg_test_case_debits d WHERE d.batch_no=prior.batch_no
            AND candidate.qty=0 AND prior.qty>0 AND candidate.qty_available=0
            AND prior.source_type='TEMP_PRODUCTION' AND prior.material_code IS NULL AND prior.unit IS NULL
            AND (prior.status='AVAILABLE' AND prior.qty_available=prior.qty OR prior.status='EXPIRED' AND prior.qty_available=0)
            AND (to_jsonb(prior)-ARRAY['qty','qty_available','updated_at'])
              = (to_jsonb(candidate)-ARRAY['qty','qty_available','updated_at'])
            AND wms_egg_test_case_receipt_matches(
              prior.batch_no,prior.company_code,prior.warehouse_code,prior.qty,prior.qty_available)
            AND wms_egg_test_case_ledger_matches(
              prior.batch_no,prior.company_code,prior.warehouse_code,prior.qty,d.actor_username)
        )
      $body$;
      DROP TRIGGER vet_check_stock ON inv_batches;
      CREATE TRIGGER vet_check_stock BEFORE UPDATE ON inv_batches
        FOR EACH ROW WHEN ((${ordinaryGuard}) AND (${availabilityCredit}) IS NOT TRUE
          AND NOT wms_egg_test_case_stock_matches(OLD,NEW))
        EXECUTE FUNCTION vet_egg_check_stock();
      DROP TRIGGER vet_verify_disposition ON inv_batches;
      CREATE CONSTRAINT TRIGGER vet_verify_disposition AFTER UPDATE ON inv_batches DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW WHEN (NEW.qty<OLD.qty AND NOT wms_egg_test_case_stock_matches(OLD,NEW))
        EXECUTE FUNCTION vet_egg_verify_disposition();

      CREATE FUNCTION wms_egg_test_case_reject_unbound_ledger() RETURNS trigger LANGUAGE plpgsql AS $body$
      DECLARE d wms_egg_test_case_debits%ROWTYPE;
      BEGIN
        IF NEW.change_type<>'TEST_INVENTORY_CORRECTION' THEN RETURN NEW; END IF;
        SELECT * INTO d FROM wms_egg_test_case_debits r WHERE r.batch_no=NEW.batch_no;
        IF NOT FOUND OR NEW.business_type IS DISTINCT FROM 'TEST_INVENTORY_CORRECTION'
          OR NEW.qty_change IS DISTINCT FROM -d.prior_qty OR NEW.operator IS DISTINCT FROM d.actor_username
          OR NEW.company_code IS DISTINCT FROM d.company_code OR NEW.warehouse_code IS DISTINCT FROM d.warehouse_code
          OR NEW.ref_no IS DISTINCT FROM 'EGG-UAT-20261203-25' OR NEW.cost_change IS NOT NULL OR NEW.unit IS NOT NULL
          OR coalesce(NEW.note,'') NOT LIKE '%'||d.outbound_no||'%'
          OR NOT wms_egg_test_case_receipt_matches(d.batch_no,d.company_code,d.warehouse_code,d.prior_qty,d.prior_available)
          OR NOT wms_egg_test_case_outbound_cancelled(d.actor_username,d.action_ref) THEN
          RAISE EXCEPTION 'EGG_TEST_CASE_LEDGER_NOT_AUTHORIZED: %',NEW.batch_no USING ERRCODE='23514';
        END IF;
        RETURN NEW;
      END
      $body$;
      CREATE TRIGGER aa_wms_egg_test_case_reject_unbound_ledger BEFORE INSERT ON inv_ledger
        FOR EACH ROW EXECUTE FUNCTION wms_egg_test_case_reject_unbound_ledger();

      CREATE FUNCTION wms_egg_test_case_verify_debit() RETURNS trigger LANGUAGE plpgsql AS $body$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM wms_egg_test_case_debits d JOIN inv_batches b USING (batch_no)
          WHERE d.batch_no=NEW.batch_no AND vet_egg_own_write(d.xmin) AND vet_egg_own_write(b.xmin)
            AND b.qty=0 AND b.qty_available=0
            AND wms_egg_test_case_outbound_cancelled(d.actor_username,d.action_ref)
            AND wms_egg_test_case_ledger_matches(d.batch_no,d.company_code,d.warehouse_code,d.prior_qty,d.actor_username)
        ) THEN
          RAISE EXCEPTION 'EGG_TEST_CASE_INCOMPLETE_DEBIT: %',NEW.batch_no USING ERRCODE='23514';
        END IF;
        RETURN NULL;
      END
      $body$;
      CREATE CONSTRAINT TRIGGER wms_egg_test_case_verify_debit
        AFTER INSERT ON wms_egg_test_case_debits DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION wms_egg_test_case_verify_debit();
      CREATE FUNCTION wms_egg_test_case_immutable() RETURNS trigger LANGUAGE plpgsql AS $body$
      BEGIN RAISE EXCEPTION 'EGG_TEST_CASE_RECEIPT_IMMUTABLE' USING ERRCODE='23514'; END
      $body$;
      CREATE TRIGGER wms_egg_test_case_debits_immutable BEFORE UPDATE OR DELETE ON wms_egg_test_case_debits
        FOR EACH ROW EXECUTE FUNCTION wms_egg_test_case_immutable();
      CREATE TRIGGER wms_egg_test_case_audit_immutable BEFORE UPDATE OR DELETE ON sys_audit_log
        FOR EACH ROW WHEN (OLD.entity_type='WMS_OUTBOUND_EGG_TEST_CASE' AND OLD.entity_id='WO-86968808'
          AND OLD.action='EGG_TEST_CASE_OUTBOUND_CANCELLED') EXECUTE FUNCTION wms_egg_test_case_immutable();
      CREATE TRIGGER wms_egg_test_case_ledger_immutable BEFORE UPDATE OR DELETE ON inv_ledger
        FOR EACH ROW WHEN (OLD.change_type='TEST_INVENTORY_CORRECTION') EXECUTE FUNCTION wms_egg_test_case_immutable();
      CREATE UNIQUE INDEX wms_egg_test_case_ledger_batch_unique ON inv_ledger(batch_no)
        WHERE change_type='TEST_INVENTORY_CORRECTION';
    `);
    await q.query(`INSERT INTO sys_dict (dict_type,dict_code,dict_label_zh,dict_label_en,dict_value,sort_no,status)
      VALUES('INV_LEDGER_CHANGE_TYPE','TEST_INVENTORY_CORRECTION','测试库存专项更正',
        'Test inventory correction','TEST_INVENTORY_CORRECTION',176,'ACTIVE')`);
  }

  async down(q: QueryRunner): Promise<void> {
    if (await q.hasTable('wms_egg_test_case_debits')) {
      const executed=(await q.query('SELECT EXISTS(SELECT 1 FROM wms_egg_test_case_debits) AS executed'))[0]?.executed;
      if (executed===true || executed==='t') throw new Error('EGG_TEST_CASE_ROLLBACK_HOLD: immutable case evidence exists');
    }
    await q.query(`DELETE FROM sys_dict WHERE dict_type='INV_LEDGER_CHANGE_TYPE'
      AND dict_code='TEST_INVENTORY_CORRECTION' AND dict_value='TEST_INVENTORY_CORRECTION'`);
    await q.query(`
      DROP INDEX IF EXISTS wms_egg_test_case_ledger_batch_unique;
      DROP TRIGGER IF EXISTS wms_egg_test_case_ledger_immutable ON inv_ledger;
      DROP TRIGGER IF EXISTS wms_egg_test_case_audit_immutable ON sys_audit_log;
      DROP TRIGGER IF EXISTS wms_egg_test_case_debits_immutable ON wms_egg_test_case_debits;
      DROP TRIGGER IF EXISTS wms_egg_test_case_accept_receipt ON wms_egg_test_case_debits;
      DROP TRIGGER IF EXISTS wms_egg_test_case_outbound_immutable ON wms_outbound;
      DROP TRIGGER IF EXISTS wms_egg_test_case_verify_debit ON wms_egg_test_case_debits;
      DROP TRIGGER IF EXISTS aa_wms_egg_test_case_reject_unbound_ledger ON inv_ledger;
      DROP TRIGGER IF EXISTS vet_check_stock ON inv_batches;
      CREATE TRIGGER vet_check_stock BEFORE UPDATE ON inv_batches
        FOR EACH ROW WHEN ((${ordinaryGuard}) AND (${availabilityCredit}) IS NOT TRUE)
        EXECUTE FUNCTION vet_egg_check_stock();
      DROP TRIGGER IF EXISTS vet_verify_disposition ON inv_batches;
      CREATE CONSTRAINT TRIGGER vet_verify_disposition AFTER UPDATE ON inv_batches DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW WHEN (NEW.qty<OLD.qty) EXECUTE FUNCTION vet_egg_verify_disposition();
      DROP FUNCTION IF EXISTS wms_egg_test_case_immutable();
      DROP FUNCTION IF EXISTS wms_egg_test_case_accept_receipt();
      DROP FUNCTION IF EXISTS wms_egg_test_case_outbound_immutable();
      DROP FUNCTION IF EXISTS wms_egg_test_case_verify_debit();
      DROP FUNCTION IF EXISTS wms_egg_test_case_reject_unbound_ledger();
      DROP FUNCTION IF EXISTS wms_egg_test_case_stock_matches(inv_batches,inv_batches);
      DROP FUNCTION IF EXISTS wms_egg_test_case_ledger_matches(text,text,text,numeric,text);
      DROP FUNCTION IF EXISTS wms_egg_test_case_receipt_matches(text,text,text,numeric,numeric);
      DROP FUNCTION IF EXISTS wms_egg_test_case_outbound_cancelled(text,text);
      DROP TABLE IF EXISTS wms_egg_test_case_debits;
    `);
  }
}
