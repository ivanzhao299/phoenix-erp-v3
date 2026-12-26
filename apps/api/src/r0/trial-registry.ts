import type { EntityManager } from 'typeorm';

export const candidate = 'Expansion1798128000000';
export const isolated = ['phoenix_r0_first', 'phoenix_r0_preview'];
export type Trial = '31' | '32' | '36';
// Business packages opt in when their command handlers ship.
export const packaged: readonly Trial[] = ['31', '32', '36'];

export async function installed(db: EntityManager) {
  const [r] = await db.query(
    'SELECT 1 FROM r0_migrations WHERE name=$1 AND timestamp=1798128000000',
    [candidate],
  );
  return !!r;
}

export async function trialModules(db: EntityManager): Promise<Trial[]> {
  if (!(await installed(db))) return [];
  const rows: { module: Trial }[] = await db.query(
    `SELECT t.module FROM r3_trial t JOIN r0_installation i ON i.instance=t.instance AND i.singleton
     WHERE t.enabled AND t.candidate=$1 AND i.database_name=current_database()
       AND current_database()=ANY($2::text[]) ORDER BY t.module`,
    [candidate, isolated],
  );
  return rows.map(r => r.module).filter(m => packaged.includes(m));
}

export async function trialEnabled(db: EntityManager, module: Trial) {
  return (await trialModules(db)).includes(module);
}

// Only offered packages with a matching registration may appear in the navigation.
// Permission filtering is repeated at the board, document and command boundaries.
export async function registeredTrials(db: EntityManager): Promise<Trial[]> {
  if (!packaged.length || !(await installed(db))) return [];
  const rows: { module: Trial }[] = await db.query(
    `SELECT t.module FROM r3_trial t JOIN r0_installation i ON i.instance=t.instance AND i.singleton
      WHERE t.candidate=$1 AND i.database_name=current_database()
        AND current_database()=ANY($2::text[]) ORDER BY t.module`,[candidate,isolated],
  );
  return rows.map(r=>r.module).filter(m=>packaged.includes(m));
}
