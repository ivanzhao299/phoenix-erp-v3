import { BadRequestException, ConflictException } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { FLOCK_TRANSFER_SOURCE } from './flock-transfer-source';

export type CloseHouse = { house_code: string; company_code: string; farm_code: string; site_code: string };
export type ClosePosition = CloseHouse & {
  occupancy_id: string | null; began_on: string | null; baseline_on: string; last_business_date: string;
  closed_on: string | null; quantity: number; version: number; flock_matches: boolean; active_house: boolean;
};

// Both inbox and preview use the same current position as the transaction. An old stay
// at the same house cannot establish current occupancy, even on its original business date.
export const closePositionSql = `SELECT b.flock_no,b.house_code,b.company_code,b.farm_code,b.site_code,
  b.quantity,b.version,b.closed_on::text,b.baseline_on::text,b.last_business_date::text,
  CASE WHEN opened.id IS NOT NULL AND state.state='OCCUPIED' THEN o.id END AS occupancy_id,o.began_on::text,
  h.status='ACTIVE' AND f.status='ACTIVE' AS active_house,
  x.flock_no IS NOT NULL AS flock_matches
  FROM brd_flock_balances b ${FLOCK_TRANSFER_SOURCE}
  LEFT JOIN brd_flock_house_states state ON state.house_code=b.house_code
  LEFT JOIN brd_houses h ON h.house_code=b.house_code AND h.farm_code=b.farm_code
  LEFT JOIN brd_farms f ON f.farm_code=h.farm_code AND f.company_code=b.company_code AND COALESCE(f.mapped_site_code,'')=b.site_code
  LEFT JOIN brd_flocks x ON x.flock_no=b.flock_no AND x.house_code=b.house_code AND x.farm_code=b.farm_code
    AND x.company_code=b.company_code AND COALESCE(x.site_code,'')=b.site_code
    AND x.status IN ('ACTIVE','GROWING','LAYING','PEAK','DECLINING')`;

const messages = {
  FLOCK_BASELINE_REQUIRED: '缺少已批准的鸡群余额基线',
  FLOCK_OWNERSHIP_CHANGED: '鸡群当前归属或身份已变，请核对档案',
  FLOCK_ALREADY_CLOSED: '鸡群已关闭',
  FLOCK_INACTIVE_HOUSE: '鸡舍或农场未启用',
  FLOCK_OCCUPANCY_REQUIRED: '请核对当前有效占栏及业务日期',
  FLOCK_CLOSE_BEFORE_BASELINE: '关闭日不能早于批准基线',
  FLOCK_CLOSE_BEFORE_LAST_EVENT: '关闭日不能早于最近存栏业务日',
  FLOCK_STALE_BALANCE: '存栏版本冲突，请刷新后重新制单',
  FLOCK_CLOSE_NONZERO_BALANCE: '存栏未归零，不能关闭',
  FLOCK_HOUSE_VACATED_UNCONFIRMED: '请签认鸡舍已实际腾空',
  FLOCK_CLOSE_PERIOD_AUTH_REQUIRED: '跨月关群须先过账绑定本单及关闭日的历史期间授权',
  FLOCK_FUTURE_DATE: '未来日期只能计划，不能过账',
} as const;

export function rejectClose(code: keyof typeof messages): never {
  const ErrorType = code === 'FLOCK_STALE_BALANCE' || code === 'FLOCK_OWNERSHIP_CHANGED' ? ConflictException : BadRequestException;
  throw new ErrorType({code, message:messages[code]});
}

export function closeIdentityBlocker(position: ClosePosition | null, house: CloseHouse, occupancyId?: unknown) {
  if (!position) return 'FLOCK_BASELINE_REQUIRED';
  if (position.house_code !== house.house_code || position.company_code !== house.company_code
    || position.farm_code !== house.farm_code || position.site_code !== house.site_code) return 'FLOCK_OWNERSHIP_CHANGED';
  if (position.closed_on) return 'FLOCK_ALREADY_CLOSED';
  if (!position.flock_matches) return 'FLOCK_OWNERSHIP_CHANGED';
  if (!position.active_house) return 'FLOCK_INACTIVE_HOUSE';
  if (!position.occupancy_id || (occupancyId !== undefined && occupancyId !== position.occupancy_id)) return 'FLOCK_OCCUPANCY_REQUIRED';
}

