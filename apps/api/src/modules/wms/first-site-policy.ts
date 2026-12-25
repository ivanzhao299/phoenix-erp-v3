import { ConflictException, ForbiddenException } from '@nestjs/common';
import type { CutoverPreparation } from './production-cutover.service';

// Opt-in for a dedicated first-site application. Never infer a pilot from master data.
export function firstSiteHouse() {
  const house = process.env.PHOENIX_FIRST_SITE_HOUSE;
  if (house === undefined) return undefined;
  if (!house.trim() || house !== house.trim()) throw new ForbiddenException('FIRST_SITE_CONFIG_INVALID');
  return house;
}

export function requireFirstSiteHouse(house: unknown) {
  const configured = firstSiteHouse();
  if (!configured || house !== configured) throw new ForbiddenException('FIRST_SITE_HOUSE_REQUIRED');
}

// Existing balances can only be carried forward. No historical archive, test
// classification, new opening stock or packaging work in this approval lane.
export function checkOpening(input: CutoverPreparation, house: string) {
  if (input.boundary?.houses?.length !== 1 || input.boundary.houses[0]?.houseCode !== house ||
      input.openingLines.length || input.rawCounts?.length ||
      input.decisions.some(d => d.disposition !== 'CARRY_FORWARD') ||
      input.referenceDecisions.some(d => d.classification !== 'RESOLVED')) {
    throw new ConflictException('FIRST_SITE_RECONCILIATION_ONLY');
  }
}

// Call under the existing daily-house transaction lock. Read the database
// owner's persistent reservation, never a client-overridable session GUC.
// A cancelled count, paused scope or a worker restart cannot release it.
export async function checkReservedHouse(m: Pick<import('typeorm').EntityManager, 'query'>, house: string,
  lane: 'legacy' | 'ordinary') {
  const [binding] = await m.query(`SELECT
      ('phoenix.first_site_writer=' || session_user::text) = ANY(s.setconfig) AS writer
    FROM pg_catalog.pg_db_role_setting s
    WHERE s.setdatabase=(SELECT oid FROM pg_catalog.pg_database WHERE datname=current_database())
      AND s.setrole=0 AND ('phoenix.first_site_house=' || $1::text)=ANY(s.setconfig)`, [house]);
  if (!binding && lane === 'ordinary' && firstSiteHouse() === house && process.env.PHOENIX_WEB_FIRST_SITE === '1') {
    throw new ConflictException('FIRST_SITE_RESERVATION_REQUIRED');
  }
  if (binding &&
      (lane !== 'ordinary' || firstSiteHouse() !== house || binding.writer !== true)) {
    throw new ConflictException('FIRST_SITE_LEGACY_CLOSED');
  }
}

export function checkFirstSiteBuild(webMode: string | undefined) {
  const expected = firstSiteHouse() ? '1' : '0';
  if ((webMode ?? '0') !== expected) throw new ForbiddenException('FIRST_SITE_BUILD_MISMATCH');
}
