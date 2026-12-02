import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import type { DataScopeContext } from '../org/services/data-scope.service';
import { deriveOrgScope } from './farm.service';
import { feedBusinessDate, readFeedControl, requireFeedWrite, scopedFeedWritable } from './feed-cutover';

export type FeedWarehouseScope = { isGlobal: boolean; allowedWarehouseCodes: string[] };
type Farm = { farm_code: string; farm_name: string; company_code: string; site_code: string; status: string };
type FeedItem = { materialCode: string; unit: string; consumed: number | null; counted: number | null; note: string };

export async function feedFarms(db: EntityManager, scope: DataScopeContext) {
  if (!scope) throw new ForbiddenException('缺少饲料台账的数据范围');
  const target = deriveOrgScope({ dataScope: scope });
  const farms: Farm[] = await db.query(`SELECT farm_code,farm_name,company_code,mapped_site_code AS site_code,status
    FROM brd_farms WHERE NULLIF(company_code,'') IS NOT NULL
      AND ($1 OR company_code=ANY($2::text[]) OR farm_code=ANY($3::text[]) OR mapped_site_code=ANY($4::text[]))
    ORDER BY company_code,farm_code`,
    [target.isGlobal, target.companyCodes ?? [], target.farmCodes ?? [], target.siteCodes ?? []]);
  return farms;
}

async function requireFeedFarm(db: EntityManager, scope: DataScopeContext, farmCode: unknown, companyCode: unknown) {
  const farm = (await feedFarms(db, scope)).find(row => row.farm_code === farmCode && row.company_code === companyCode);
  if (!farm) throw new ForbiddenException('当前权限无法访问该公司和农场的饲料台账');
  return farm;
}