export function closeBalanceBlocker(position: ClosePosition, day: string, intent?: Record<string, unknown>) {
  if (intent && intent.expectedVersion !== position.version) return 'FLOCK_STALE_BALANCE';
  if (day < position.baseline_on) return 'FLOCK_CLOSE_BEFORE_BASELINE';
  if (!position.began_on || day < position.began_on) return 'FLOCK_OCCUPANCY_REQUIRED';
  if (day < position.last_business_date) return 'FLOCK_CLOSE_BEFORE_LAST_EVENT';
  if (position.quantity !== 0) return 'FLOCK_CLOSE_NONZERO_BALANCE';
  if (intent && intent.houseVacatedConfirmed !== true) return 'FLOCK_HOUSE_VACATED_UNCONFIRMED';
}

// Called after the house advisory lock and balance row lock have been acquired.
export async function checkLockedClose(m: EntityManager, flock: string, house: CloseHouse, day: string, intent: Record<string, unknown>, occupancyId?: unknown) {
  await m.query('SELECT flock_no FROM brd_flocks WHERE flock_no=$1 FOR SHARE',[flock]);
  const [position] = await m.query(`SELECT * FROM (${closePositionSql}) p WHERE p.flock_no=$1`,[flock]) as ClosePosition[];
  const identity = closeIdentityBlocker(position,house,occupancyId);
  if (identity) rejectClose(identity);
  // Only a new intent has no bound occupancy. Transitions operate on the immutable original.
  if (occupancyId === undefined) {
    const duplicate = await unfinishedClose(m,flock);
    if (duplicate) {
      const visible = duplicate.company_code === house.company_code && duplicate.farm_code === house.farm_code
        && duplicate.site_code === house.site_code && duplicate.house_code === house.house_code;
      throw new ConflictException({code:'FLOCK_CLOSE_DUPLICATE',message:'该群已有未完成的关群单',
        ...(visible ? {existingDocumentId:duplicate.id} : {})});
    }
  }
  const balance = closeBalanceBlocker(position,day,intent);
  if (balance) rejectClose(balance);
  return position.occupancy_id!;
}

export async function unfinishedClose(m: EntityManager, flock: string) {
  const [row] = await m.query(`SELECT id,company_code,farm_code,site_code,house_code FROM brd_flock_documents
    WHERE kind='CLOSE' AND flock_no=$1 AND status IN ('DRAFT','SUBMITTED','APPROVED') LIMIT 1`,[flock]) as (CloseHouse & {id:string})[];
  return row;
}

export async function closePeriodBlocker(m: EntityManager, day: string, today: string, documentId: string | null) {
  if (day > today) return 'FLOCK_FUTURE_DATE';
  if (day.slice(0,7) >= today.slice(0,7)) return;
  if (documentId) {
    const [authorization] = await m.query(`SELECT 1 FROM brd_flock_documents d JOIN brd_flock_documents a
      ON a.kind='HISTORY_AUTH' AND a.status='POSTED' AND a.company_code=d.company_code AND a.farm_code=d.farm_code
      AND a.site_code=d.site_code AND a.flock_no=d.flock_no AND a.house_code=d.house_code
      AND a.payload->>'authorizedCloseDocumentId'=d.id AND a.payload->>'authorizedSourceKey'=d.source_key
      AND a.payload->>'periodFrom'=d.business_date::text AND a.payload->>'periodTo'=d.business_date::text
      AND (NULLIF(d.payload->>'periodApprovalRef','') IS NULL OR a.id=d.payload->>'periodApprovalRef')
      WHERE d.id=$1 AND d.kind='CLOSE' LIMIT 1`, [documentId]);
    if (authorization) return;
  }
  return 'FLOCK_CLOSE_PERIOD_AUTH_REQUIRED';
}
