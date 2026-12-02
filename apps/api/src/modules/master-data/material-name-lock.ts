import type { EntityManager } from 'typeorm';

export async function lockMaterialName(manager: Pick<EntityManager, 'query'>, name: string) {
  await manager.query("SELECT pg_advisory_xact_lock(hashtextextended('material-name:' || lower(btrim($1::text)),0))", [name]);
  return manager.query(
    "SELECT material_code,material_name,material_type,spec,unit,status FROM mst_materials " +
    "WHERE lower(btrim(material_name))=lower(btrim($1)) AND status <> 'ARCHIVED' ORDER BY material_code FOR SHARE",
    [name],
  );
}