export async function readFeedDay(db: EntityManager, scope: DataScopeContext, input: Record<string, unknown>, warehouses: FeedWarehouseScope, editable = false) {
  const date = feedBusinessDate(input.date);
  const farm = await requireFeedFarm(db, scope, input.farmCode, input.companyCode);
  const [warehouseRows] = warehouses.isGlobal ? [null] : await db.query(
    'SELECT COALESCE(array_agg(warehouse_code), ARRAY[]::text[]) AS codes FROM wms_warehouses WHERE company_code=$1 AND warehouse_code=ANY($2::text[])',
    [farm.company_code, warehouses.allowedWarehouseCodes],
  );
  const effectiveWarehouses = warehouses.isGlobal ? [] : (warehouseRows?.codes ?? []) as string[];
  const hasWarehouseScope = warehouses.isGlobal || effectiveWarehouses.length > 0;
  const params = [farm.company_code, farm.farm_code, date, warehouses.isGlobal, effectiveWarehouses] as const;
  const [header] = await db.query('SELECT version FROM farm_feed_days WHERE company_code=$1 AND farm_code=$2 AND ledger_date=$3', params.slice(0, 3));
  const control = await readFeedControl(db);
  const initialDirectCutover = control?.legacy_retired && control.cutover_day === date &&
    control.farms.some(key => key.companyCode === farm.company_code && key.farmCode === farm.farm_code);
  const usePriorCount = !initialDirectCutover;
  const canWrite = editable && farm.status === 'ACTIVE' && scopedFeedWritable(control, date, farm.company_code, farm.farm_code);
  const [{ unverified }] = await db.query(`SELECT EXISTS (
    SELECT 1 FROM inv_ledger l
    JOIN wms_outbound o ON o.outbound_no=l.ref_no AND o.warehouse_code=l.warehouse_code AND o.company_code=l.company_code
    WHERE l.company_code=$1 AND o.date=$2 AND ($3 OR l.warehouse_code=ANY($4::text[]))
      AND l.change_type='FEED_ISSUE' AND l.business_type='FEED_DISTRIBUTION' AND l.destination_type='HOUSE'
      AND l.qty_change<0 AND o.status='DONE' AND o.type='FEED_DISTRIBUTION'
      AND NULLIF(to_jsonb(o)->>'destination_farm_code','') IS NULL
  ) AS unverified`, [farm.company_code, date, warehouses.isGlobal, effectiveWarehouses]);
  const rows = await db.query(`WITH issues AS (
    SELECT l.material_code,l.unit,SUM(-l.qty_change)::numeric AS issued,
      jsonb_agg(jsonb_build_object('houseCode',l.destination_code,'batchNo',l.batch_no,
        'outboundNo',l.ref_no,'quantity',-l.qty_change) ORDER BY l.id) AS movements
    FROM inv_ledger l
    JOIN wms_outbound o ON o.outbound_no=l.ref_no AND o.warehouse_code=l.warehouse_code AND o.company_code=l.company_code
    WHERE l.company_code=$1 AND l.change_type='FEED_ISSUE' AND l.business_type='FEED_DISTRIBUTION'
      AND l.destination_type='HOUSE' AND l.qty_change<0 AND l.material_code IS NOT NULL AND l.unit IS NOT NULL
      AND o.type='FEED_DISTRIBUTION' AND o.status='DONE' AND o.date=$3
      AND o.destination_type='HOUSE' AND COALESCE(NULLIF(o.destination_house_code,''),o.destination_code)=l.destination_code
      AND to_jsonb(o)->>'destination_farm_code'=$2 AND ($4 OR l.warehouse_code=ANY($5::text[]))
    GROUP BY l.material_code,l.unit
  ), keys AS (
    SELECT material_code,unit FROM mst_materials WHERE material_type='FEED_RAW' AND status='ACTIVE' AND NULLIF(BTRIM(unit),'') IS NOT NULL
    UNION SELECT material_code,unit FROM issues
    UNION SELECT material_code,unit FROM farm_feed_day_items WHERE company_code=$1 AND farm_code=$2 AND (ledger_date=$3::date OR ($7 AND ledger_date=$3::date-1))
  )
  SELECT k.material_code AS "materialCode",COALESCE(m.material_name,k.material_code) AS name,k.unit,
    COALESCE(m.status='ACTIVE' AND m.material_type='FEED_RAW' AND m.unit=k.unit AND NULLIF(BTRIM(m.unit),'') IS NOT NULL,false) AS "canWrite",
    prior.counted AS opening,day.material_code IS NOT NULL AS saved,day.consumed,day.counted,COALESCE(day.note,'') AS note,
    CASE WHEN $4 OR cardinality($5::text[])>0 THEN COALESCE(i.issued, CASE WHEN NOT $6 THEN 0 END) END AS issued,
    COALESCE(i.movements,'[]'::jsonb) AS movements
  FROM keys k
  LEFT JOIN mst_materials m ON m.material_code=k.material_code
  LEFT JOIN issues i ON i.material_code=k.material_code AND i.unit=k.unit
  LEFT JOIN farm_feed_day_items day ON day.material_code=k.material_code AND day.unit=k.unit
    AND day.company_code=$1 AND day.farm_code=$2 AND day.ledger_date=$3::date
  LEFT JOIN farm_feed_day_items prior ON prior.material_code=k.material_code AND prior.unit=k.unit
    AND prior.company_code=$1 AND prior.farm_code=$2 AND $7 AND prior.ledger_date=$3::date-1
  ORDER BY name,k.unit,k.material_code`, [...params, unverified, usePriorCount]);
  return {
    ...farm, date, version: header?.version ?? 0, rows, canWrite,
    readOnlyReason: canWrite ? null : '所选场站、日期或当前权限仅供核对',
    issueCoverage: !hasWarehouseScope ? 'NONE' : unverified ? 'UNVERIFIED' : 'VERIFIED',
    warehouseCoverage: warehouses.isGlobal ? 'ALL' : hasWarehouseScope ? 'AUTHORIZED' : 'NONE',
  };
}

