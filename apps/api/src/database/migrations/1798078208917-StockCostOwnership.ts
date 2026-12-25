import { MigrationInterface, QueryRunner } from 'typeorm';

/** @allow-data-dml: UPDATE, DELETE and TRUNCATE are trigger events only. No business data is modified. */
export class StockCostOwnership1798078208917 implements MigrationInterface {
  async up(db: QueryRunner): Promise<void> {
    await db.query('LOCK TABLE wms_inbound_items IN ACCESS EXCLUSIVE MODE NOWAIT');
    const [col] = await db.query(`SELECT is_nullable, data_type, numeric_precision, numeric_scale,
        column_default, is_generated FROM information_schema.columns
      WHERE table_schema=current_schema() AND table_name='wms_inbound_items' AND column_name='unit_cost'`);
    if (col && (col.data_type !== 'numeric' || col.numeric_precision !== 18 || col.numeric_scale !== 4
      || col.is_nullable !== 'YES' || col.is_generated !== 'NEVER'
      || (col.column_default !== null && !/^0(?:\.0+)?$/.test(col.column_default)))) {
      throw new Error('Unexpected wms_inbound_items.unit_cost definition');
    }
    if (!col) await db.query('ALTER TABLE wms_inbound_items ADD COLUMN unit_cost numeric(18,4)');
    else if (col.column_default !== null) await db.query('ALTER TABLE wms_inbound_items ALTER COLUMN unit_cost DROP DEFAULT');
    await db.query(`
      CREATE TABLE wms_outbound_owner_events (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        outbound_no text NOT NULL,
        previous_id bigint NOT NULL CHECK (previous_id >= 0),
        request_id uuid NOT NULL UNIQUE,
        action text NOT NULL CHECK (action IN ('APPLY','REVOKE')),
        company_code text NOT NULL CHECK (btrim(company_code) NOT IN ('','ALL')),
        evidence_hash text NOT NULL CHECK (length(evidence_hash)=64),
        evidence jsonb NOT NULL,
        actor text NOT NULL CHECK (btrim(actor)<>''),
        reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        UNIQUE (outbound_no,previous_id)
      );
      CREATE INDEX idx_outbound_owner_latest ON wms_outbound_owner_events(outbound_no,id DESC);
      CREATE FUNCTION wms_owner_events_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'ownership audit is append-only'; END $$;
      CREATE TRIGGER guard_owner_events BEFORE UPDATE OR DELETE OR TRUNCATE ON wms_outbound_owner_events
      FOR EACH STATEMENT EXECUTE FUNCTION wms_owner_events_immutable();
    `);
    // This migration owns only the new table. Never overwrite a legacy column comment.
    const prior = !col ? 'absent' : col.column_default ?? 'none';
    await db.query(`COMMENT ON TABLE wms_outbound_owner_events IS 'stock-1798078208917:${prior}'`);
  }

  async down(db: QueryRunner): Promise<void> {
    await db.query('LOCK TABLE wms_outbound_owner_events, wms_inbound_items IN ACCESS EXCLUSIVE MODE NOWAIT');
    const [state] = await db.query(`SELECT obj_description('wms_outbound_owner_events'::regclass,'pg_class') AS marker,
      EXISTS (SELECT FROM wms_outbound_owner_events) AS used`);
    const prior = /^stock-1798078208917:(absent|none|0(?:\.0+)?)$/.exec(state.marker)?.[1];
    if (!prior || state.used) throw new Error('Preserve ownership audit or unknown schema history');
    if (prior === 'absent') {
      if ((await db.query('SELECT 1 FROM wms_inbound_items WHERE unit_cost IS NOT NULL LIMIT 1')).length) {
        throw new Error('Preserve recorded receipt costs');
      }
      await db.query('ALTER TABLE wms_inbound_items DROP COLUMN unit_cost');
    } else if (prior !== 'none') {
      await db.query(`ALTER TABLE wms_inbound_items ALTER COLUMN unit_cost SET DEFAULT ${prior}`);
    }
    await db.query('DROP TABLE wms_outbound_owner_events; DROP FUNCTION wms_owner_events_immutable()');
  }
}
