import type { MigrationInterface, QueryRunner } from 'typeorm';

/** @allow-data-dml: UPDATE occurs only in DDL trigger declarations. */
export class F05ScopeResolver1797390000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    // Both operational states contribute the same keys to the warehouse view.
    await queryRunner.query(`
      DROP TRIGGER IF EXISTS egg_daily_scope_update_resolved ON production_cutover_scopes;
      DROP TRIGGER IF EXISTS egg_daily_scope_resolved ON production_cutover_scopes;

      CREATE CONSTRAINT TRIGGER egg_daily_scope_resolved
        AFTER INSERT ON production_cutover_scopes
        DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION egg_daily_resolve_warehouse();

      CREATE CONSTRAINT TRIGGER egg_daily_scope_update_resolved
        AFTER UPDATE ON production_cutover_scopes
        DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW
        WHEN (
          NOT (
            (
              (OLD.state = 'ACTIVE' AND NEW.state = 'SUSPENDED')
              OR (OLD.state = 'SUSPENDED' AND NEW.state = 'ACTIVE')
            ) IS TRUE
            AND OLD.company_code IS NOT DISTINCT FROM NEW.company_code
            AND OLD.warehouse_code IS NOT DISTINCT FROM NEW.warehouse_code
            AND OLD.house_code IS NOT DISTINCT FROM NEW.house_code
          )
        )
        EXECUTE FUNCTION egg_daily_resolve_warehouse();
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP TRIGGER IF EXISTS egg_daily_scope_update_resolved ON production_cutover_scopes;
      DROP TRIGGER IF EXISTS egg_daily_scope_resolved ON production_cutover_scopes;

      CREATE CONSTRAINT TRIGGER egg_daily_scope_resolved
        AFTER INSERT OR UPDATE ON production_cutover_scopes
        DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION egg_daily_resolve_warehouse();
    `);
  }
}
