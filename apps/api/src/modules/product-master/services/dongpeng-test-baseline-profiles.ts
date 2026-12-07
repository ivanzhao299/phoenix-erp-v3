import type { EntityManager } from 'typeorm';
import { lockEggSourcePackagingChain, sourceDigest } from './egg-source-change-policy';

const COMPANY = 'COMP-LAO-XINGCHI';
const SITE = 'SITE-DONGPENG-LAYER';
const DATE = '2026-11-10';
const CHANGE_PINK = 'ESP-CHANGE-1c0cd3f0-1b62-4865-a1f2-d5df859d3963';
const CHANGE_RED = 'ESP-CHANGE-4d94605c-947f-460a-b156-80b87dac4bf9';
const DP02_BASELINE = 'ESP-COMP-LAO-XINGCHI-HOUSE_DP_02-2026-11-10';
const DP03_BASELINE = 'ESP-DP03-BASELINE-2026-11-10';
const HOUSES = ['HOUSE_DP_01', 'HOUSE_DP_02', 'HOUSE_DP_03', 'HOUSE_DP_04', 'HOUSE_DP_05'];

type Profile = {
  profile_code: string; company_code: string; farm_code: string; site_code: string; house_code: string;
  product_mode: string; variety_code: string | null; effective_date: string; expire_date: string | null;
  status: string; created_by: string; updated_by: string;
};
type ChangeAndEvents = { change: Record<string, unknown>; events: Record<string, unknown>[] };
export type DongpengSnapshot = { profiles: Profile[]; approvedChanges: ChangeAndEvents[] };

function invariant(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error(`DONGPENG_BASELINE_PROFILE:${reason}`);
}

function same(a: unknown, b: unknown): boolean { return sourceDigest(a) === sourceDigest(b); }

/** Read the complete five-house baseline and both approved DP02 records and immutable event trails. */
export async function readDongpengProfiles(manager: EntityManager): Promise<DongpengSnapshot> {
  const profiles: Profile[] = await manager.query(`SELECT profile_code,company_code,farm_code,site_code,house_code,
      product_mode,variety_code,effective_date::text,expire_date::text,status,created_by,updated_by
    FROM md_egg_source_profiles WHERE company_code=$1 AND house_code=ANY($2::text[])
    ORDER BY house_code,effective_date,profile_code`, [COMPANY, HOUSES]);
  const changes: Array<{row: Record<string, unknown>}> = await manager.query(`SELECT to_jsonb(c) AS row
    FROM md_egg_source_changes c WHERE c.company_code=$1 AND c.house_code=ANY($2::text[])
      AND c.contract_version=2 ORDER BY c.id`, [COMPANY, HOUSES]);
  const approvedChanges: ChangeAndEvents[] = [];
  for (const item of changes) {
    const change = item.row;
    const events: Array<{row: Record<string, unknown>}> = await manager.query(`SELECT to_jsonb(e) AS row
      FROM md_egg_source_change_events e WHERE e.change_id=$1::uuid ORDER BY e.action_key`, [change.id]);
    approvedChanges.push({ change, events: events.map(e => e.row) });
  }
  return { profiles, approvedChanges };
}

/** Exact pre/post assertions; approved order payloads and their immutable events must not change. */
export function assertDongpengProfiles(snapshot: DongpengSnapshot, completed: boolean): void {
  const expectedCodes = [
    'ESP-COMP-LAO-XINGCHI-HOUSE_DP_01-2026-11-10', DP02_BASELINE, CHANGE_PINK, CHANGE_RED,
    'ESP-COMP-LAO-XINGCHI-HOUSE_DP_03-2026-11-10', ...(completed ? [DP03_BASELINE] : []),
    'ESP-COMP-LAO-XINGCHI-HOUSE_DP_04-2026-11-10', 'ESP-COMP-LAO-XINGCHI-HOUSE_DP_05-2026-11-10',
  ].sort();
  invariant(same(snapshot.profiles.map(p => p.profile_code).sort(), expectedCodes), 'PROFILE_SET');
  invariant(snapshot.profiles.every(p => p.company_code === COMPANY && p.farm_code === 'FARM-DP' && p.site_code === SITE
    && p.product_mode === 'VARIANT'), 'PROFILE_OWNER');
  const byCode = new Map(snapshot.profiles.map(p => [p.profile_code, p]));
  const red = byCode.get(DP02_BASELINE)!;
  invariant(red.house_code === 'HOUSE_DP_02' && red.product_mode === 'VARIANT' && red.variety_code === 'EGG_RED' &&
    red.company_code === COMPANY && red.site_code === SITE && red.effective_date === DATE && red.status === 'ACTIVE' &&
    red.expire_date === (completed ? null : '2026-11-27'),
  'DP02_INITIAL');
  const pink = byCode.get(CHANGE_PINK)!;
  const changedRed = byCode.get(CHANGE_RED)!;
  invariant(pink.house_code === 'HOUSE_DP_02' && pink.variety_code === 'EGG_PINK' && pink.status === (completed ? 'INACTIVE' : 'ACTIVE') &&
    pink.effective_date === '2026-11-28' && pink.expire_date === '2026-11-30' &&
    changedRed.house_code === 'HOUSE_DP_02' && changedRed.variety_code === 'EGG_RED' && changedRed.status === (completed ? 'INACTIVE' : 'ACTIVE') &&
    changedRed.effective_date === '2026-12-01' && changedRed.expire_date === null,
  'DP02_TEST');
  const dp03Pink = byCode.get('ESP-COMP-LAO-XINGCHI-HOUSE_DP_03-2026-11-10')!;
  const dp03Red = byCode.get(DP03_BASELINE);
  invariant(dp03Pink.house_code === 'HOUSE_DP_03' && dp03Pink.variety_code === 'EGG_PINK' &&
    dp03Pink.effective_date === DATE && dp03Pink.expire_date === null && dp03Pink.status === (completed ? 'INACTIVE' : 'ACTIVE') &&
    (!completed || (dp03Red?.house_code === 'HOUSE_DP_03' && dp03Red.product_mode === 'VARIANT' && dp03Red.variety_code === 'EGG_RED' &&
    dp03Red.effective_date === DATE && dp03Red.status === 'ACTIVE')),
  'DP03_INITIAL');
  if (completed) invariant(dp03Red?.expire_date === null, 'DP03_END');
  else invariant(!dp03Red, 'DP03_PREEXISTING');
  for (const code of [
    'ESP-COMP-LAO-XINGCHI-HOUSE_DP_01-2026-11-10',
    'ESP-COMP-LAO-XINGCHI-HOUSE_DP_04-2026-11-10',
    'ESP-COMP-LAO-XINGCHI-HOUSE_DP_05-2026-11-10',
  ]) {
    const p = byCode.get(code)!;
    const color = code.includes('DP_04') ? 'EGG_RED' : 'EGG_PINK';
    invariant(p.status === 'ACTIVE' && p.variety_code === color && p.effective_date === DATE && p.expire_date === null,
      p.house_code);
  }
  invariant(snapshot.approvedChanges.length === 2, 'CHANGE_SET');
  for (const [index, item] of snapshot.approvedChanges.entries()) {
    const [code, day, target, previous] = index === 0
      ? [CHANGE_PINK, '2026-11-28', 'PINK', DP02_BASELINE]
      : [CHANGE_RED, '2026-12-01', 'RED', CHANGE_PINK];
    const payload = item.change.payload as {reason?: string; planDocument?: string | null} | undefined;
    invariant(item.change.id === code.slice('ESP-CHANGE-'.length) && item.change.house_code === 'HOUSE_DP_02'
      && item.change.state === 'APPROVED' && item.change.new_profile_code === code
      && item.change.previous_profile_code === previous && item.change.effective_date === day && item.change.target_class === target
      && payload?.reason === '测试' && !payload.planDocument, 'CHANGE_IDENTITY');
    invariant(item.events.length === 2 && item.events.some(event => event.action === 'approve'), 'CHANGE_EVENTS');
  }
}