export async function writeFeedDay(db: EntityManager, scope: DataScopeContext, input: Record<string, unknown>, operator: string, warehouses: FeedWarehouseScope) {
  const date = feedBusinessDate(input.date);
  const version = input.version;
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0 ||
      !Array.isArray(input.items) || input.items.length > 300 || !input.items.length) {
    throw new BadRequestException('饲料台账版本或明细无效，请刷新');
  }
  const quantity = (value: unknown, line: number) => {
    if (value == null) return null;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 ||
      value >= 100000000000 || !/^\d+(\.\d{1,3})?$/.test(String(value))) {
      throw new BadRequestException('第 ' + line + ' 行数量无效，请填非负数，最多三位小数');
    }
    return value;
  };
  const items: FeedItem[] = input.items.map((row, index) => {
    if (!row || typeof row.materialCode !== 'string' || !row.materialCode ||
        typeof row.unit !== 'string' || !row.unit || typeof row.note !== 'string' || row.note.length > 200) {
      throw new BadRequestException('第 ' + (index + 1) + ' 行物料、计量单位或备注无效');
    }
    return { materialCode: row.materialCode, unit: row.unit,
      consumed: quantity(row.consumed, index + 1), counted: quantity(row.counted, index + 1), note: row.note };
  });
  if (new Set(items.map(item => JSON.stringify([item.materialCode, item.unit]))).size !== items.length) {
    throw new BadRequestException('物料与计量单位组合重复');
  }
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (reason.length > 500) throw new BadRequestException('更正原因不能超过 500 字');
  return db.transaction(async tx => {
    if (typeof input.companyCode !== 'string' || typeof input.farmCode !== 'string') {
      throw new BadRequestException('须选择公司和农场');
    }
    await requireFeedWrite(tx, date, { companyCode: input.companyCode, farmCode: input.farmCode });
    const farm = await requireFeedFarm(tx, scope, input.farmCode, input.companyCode);
    const [lockedFarm] = await tx.query('SELECT status FROM brd_farms WHERE company_code=$1 AND farm_code=$2 FOR SHARE',
      [farm.company_code, farm.farm_code]);
    if (lockedFarm?.status !== 'ACTIVE') throw new ForbiddenException('停用农场只能查询饲料台账');
    const key = [farm.company_code, farm.farm_code, date];
    await tx.query(`INSERT INTO farm_feed_days(company_code,farm_code,ledger_date,operator) VALUES($1,$2,$3,$4)
      ON CONFLICT DO NOTHING`, [...key, operator]);
    const [current] = await tx.query('SELECT version FROM farm_feed_days WHERE company_code=$1 AND farm_code=$2 AND ledger_date=$3 FOR UPDATE', key);
    if (current.version !== version) {
      throw new ConflictException({ code: 'FEED_LEDGER_VERSION_CHANGED', currentVersion: current.version, message: '同一场日台账已更新，请核对当前版本后再保存' });
    }
    const beforeItems = await tx.query(`SELECT d.material_code AS "materialCode",d.unit,d.consumed,d.counted,d.note
      FROM farm_feed_day_items d JOIN jsonb_to_recordset($4::jsonb) AS k("materialCode" text,unit text)
        ON d.material_code=k."materialCode" AND d.unit=k.unit
      WHERE d.company_code=$1 AND d.farm_code=$2 AND d.ledger_date=$3
      ORDER BY d.material_code,d.unit`, [...key, JSON.stringify(items)]);
    if (beforeItems.length && !reason) throw new BadRequestException('修改已登记的饲料账须填写更正原因');
    const orderedItems = [...items].sort((a,b) => a.materialCode.localeCompare(b.materialCode) || a.unit.localeCompare(b.unit));
    for (const item of orderedItems) {
      const [material] = await tx.query(`SELECT material_code FROM mst_materials
        WHERE material_code=$1 AND material_type='FEED_RAW' AND unit=$2 AND NULLIF(BTRIM(unit),'') IS NOT NULL AND status='ACTIVE' FOR SHARE`, [item.materialCode, item.unit]);
      if (!material) throw new BadRequestException('物料或单位已变化，请核对后保存：' + item.materialCode);
      await tx.query(`INSERT INTO farm_feed_day_items(company_code,farm_code,ledger_date,material_code,unit,consumed,counted,note)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)
        ON CONFLICT (company_code,farm_code,ledger_date,material_code,unit)
        DO UPDATE SET consumed=EXCLUDED.consumed,counted=EXCLUDED.counted,note=EXCLUDED.note`,
        [...key, item.materialCode, item.unit, item.consumed, item.counted, item.note]);
    }
    await tx.query('UPDATE farm_feed_days SET version=version+1,operator=$4 WHERE company_code=$1 AND farm_code=$2 AND ledger_date=$3', [...key, operator]);
    await tx.query(`INSERT INTO farm_feed_day_audit(company_code,farm_code,ledger_date,version,operator,reason,before_items,after_items)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [...key, version + 1, operator, reason, JSON.stringify(beforeItems), JSON.stringify(orderedItems)]);
    return readFeedDay(tx, scope, input, warehouses, true);
  });
}
