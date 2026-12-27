import type { EntityManager } from 'typeorm';

export const candidate = 'Expansion1798128000000';
export const isolated = ['phoenix_r0_first', 'phoenix_r0_preview'];
export const internationalCandidate = 'InternationalTrials1798131600000';
export type Trial = '31' | '32' | '33' | '34' | '36';
export function candidateFor(module: Trial) {
  return module === '33' || module === '34' ? internationalCandidate : candidate;
}
export async function internationalInstalled(db: EntityManager) {
  const [row] = await db.query('SELECT 1 FROM r0_migrations WHERE name=$1 AND timestamp=1798131600000', [
    internationalCandidate,
  ]);
  return !!row;
}
// Business packages opt in when their command handlers ship.
export const packaged: readonly Trial[] = ['31', '32', '33', '36'];

export async function installed(db: EntityManager) {
  const [r] = await db.query('SELECT 1 FROM r0_migrations WHERE name=$1 AND timestamp=1798128000000', [
    candidate,
  ]);
  return !!r;
}

async function registrations(db: EntityManager, activeOnly: boolean): Promise<Trial[]> {
  if (!packaged.length || !(await installed(db))) return [];
  const rows: { module: Trial; candidate: string }[] = await db.query(
    `SELECT t.module,t.candidate FROM r3_trial t JOIN r0_installation i ON i.instance=t.instance AND i.singleton
     WHERE (t.enabled OR NOT $1) AND i.database_name=current_database()
       AND current_database()=ANY($2::text[]) ORDER BY t.module`,
    [activeOnly, isolated],
  );
  const upgraded = await internationalInstalled(db);
  return rows
    .filter(
      (r) =>
        packaged.includes(r.module) &&
        r.candidate === candidateFor(r.module) &&
        (r.candidate === candidate || upgraded),
    )
    .map((r) => r.module);
}

export function trialModules(db: EntityManager) {
  return registrations(db, true);
}

export async function trialEnabled(db: EntityManager, module: Trial) {
  return (await trialModules(db)).includes(module);
}

export function registeredTrials(db: EntityManager) {
  return registrations(db, false);
}