/** Apply inside the caller's transaction; fail closed on unreviewed state or concurrent edits. */
export async function applyDongpengProfiles(manager: EntityManager): Promise<DongpengSnapshot> {
  invariant(manager.queryRunner?.isTransactionActive === true, 'TRANSACTION_REQUIRED');
  await lockEggSourcePackagingChain(manager);
  await manager.query("SELECT pg_advisory_xact_lock(hashtext('phoenix:egg-source-profile'),hashtext($1))",
    [`${COMPANY}:HOUSE_DP_02`]);
  await manager.query("SELECT pg_advisory_xact_lock(hashtext('phoenix:egg-source-profile'),hashtext($1))",
    [`${COMPANY}:HOUSE_DP_03`]);
  await manager.query(`SELECT profile_code FROM md_egg_source_profiles WHERE company_code=$1 AND house_code=ANY($2::text[])
    ORDER BY house_code,effective_date,profile_code FOR UPDATE`, [COMPANY, HOUSES]);
  await manager.query(`SELECT id FROM md_egg_source_changes WHERE company_code=$1 AND house_code='HOUSE_DP_02'
    AND new_profile_code=ANY($2::text[]) ORDER BY new_profile_code FOR UPDATE`, [COMPANY, [CHANGE_PINK, CHANGE_RED]]);
  const before = await readDongpengProfiles(manager);
  assertDongpengProfiles(before, false);
  const dp03 = before.profiles.find(p => p.house_code === 'HOUSE_DP_03')!;
  await manager.query(`UPDATE md_egg_source_profiles SET status='INACTIVE',updated_at=clock_timestamp(),updated_by='baseline-correction'
    WHERE profile_code=ANY($1::text[]) AND status='ACTIVE'`, [[CHANGE_PINK, CHANGE_RED,
    'ESP-COMP-LAO-XINGCHI-HOUSE_DP_03-2026-11-10']]);
  await manager.query(`UPDATE md_egg_source_profiles SET expire_date=NULL,updated_at=clock_timestamp(),updated_by='baseline-correction'
    WHERE profile_code=$1 AND status='ACTIVE'`, [DP02_BASELINE]);
  await manager.query(`INSERT INTO md_egg_source_profiles(profile_code,company_code,farm_code,site_code,house_code,
      product_mode,variety_code,effective_date,expire_date,status,created_by,updated_by)
    VALUES($1,$2,$3,$4,'HOUSE_DP_03','VARIANT','EGG_RED',$5,NULL,'ACTIVE','baseline-correction','baseline-correction')`,
  [DP03_BASELINE, COMPANY, dp03.farm_code, SITE, DATE]);
  const after = await readDongpengProfiles(manager);
  assertDongpengProfiles(after, true);
  invariant(same(before.approvedChanges, after.approvedChanges), 'CHANGE_EVIDENCE');
  invariant(same(before.profiles.filter(p => ['HOUSE_DP_01','HOUSE_DP_04','HOUSE_DP_05'].includes(p.house_code)),
    after.profiles.filter(p => ['HOUSE_DP_01','HOUSE_DP_04','HOUSE_DP_05'].includes(p.house_code))), 'UNCHANGED_HOUSES');
  return after;
}
