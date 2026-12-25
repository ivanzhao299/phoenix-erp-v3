import type { DataSource } from 'typeorm';

// For the isolated reporting fixture only. Never patch a shared or production catalogue.
export async function installSyntheticFarmNames(db: DataSource) {
  const [{ namespace }] = await db.query('SELECT current_schema() AS namespace');
  if (!/^(?:inbound_http_[1-9][0-9]*|trial_[0-9a-f]{32})$/.test(namespace)) {
    throw new Error('Expected an isolated trial schema');
  }
  await db.query(`ALTER TABLE "${namespace}".brd_farms ADD COLUMN IF NOT EXISTS farm_name text;
    UPDATE "${namespace}".brd_farms SET farm_name=farm_code WHERE farm_name IS NULL`);
}
