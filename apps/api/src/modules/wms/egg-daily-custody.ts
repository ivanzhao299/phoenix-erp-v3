import type { EntityManager } from 'typeorm';
import type { DataScopeContext } from '../org/services/data-scope.service';
import { OrgOwnershipService } from '../org/services/org-ownership.service';
import { eggDayWindow } from './egg-daily-report';
import { EGG_TEST_CASE } from './egg-test-case-manifest';

// Reporting-only correction authorized for the zero-stock CSJS-001 sources in
// the December 3 test case. The next Lao business day starts at 20:00 on Dec 3.
const company = 'COMP-LAO-AGRI';
const warehouse = 'LPH_MS_EGG_FARM';
const farm = 'LPH_MENGSAI';
const house = 'CSJS-001';
const firstDay = '2026-12-04';
const boundary = eggDayWindow(firstDay)!.start;
const approvedCount = 19;
const approved = EGG_TEST_CASE.batches
  .filter((b) => b.companyCode === company && b.warehouseCode === warehouse &&
    b.houseCode === house && b.inboundLedgerId !== null)
  .map((b) => ({
    batch: b.batchNo,
    receipt: b.inboundLedgerId,
    debit: b.quantity > 0,
  }));

export interface EggDailyCustodyCorrection {
  company: string;
  warehouse: string;
  farm: string | null;
  retired: string[];
}

/** Inputs are the visible warehouses and any verified retired intake batches. */
export const eggDailyWarehouseCandidates = `
  SELECT w.company_code,w.warehouse_code,f.farm_code FROM eligible_warehouses ew
    JOIN wms_warehouses w USING(company_code,warehouse_code)
    JOIN ${OrgOwnershipService.FARM_TABLE} f ON f.company_code=w.company_code AND ${OrgOwnershipService.FARM_SITE_SQL}=w.site_code
    WHERE nullif(w.site_code,'') IS NOT NULL AND w.domain='OPERATIONAL'
  UNION
  SELECT w.company_code,w.warehouse_code,h.farm_code FROM eligible_warehouses ew
    JOIN wms_warehouses w USING(company_code,warehouse_code)
    JOIN production_cutover_scopes p ON p.company_code=w.company_code AND p.warehouse_code=w.warehouse_code AND p.state<>'DRAFT'
    JOIN brd_houses h ON h.house_code=p.house_code WHERE w.domain='OPERATIONAL'
  UNION
  SELECT w.company_code,w.warehouse_code,h.farm_code FROM eligible_warehouses ew
    JOIN wms_warehouses w USING(company_code,warehouse_code)
    JOIN inv_batches b ON b.company_code=w.company_code AND b.warehouse_code=w.warehouse_code AND b.source_type='TEMP_PRODUCTION'
    JOIN brd_houses h ON b.collection_batch_ref='HOUSE-'||h.house_code OR b.source_profile_snapshot->0->>'houseCode'=h.house_code
    WHERE w.domain='OPERATIONAL' AND w.type='EGG_FARM' AND EXISTS (
      SELECT 1 FROM inv_ledger l WHERE l.batch_no=b.batch_no AND l.company_code=b.company_code
        AND l.ref_no=b.source_no AND l.change_type='TEMP_PRODUCTION_INBOUND' AND l.qty_change>0
    ) AND NOT EXISTS (
      SELECT 1 FROM retired_intakes r WHERE r.company_code=b.company_code
        AND r.warehouse_code=b.warehouse_code AND r.batch_no=b.batch_no
    )`;

export async function verifyCsjsCustodyCorrection(
  m: EntityManager,
  scope: DataScopeContext | undefined,
  date: string,
): Promise<EggDailyCustodyCorrection | null> {
  if (!scope || approved.length !== approvedCount || date < firstDay) return null;
  if (!scope.isGlobal &&
    (!scope.allowedCompanyCodes?.includes(company) || !scope.allowedWarehouseCodes?.includes(warehouse))) return null;
  // Older databases can still report ordinary inventory without the case-specific evidence table.
  const [{ ready }]: Array<{ ready: boolean }> = await m.query(
    "SELECT to_regclass('wms_egg_test_case_debits') IS NOT NULL AS ready",
  );
  if (!ready) return null;

  const [result]: [{ retired: string[]; farm: string | null }] = await m.query(
    `WITH eligible_warehouses AS (
      SELECT w.company_code,w.warehouse_code FROM wms_warehouses w
      JOIN ${OrgOwnershipService.FARM_TABLE} f ON f.company_code=w.company_code
        AND f.farm_code=$3 AND ${OrgOwnershipService.FARM_SITE_SQL}=w.site_code
      WHERE w.company_code=$1 AND w.warehouse_code=$2 AND w.domain='OPERATIONAL' AND w.type='EGG_FARM'
    ), verified AS (
      SELECT b.company_code,b.warehouse_code,b.batch_no
      FROM jsonb_to_recordset($5::jsonb) AS proof(batch text,receipt bigint,debit boolean)
      JOIN inv_batches b ON b.batch_no=proof.batch AND b.company_code=$1 AND b.warehouse_code=$2
      JOIN eligible_warehouses ew ON ew.company_code=b.company_code AND ew.warehouse_code=b.warehouse_code
      JOIN brd_houses h ON h.house_code=$4 AND h.farm_code='FARM-CS'
        AND (b.collection_batch_ref='HOUSE-'||h.house_code OR b.source_profile_snapshot->0->>'houseCode'=h.house_code)
      JOIN inv_ledger l ON l.id=proof.receipt AND l.company_code=b.company_code AND l.batch_no=b.batch_no
        AND l.ref_no=b.source_no AND l.change_type='TEMP_PRODUCTION_INBOUND' AND l.qty_change>0
      LEFT JOIN wms_egg_test_case_debits d ON d.batch_no=b.batch_no AND d.company_code=b.company_code
        AND d.warehouse_code=b.warehouse_code
      WHERE b.source_type='TEMP_PRODUCTION' AND b.qty=0 AND b.qty_available=0
        AND proof.debit=(d.batch_no IS NOT NULL) AND (d.batch_no IS NULL OR d.recorded_at<$6)
        AND NOT EXISTS (
          SELECT 1 FROM egg_daily_events e LEFT JOIN egg_daily_commits c ON c.transaction_ref=e.commit_ref
          WHERE e.company_code=b.company_code AND e.warehouse_code=b.warehouse_code AND e.batch_no=b.batch_no
            AND e.kind IN ('BASE','PHYSICAL')
          GROUP BY e.unit HAVING SUM(e.quantity)<>0 OR BOOL_OR(e.kind='PHYSICAL' AND e.quantity<>0
            AND (COALESCE(c.committed_at,e.recorded_at)>=$6 OR (e.commit_ref IS NOT NULL AND c.committed_at IS NULL)))
        )
    ), retired_intakes AS (
      SELECT * FROM verified WHERE (SELECT count(*) FROM verified)=$7
    ), candidates AS (
      ${eggDailyWarehouseCandidates}
    )
    SELECT ARRAY(SELECT batch_no FROM retired_intakes ORDER BY batch_no) AS retired,
      CASE WHEN count(DISTINCT f.farm_code)=1 AND min(f.farm_code)=$3 THEN $3 END AS farm
    FROM candidates c JOIN ${OrgOwnershipService.FARM_TABLE} f ON f.company_code=c.company_code AND f.farm_code=c.farm_code`,
    [company, warehouse, farm, house, JSON.stringify(approved), boundary, approvedCount],
  );
  if (!result.retired.length) return null;
  return { company, warehouse, farm: result.farm, retired: result.retired };
}
