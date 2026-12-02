import { MigrationInterface, QueryRunner } from 'typeorm';

export class FeedOutboundSnapshots1796131100000 implements MigrationInterface {
  async up(queryRunner: QueryRunner) {
    await queryRunner.query(`
      ALTER TABLE wms_outbound ADD COLUMN IF NOT EXISTS store_code varchar(64);
      ALTER TABLE wms_outbound ADD COLUMN destination_farm_code text,
        ADD COLUMN feed_request jsonb, ADD COLUMN feed_cancellation jsonb;
      ALTER TABLE wms_outbound_items ADD COLUMN feed_material_code text, ADD COLUMN feed_unit text;
    `);
    const columns = await queryRunner.query(`
      SELECT column_name, data_type, numeric_precision, numeric_scale
      FROM information_schema.columns
      WHERE table_schema=current_schema() AND table_name='wms_outbound_items'
        AND column_name IN ('qty','actual_qty')
    `);
    for (const column of ['qty', 'actual_qty']) {
      const shape = columns.find((entry: { column_name: string }) => entry.column_name === column);
      if (!shape) throw new Error('Missing WMS outbound quantity column ' + column);
      const integerDigits: Record<string, number> = { smallint: 5, integer: 11, bigint: 19 };
      const { data_type: type, numeric_precision: precision, numeric_scale: scale } = shape;
      if (type === 'numeric' && (precision == null || scale >= 3)) continue;
      const original = type === 'numeric' && Number.isInteger(precision) && Number.isInteger(scale)
        ? `numeric(${precision},${scale})` : integerDigits[type] ? type : null;
      if (!original) throw new Error('Unsupported WMS outbound quantity type ' + type);
      const width = type === 'numeric' ? precision - scale + 3 : integerDigits[type] + 3;
      const target = width <= 1000 ? `numeric(${width},3)` : 'numeric';
      const marker = column === 'qty' ? 'feed_material_code' : 'feed_unit';
      await queryRunner.query(`ALTER TABLE wms_outbound_items ALTER COLUMN ${column} TYPE ${target} USING ${column}::${target}`);
      await queryRunner.query(`COMMENT ON COLUMN wms_outbound_items.${marker} IS '${original}'`);
    }
  }

  async down(queryRunner: QueryRunner) {
    await queryRunner.query(`
      LOCK TABLE wms_outbound, wms_outbound_items IN ACCESS EXCLUSIVE MODE;
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM wms_outbound WHERE destination_farm_code IS NOT NULL
                  OR feed_request IS NOT NULL OR feed_cancellation IS NOT NULL)
          OR EXISTS (SELECT 1 FROM wms_outbound_items WHERE feed_material_code IS NOT NULL OR feed_unit IS NOT NULL)
        THEN RAISE EXCEPTION 'Feed outbound facts prevent a lossy rollback'; END IF;
      END $$;
    `);
    for (const [column, marker] of [['qty', 'feed_material_code'], ['actual_qty', 'feed_unit']]) {
      const [shape] = await queryRunner.query(`
        SELECT col_description(attrelid, attnum) AS previous_type FROM pg_attribute
        WHERE attrelid='wms_outbound_items'::regclass AND attname=$1
      `, [marker]);
      const original = shape?.previous_type;
      if (original == null) continue;
      if (!/^(smallint|integer|bigint|numeric\(\d{1,4},-?\d{1,4}\))$/.test(original)) {
        throw new Error('Invalid prior WMS outbound quantity type');
      }
      const [result] = await queryRunner.query(`SELECT EXISTS (SELECT 1 FROM wms_outbound_items
        WHERE ${column}::numeric IS DISTINCT FROM ${column}::${original}::numeric) AS lossy`);
      if (result.lossy) throw new Error('WMS outbound quantities prevent a lossy rollback');
      await queryRunner.query(`ALTER TABLE wms_outbound_items ALTER COLUMN ${column} TYPE ${original}`);
    }
    // Keep store_code for compatible API builds that already read it.
    await queryRunner.query(`ALTER TABLE wms_outbound_items DROP COLUMN feed_material_code, DROP COLUMN feed_unit;
      ALTER TABLE wms_outbound DROP COLUMN destination_farm_code, DROP COLUMN feed_request, DROP COLUMN feed_cancellation`);
  }
}
