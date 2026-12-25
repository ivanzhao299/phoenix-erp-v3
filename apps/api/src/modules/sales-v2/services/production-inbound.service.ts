import { checkReservedHouse } from '../../wms/first-site-policy';
import { claimInitialEggInventoryRoute } from './initial-egg-inventory-route';
import { normalizeGradeQuantityMap } from '../../farm/daily-report-grades';
import { SkuPolicy } from '../../product-master/services/sku-policy';
import { SkuAvailabilityService, SkuResolveResult } from '../../product-master/services/sku-availability.service';
import { Injectable, Logger, ForbiddenException, BadRequestException, ConflictException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import { ClsService } from 'nestjs-cls';
import { EggInventoryService, assertEggDate, GradeStockStatus } from './egg-inventory.service';
import { InventorySourceModeService } from './inventory-source-mode.service';
import { INV_LEDGER_CHANGE_TYPE } from '../../wms/inv-ledger-change-types';
import { readTempProductionReversalState, TEMP_PRODUCTION_REVERSAL_CASE } from '../../wms/temp-production-reversal';
import { DataScopeContext } from '../../org/services/data-scope.service';
import { OrgOwnershipService } from '../../org/services/org-ownership.service';

type MasterContext = {
  companyCode: string;
  farmCode?: string;
  siteCode?: string;
  warehouseCode: string;
  locationCode: string;
};

export type GradeQuantityMap = Record<string, number>;

class SkuReadinessException extends BadRequestException {
  constructor(message: string, details: { companyCode: string; sourceProfileCode: string; items: Array<{ gradeCode: string; specCode: string; reason: string }> }) {
    super(message);
    (this as any).response = { statusCode: 400, code: 'SKU_NOT_READY', message, details };
  }
}

export function sumGradeQuantityMaps(rows: Array<{ eggs_by_grade?: unknown }>): GradeQuantityMap {
  const result: GradeQuantityMap = Object.create(null);
  for (const row of rows) {
    for (const [grade, qty] of Object.entries(normalizeGradeQuantityMap(row.eggs_by_grade))) {
      result[grade] = (result[grade] ?? 0) + qty;
    }
  }
  return result;
}

export function findDailyInboundOverages(
  expected: GradeQuantityMap,
  alreadyInbound: GradeQuantityMap,
  requested: Array<{ grade: string; qty: number }>,
): Array<{ grade: string; requested: number; remaining: number }> {
  const requestedByGrade: GradeQuantityMap = {};
  for (const item of requested) requestedByGrade[item.grade] = (requestedByGrade[item.grade] ?? 0) + item.qty;
  return Object.entries(requestedByGrade)
    .map(([grade, qty]) => ({ grade, requested: qty, remaining: Math.max(0, (expected[grade] ?? 0) - (alreadyInbound[grade] ?? 0)) }))
    .filter(row => row.requested > row.remaining);
}

/**
 * ProductionInboundService — 库存来源模式治理 Phase P1A · 临时生产入库
 * ════════════════════════════════════════════════════════════════════════
 * 依据：docs/production-inventory-source-mode-phase-p1a.md（第二步）
 *
 * 过渡方案：包装模块成熟前，允许手机端/电脑端录入日产蛋，直接形成销售库存。
 * 关键约束：
 *   · 不允许继续写 EGG-STOCK-*（已冻结的旧旁路命名）。
 *   · 必须统一写 Sales V2 库存体系：EGG-YYYYMMDD-NNNNN + grade_code_std + spec + expire_date，
 *     写 inv_ledger change_type='TEMP_PRODUCTION_INBOUND'，自动进入 FIFO。
 *   · 互斥：仅当来源模式 = TEMP_PRODUCTION_INBOUND 时允许；PACKAGING_INBOUND 模式下禁止。
 */
@Injectable()
export class ProductionInboundService {
  private readonly logger = new Logger(ProductionInboundService.name);

  constructor(
    @InjectDataSource() private readonly ds: DataSource,
    private readonly cls: ClsService,
    private readonly eggInv: EggInventoryService,
    private readonly modeSvc: InventorySourceModeService,
    private readonly ownership: OrgOwnershipService,
    private readonly skuAvailability: SkuAvailabilityService,
  ) {}

  private get operator(): string {
    try { return (this.cls.get('user') as any)?.username ?? 'production'; } catch { return 'production'; }
  }

  private assertScope(companyCode: string, warehouseCode?: string): void {
    const scope = this.cls.get('dataScope') as DataScopeContext | undefined;
    if (!scope || scope.isGlobal) return;
    if (!scope.allowedCompanyCodes.includes(companyCode)) {
      throw new ForbiddenException(`无权向公司 ${companyCode} 入库`);
    }
    if (warehouseCode && !scope.allowedWarehouseCodes.includes(warehouseCode)) {
      throw new ForbiddenException(`无权向仓库 ${warehouseCode} 入库`);
    }
  }

  private async resolveCompanyAndSite(dto: { companyCode?: string; siteCode?: string; houseCode?: string }, mgr?: EntityManager) {
    const db=mgr ?? this.ds; const ownership=mgr?new OrgOwnershipService(mgr):this.ownership;
    let house: { farmCode: string; companyCode: string; siteCode?: string } | undefined;
    if (dto.houseCode) {
      house = await ownership.resolveHouse(dto.houseCode);
    }

    // 选择鸡舍后，以 house→farm 的权威归属覆盖请求值，禁止前端把鸡舍绑到另一公司/SITE。
    let companyCode = house?.companyCode?.trim()
      || dto.companyCode?.trim();
    const siteCode = house?.siteCode?.trim()
      || dto.siteCode?.trim();
    if (!companyCode && siteCode) {
      const rows = await db.query(
        `SELECT DISTINCT NULLIF(f.company_code, '') AS company_code
           FROM brd_houses h
           ${OrgOwnershipService.ACTIVE_FARM_JOIN}
          WHERE ${OrgOwnershipService.FARM_SITE_SQL} = $1
            AND h.status = 'ACTIVE'
            AND NULLIF(f.company_code, '') IS NOT NULL`,
        [siteCode],
      );
      if (rows.length === 1) companyCode = rows[0].company_code;
      else if (rows.length > 1) throw new BadRequestException(`场站 ${siteCode} 关联多个公司，请显式选择公司`);
    }
    if (!companyCode) {
      if (dto.houseCode) {
        const farmHint = house?.farmCode
          ? `；关联农场 ${house.farmCode} 也未提供 ACTIVE 公司归属`
          : '；该鸡舍未关联 ACTIVE 农场';
        throw new BadRequestException(
          `鸡舍 ${dto.houseCode} 缺少公司归属${farmHint}。请到「主数据中心 → 鸡舍」补齐农场/公司归属后重试`,
        );
      }
      throw new BadRequestException('无法解析真实公司：请显式选择公司/场站，或选择已维护归属的 ACTIVE 鸡舍');
    }
    const activeCompany = await db.query(
      `SELECT 1 FROM sys_organizations
        WHERE org_type = 'COMPANY' AND status = 'ACTIVE'
          AND COALESCE(company_code, org_code) = $1 LIMIT 1`,
      [companyCode],
    );
    if (!activeCompany.length) throw new BadRequestException(`公司 ${companyCode} 不存在或已停用`);
    this.assertScope(companyCode);
    return { companyCode, siteCode, farmCode: house?.farmCode };
  }

  private async resolveWarehouse(companyCode: string, siteCode?: string, explicit?: string, mgr?: EntityManager): Promise<string> {
    const db=mgr ?? this.ds; const ownership=mgr?new OrgOwnershipService(mgr):this.ownership;
    const params: unknown[] = [companyCode];
    let sql = `SELECT warehouse_code FROM wms_warehouses
      WHERE company_code = $1 AND status = 'ACTIVE' AND type = 'EGG_FARM'
        AND domain = 'OPERATIONAL'`;
    if (explicit) { params.push(explicit); sql += ` AND warehouse_code = $2`; }
    else if (siteCode) { params.push(siteCode); sql += ` AND (site_code = $2 OR site_code IS NULL)`; }
    sql += ` ORDER BY warehouse_code`;
    const rows = await db.query(sql, params);
    if (explicit && rows.length === 0) throw new BadRequestException(`仓库 ${explicit} 不属于公司 ${companyCode} 或未启用`);
    if (!explicit && rows.length === 0) throw new BadRequestException(`公司 ${companyCode} 没有可用的 ACTIVE 仓库，请先维护仓库主数据`);
    if (!explicit && rows.length > 1) {
      throw new BadRequestException(`公司 ${companyCode} 存在多个 ACTIVE 仓库（${rows.map((r: any) => r.warehouse_code).join('、')}），请选择入库仓库`);
    }
    const warehouseCode = rows[0].warehouse_code;
    const warehouse = await ownership.resolveWarehouse(warehouseCode);
    if (warehouse.companyCode !== companyCode) {
      throw new BadRequestException(`仓库 ${warehouseCode} 不属于公司 ${companyCode}`);
    }
    this.assertScope(companyCode, warehouseCode);
    return warehouseCode;
  }

  private async resolveLocation(warehouseCode: string, explicit?: string, mgr?: EntityManager): Promise<string> {
    const db=mgr ?? this.ds;
    const rows = await db.query(
      `SELECT location_code FROM wms_locations
        WHERE warehouse_code = $1 AND status IN ('ACTIVE', 'NORMAL')
          ${explicit ? 'AND location_code = $2' : ''}
        ORDER BY location_code`,
      explicit ? [warehouseCode, explicit] : [warehouseCode],
    );
    if (explicit && rows.length === 0) throw new BadRequestException(`库位 ${explicit} 不属于仓库 ${warehouseCode} 或未启用`);
    if (!explicit && rows.length === 0) throw new BadRequestException(`仓库 ${warehouseCode} 没有 ACTIVE 库位，请先维护入库库位`);
    if (!explicit && rows.length > 1) {
      throw new BadRequestException(`仓库 ${warehouseCode} 存在多个 ACTIVE 库位，请选择入库库位`);
    }
    return rows[0].location_code;
  }

  private temporaryHouseContext(houseCode: string) {
    const scope = this.cls.get('dataScope') as DataScopeContext | undefined;
    if (!scope || typeof scope.isGlobal !== 'boolean' ||
        (!scope.isGlobal && (!Array.isArray(scope.allowedCompanyCodes) || !Array.isArray(scope.allowedWarehouseCodes)))) {
      throw new ForbiddenException('缺少有效数据范围');
    }
    if (typeof houseCode !== 'string' || !houseCode.trim() || houseCode !== houseCode.trim() || houseCode.length > 100) {
      throw new BadRequestException('鸡舍编码无效');
    }
    return this.resolveCompanyAndSite({ houseCode });
  }

  private async describeSourceMode(houseCode: string, owner: { companyCode: string; siteCode?: string; farmCode?: string }) {
    const { companyCode, siteCode, farmCode } = owner;
    const mode = await this.modeSvc.resolveModeConfig({ siteCode: farmCode ?? siteCode, companyCode }, undefined, { failClosed: true });
    return {
      companyCode, siteCode: siteCode ?? null, farmCode: farmCode ?? null, houseCode, mode: mode.mode,
      modeScope: { level: mode.scopeLevel, code: mode.scopeCode },
    };
  }

  async effectiveSourceMode(houseCode: string) {
    const owner = await this.temporaryHouseContext(houseCode);
    const scope = this.cls.get('dataScope') as DataScopeContext;
    if (!scope.isGlobal && !scope.allowedBreedingCompanyCodes?.includes(owner.companyCode) &&
        !(owner.farmCode && scope.allowedBreedingFarmCodes?.includes(owner.farmCode)) &&
        !(owner.siteCode && scope.allowedBreedingSiteCodes?.includes(owner.siteCode))) {
      throw new ForbiddenException('鸡舍超出当前库存来源查询范围');
    }
    return this.describeSourceMode(houseCode, owner);
  }

  private originalTemporaryRows(manager: Pick<EntityManager, 'query'>, source: {
    companyCode: string; eggDate: string; collectionRef: string | null; houseCode?: string;
  }, lock: boolean) {
    return manager.query(`SELECT ib.batch_no, ib.quality_grade, ib.qty, ib.product_code, ib.sku_code, ib.spec_code,
        ib.variety_code, ib.status, ib.egg_date::text AS egg_date, ib.collection_batch_ref,
        ib.warehouse_code, ib.location_code,
        (SELECT CASE WHEN count(*)=1 THEN min(l.qty_change) END
           FROM inv_ledger l
          WHERE l.batch_no=ib.batch_no AND l.change_type='TEMP_PRODUCTION_INBOUND' AND l.ref_no=ib.source_no
            AND l.company_code=ib.company_code AND l.warehouse_code=ib.warehouse_code
            AND l.location_code=ib.location_code AND l.log_date=ib.egg_date AND l.qty_change>0) AS original_qty
      FROM inv_batches ib
      WHERE ib.company_code=$1 AND ib.source_type='TEMP_PRODUCTION' AND ib.egg_date=$2
        AND (ib.collection_batch_ref IS NOT DISTINCT FROM $3
          OR ($4::text IS NOT NULL AND ib.source_no='TEMP-' || $2::date::text || '-' || $4))
      ORDER BY ib.batch_no ${lock ? 'FOR UPDATE OF ib' : ''}`,
      [source.companyCode, source.eggDate, source.collectionRef, source.houseCode ?? null]);
  }

  async temporaryAvailability(houseCode: string, eggDate?: string) {
    const owner = await this.temporaryHouseContext(houseCode);
    const [mode, scopes] = await Promise.all([
      this.describeSourceMode(houseCode, owner),
      this.ds.query(`SELECT state,first_production_date::text AS "firstProductionDate"
        FROM production_cutover_scopes
        WHERE company_code=$1 AND house_code=$2 AND state<>'DRAFT'`, [owner.companyCode, houseCode]),
    ]);
    const availability = { ...mode, state: scopes[0]?.state ?? 'OFF', firstProductionDate: scopes[0]?.firstProductionDate ?? null };
    if (eggDate === undefined) return availability;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(eggDate) || !Number.isFinite(Date.parse(eggDate))
      || new Date(eggDate).toISOString().slice(0, 10) !== eggDate) {
      throw new BadRequestException('生产日期无效');
    }
    const rows = await this.originalTemporaryRows(this.ds, {
      companyCode: owner.companyCode, collectionRef: 'HOUSE-' + houseCode, eggDate, houseCode,
    }, false);
    for (const row of rows) this.assertScope(owner.companyCode, row.warehouse_code);
    return { ...availability, priorInbound: rows.map((row: any) => ({
      batchNo: row.batch_no, warehouseCode: row.warehouse_code, locationCode: row.location_code,
      originalQty: Number.isSafeInteger(Number(row.original_qty)) && Number(row.original_qty) > 0
        && row.collection_batch_ref === 'HOUSE-' + houseCode ? Number(row.original_qty) : null,
      currentQty: Number(row.qty),
    })) };
  }

  async temporaryLocations(houseCode: string, warehouseCode: string) {
    if (typeof warehouseCode !== 'string' || !warehouseCode.trim() || warehouseCode !== warehouseCode.trim() || warehouseCode.length > 100) {
      throw new BadRequestException('仓库编码无效');
    }
    const { companyCode, siteCode } = await this.temporaryHouseContext(houseCode);
    const authorizedWarehouse = await this.resolveWarehouse(companyCode, siteCode, warehouseCode);
    return this.ds.query(`SELECT location_code,warehouse_code,status,to_jsonb(l)->>'location_name' AS location_name
      FROM wms_locations l WHERE warehouse_code=$1 AND status IN ('ACTIVE','NORMAL')
      ORDER BY location_code LIMIT 500`, [authorizedWarehouse]);
  }

  async resolveMasterContext(dto: {
    companyCode?: string; siteCode?: string; houseCode?: string; warehouseCode?: string; locationCode?: string;
  }, mgr?: EntityManager): Promise<MasterContext> {
    const { companyCode, siteCode, farmCode } = await this.resolveCompanyAndSite(dto,mgr);
    const warehouseCode = await this.resolveWarehouse(companyCode, siteCode, dto.warehouseCode?.trim(),mgr);
    const locationCode = await this.resolveLocation(warehouseCode, dto.locationCode?.trim(),mgr);
    return { companyCode, siteCode, farmCode, warehouseCode, locationCode };
  }

  /**
   * When a daily report already contains grade quantities, production inbound
   * is a posting of that report, not a free-form second source of truth.
   * Enforce the remaining per-grade allowance inside the same transaction as
   * the idempotency check so retries and concurrent posts cannot overstate stock.
   * Every TEMP_PRODUCTION batch for the daily dimension counts against the
   * allowance, whatever source key created it — the caller's own key included,
   * because the replay check above has already short-circuited exact repeats.
   */
  private async assertDailyReportCapacity(
    mgr: { query: (sql: string, params?: unknown[]) => Promise<any[]> },
    dto: { eggDate: string; houseCode?: string },
    companyCode: string,
    items: Array<{ grade: string; qty: number }>,
    collectionRef: string | null,
  ): Promise<void> {
    if (!dto.houseCode || !collectionRef) return;
    const table = (await mgr.query(`SELECT to_regclass('brd_daily_logs') AS table_name`)) ?? [];
    if (!table[0]?.table_name) return;

    const reports = await mgr.query(
      `SELECT eggs_by_grade, eggs_produced, company_code, shift,
              to_jsonb(d)->>'production_input_kind' AS production_input_kind,
              to_jsonb(d)->>'dirty_eggs' AS dirty_eggs, to_jsonb(d)->>'broken_eggs' AS broken_eggs
         FROM brd_daily_logs d
        WHERE log_date = $1 AND house_code = $2`,
      [dto.eggDate, dto.houseCode],
    );
    if (reports.length > 1 && reports.some((r: {shift?: string}) => ['DAILY', 'ALL'].includes(r.shift?.trim().toUpperCase() ?? ''))) {
      throw new BadRequestException('同舍日的全天日报与其他日报重复覆盖，请先核对来源');
    }
    if (reports.some(r => {
      const hasSummaryQuantity = Number(r.eggs_produced) > 0 || (r.production_input_kind === 'LEGACY_MOBILE_SUMMARY'
        && (Number(r.dirty_eggs) > 0 || Number(r.broken_eggs) > 0));
      return (r.company_code && r.company_code !== companyCode)
        || (hasSummaryQuantity && !Object.values(normalizeGradeQuantityMap(r.eggs_by_grade)).some(qty => qty > 0));
    })) {
      throw new BadRequestException('日报归属或分级数量未核实，请核对后再入库');
    }
    const expected = sumGradeQuantityMaps(reports);
    // A legacy house without reports still accepts its established manual entry.
    // Once a report exists, missing detail cannot supply a positive grade allowance.
    if (!reports.length) return;

    const postedRows = await mgr.query(
      `SELECT COALESCE(grade_code_std, quality_grade) AS grade,
              COALESCE(SUM(qty), 0)::numeric AS qty
         FROM inv_batches
        WHERE source_type = 'TEMP_PRODUCTION'
          AND egg_date = $1
          AND collection_batch_ref = $2 AND company_code = $3
        GROUP BY COALESCE(grade_code_std, quality_grade)`,
      [dto.eggDate, collectionRef, companyCode],
    );
    const alreadyInbound: GradeQuantityMap = {};
    for (const row of postedRows) {
      const grade = String(row.grade ?? '').trim();
      const qty = Math.max(0, Math.round(Number(row.qty) || 0));
      if (grade && qty > 0) alreadyInbound[grade] = (alreadyInbound[grade] ?? 0) + qty;
    }

    const overages = findDailyInboundOverages(expected, alreadyInbound, items);
    if (overages.length > 0) {
      const detail = overages.map(row => `${row.grade}: 请求 ${row.requested}，剩余 ${row.remaining}`).join('；');
      throw new BadRequestException(`日产蛋分级入库超过日报剩余额度（${detail}）。请先核对日报或已入库记录后重试`);
    }
  }

  /**
   * 录入日产蛋 → 直接形成销售库存（仅 TEMP_PRODUCTION_INBOUND 模式）
   */
  async recordProductionInbound(dto: {
    companyCode?: string;
    siteCode?:    string;   // 场站（用于模式解析与追溯）
    houseCode?:   string;   // 鸡舍（追溯）
    warehouseCode?: string;
    locationCode?: string;
    eggDate:      string;   // YYYY-MM-DD
    items:        Array<{ grade: string; qty: number; spec?: string }>;
    operator?:    string;
    remark?:      string;
    idempotencyKey?: string;
  }): Promise<{
    mode: string;
    companyCode: string;
    siteCode?: string;
    warehouseCode: string;
    locationCode: string;
    eggDate: string;
    batches: Array<{ batchNo: string; grade: string; qty: number; productCode: string; varietyCode: string | null; status: GradeStockStatus }>;
    totalInbound: number;
    idempotent: boolean;
  }> {
    assertEggDate(dto.eggDate);
    if (dto.idempotencyKey !== undefined && (typeof dto.idempotencyKey !== 'string' || dto.idempotencyKey.trim().length > 64)) {
      throw new BadRequestException('idempotencyKey 必须为不超过 64 字符的字符串');
    }
    // Bind the caller key to this posting's date before any master-data work.
    const clientKeyEarly = dto.idempotencyKey?.trim();
    if (clientKeyEarly && !clientKeyEarly.startsWith(`DAILY-${dto.eggDate}-`)) {
      throw new BadRequestException('idempotencyKey 必须形如 DAILY-<蛋日期>-<鸡舍> 且与本次入库日报一致');
    }
    dto = { ...dto, houseCode: dto.houseCode?.trim() || undefined };
    if (!Array.isArray(dto.items) || dto.items.length === 0) throw new BadRequestException('items 不能为空');
    const normalizedItems = dto.items.map(item => ({
      spec: item.spec?.trim() || 'LOOSE', grade: String(item.grade || '').trim(),
      qty: typeof item.qty === 'string' && /^\d+$/.test(item.qty) ? Number(item.qty) : item.qty,
    }));
    if (normalizedItems.some(item => !Number.isSafeInteger(item.qty) || item.qty < 0)) {
      throw new BadRequestException('入库数量必须为非负整数');
    }
    // A daily report may contain the same grade in both shifts. Inventory is
    // keyed by the daily source document, so merge those lines before writing;
    // otherwise a unique source index cannot protect the document atomically.
    const itemMap = new Map<string, { grade: string; qty: number; spec: string }>();
    for (const item of normalizedItems) {
      if (!item.qty) continue;
      const key = `${item.grade}\u0000${item.spec}`;
      const current = itemMap.get(key);
      itemMap.set(key, current ? { ...current, qty: current.qty + item.qty } : item);
    }
    const effectiveItems = [...itemMap.values()];
    if (effectiveItems.length === 0) throw new BadRequestException('至少需要一个数量大于 0 的蛋品档位');

    const houseCode = dto.houseCode;
    if (!houseCode) throw new BadRequestException('临时产蛋入库须指定唯一舍日来源');
    const context = await this.resolveMasterContext(dto);
    const { companyCode, farmCode, siteCode, warehouseCode, locationCode } = context;

    const collectionRef = dto.houseCode ? `HOUSE-${dto.houseCode}` : (siteCode ? `SITE-${siteCode}` : null);
    const batches: Array<{ batchNo: string; grade: string; qty: number; productCode: string; varietyCode: string | null; status: GradeStockStatus }> = [];

    // Idempotency keys are a daily-report identity, not a free client choice:
    // the date binding was validated up front; an omitted key is derived from
    // the same daily dimension the lock uses.
    const clientKey = dto.idempotencyKey?.trim();
    const sourceNo = (clientKey || `DAILY-${dto.eggDate}-${dto.houseCode ?? siteCode ?? companyCode}`.slice(0, 64)).slice(0, 64);
    // One daily report (company + date + house/site) is one serialization
    // domain: callers holding different keys must not read the same remaining
    // allowance concurrently, so the lock covers the whole daily document.
    const dailyScopeLock = `${companyCode}|TEMP_PRODUCTION_DAILY|${dto.eggDate}|${collectionRef ?? siteCode ?? companyCode}`;
    let idempotent = false;
    const run = async (mgr: any) => {
      if (dto.houseCode) await mgr.query("SELECT pg_advisory_xact_lock(hashtext('phoenix:daily-house'),hashtext($1))",[dto.houseCode]);
      if (dto.houseCode) {
        await checkReservedHouse(mgr, dto.houseCode, 'legacy');
        const [schema]=await mgr.query("SELECT to_regclass('production_cutover_scopes') AS scopes");
        if (schema?.scopes && (await mgr.query(`SELECT id FROM production_cutover_scopes
          WHERE company_code=$1 AND house_code=$2 AND state<>'DRAFT' FOR SHARE`,[companyCode,dto.houseCode])).length) {
          throw new ConflictException('测试期旧入口已封闭，请按实物交接新建正式分次入库单，旧回执请查历史视图');
        }
      }
      await mgr.query('SELECT pg_advisory_xact_lock(hashtext($1))', [dailyScopeLock]);
      // Mode SITE keys use the farm identity shared with the packaging shift.
      const mode = await this.modeSvc.resolveMode({ siteCode: farmCode ?? siteCode, companyCode }, mgr, { failClosed: true });
      if (mode !== 'TEMP_PRODUCTION_INBOUND') {
        throw new ForbiddenException('已启用包装入库模式（PACKAGING_INBOUND），不允许直接生成库存。请通过「包装作业中心」完成入库。');
      }
      let existing = await this.originalTemporaryRows(mgr, {
        companyCode, eggDate: dto.eggDate, collectionRef, houseCode: dto.houseCode,
      }, true);
      if (existing.some((row: any) => TEMP_PRODUCTION_REVERSAL_CASE.targets.some(target => target.batchNo === row.batch_no))) {
        // Existing source rows are already locked in the daily-house transaction.
        // A strict complete incident is the sole zero-row exclusion; ordinary
        // sold-out/BROKEN rows remain part of the original exact replay check.
        if (await readTempProductionReversalState(mgr) === 'REVERSED') {
          existing = existing.filter((row: any) => !TEMP_PRODUCTION_REVERSAL_CASE.targets.some(target => target.batchNo === row.batch_no));
          if (!existing.length) throw new BadRequestException('该来源仅有已更正的误入库记录，禁止自动重建或补余');
        }
      }
      if (existing.length > 0) {
        // A source key identifies the complete inbound context. Never expose a batch
        // from another date/house/location, including historic rows missing provenance.
        if (existing.some((row: any) => row.egg_date !== dto.eggDate
          || row.collection_batch_ref !== collectionRef
          || row.warehouse_code !== warehouseCode || row.location_code !== locationCode)) {
          throw new BadRequestException('该入库请求来源或库存归属不一致，请先核对库存后再重试');
        }
        // A replay compares persisted source dimensions, independent of today's master availability.
        const sort = (a: { grade: string; specCode: string }, b: { grade: string; specCode: string }) => `${a.grade}:${a.specCode}`.localeCompare(`${b.grade}:${b.specCode}`);
        const expected = effectiveItems.map(item => {
          const matches = existing.filter((row: any) => row.quality_grade === item.grade && (!item.spec || row.spec_code === item.spec));
          if (matches.length !== 1) throw new BadRequestException('该日报入库请求档位或规格与已有记录不一致');
          return { grade: item.grade, qty: item.qty, specCode: matches[0].spec_code };
        }).sort(sort);
        if (existing.some((row: any) => !Number.isSafeInteger(Number(row.original_qty)) || Number(row.original_qty) <= 0)) {
          throw new ConflictException('已有批次缺少唯一可信的原入库流水，请核对历史台账');
        }
        const actual = existing.map((row: any) => ({ grade: row.quality_grade, qty: Number(row.original_qty), specCode: row.spec_code })).sort(sort);
        if (JSON.stringify(actual) !== JSON.stringify(expected)) {
          throw new BadRequestException('该日报入库请求已存在但数量或档位不同，请先核对库存后再重试');
        }
        idempotent = true;
        for (const source of existing) {
          batches.push({ batchNo: source.batch_no, grade: source.quality_grade, qty: Number(source.original_qty), productCode: source.product_code, varietyCode: source.variety_code ?? null, status: source.status ?? 'AVAILABLE' });
        }
        return;
      }
      await claimInitialEggInventoryRoute(mgr, { companyCode, houseCodes: [houseCode], eggDate: dto.eggDate }, 'TEMP_PRODUCTION');
      // Commercial source profiles preserve Mengsai STANDARD eggs and explicitly
      // map Dongpeng houses to RED/PINK, without inventing biological breed data.
      const sourceProfile = await this.skuAvailability.resolveSourceProfile({
        companyCode, farmCode, siteCode, houseCode: dto.houseCode || '', eggDate: dto.eggDate,
      }, mgr);
      // Missing source policy or company assignment never falls back to a global SKU.
      // 两段式：先解析全部档位（任一失败整单拒绝，不产生任何批次），再统一写库存。
      const gradePolicies = typeof (this.eggInv as any).getGradePoliciesForInbound === 'function'
        ? await this.eggInv.getGradePoliciesForInbound(mgr)
        : Object.fromEntries(effectiveItems.map(item => [item.grade, {
          gradeCode: item.grade, stockManaged: true, saleEnabled: true, defaultStockStatus: 'AVAILABLE' as GradeStockStatus,
        }]));
      const resolved = new Map<string, SkuResolveResult>();
      const skuReadinessErrors: Array<{ gradeCode: string; specCode: string; reason: string }> = [];
      for (const item of effectiveItems) {
        const policy = gradePolicies[item.grade];
        if (!policy || !policy.stockManaged) {
          skuReadinessErrors.push({ gradeCode: item.grade, specCode: item.spec, reason: '等级未启用库存管理' });
          continue;
        }
        let sku: SkuResolveResult;
        try {
          sku = await this.skuAvailability.resolve({
            companyCode,
            farmCode,
            siteCode,
            houseCode: dto.houseCode,
            eggDate: dto.eggDate,
            sourceProfileCode: sourceProfile.profileCode,
            gradeCode: item.grade,
            specCode: item.spec,
            usage: 'stock',
          }, mgr);
        } catch (error) {
          skuReadinessErrors.push({ gradeCode: item.grade, specCode: item.spec, reason: error instanceof Error ? error.message : 'SKU 未就绪' });
          continue;
        }
        resolved.set(`${item.grade}\u0000${item.spec ?? ''}`, sku);
      }

      for (const sku of resolved.values()) {
        try {
          await SkuPolicy.requireUsable(mgr, sku.skuCode, 'stock', companyCode);
        } catch (error) {
          const item = effectiveItems.find(candidate => resolved.get(`${candidate.grade}\u0000${candidate.spec ?? ''}`)?.skuCode === sku.skuCode);
          skuReadinessErrors.push({ gradeCode: item?.grade ?? sku.gradeCode, specCode: item?.spec ?? sku.specCode, reason: error instanceof Error ? error.message : 'SKU 未就绪' });
        }
      }
      if (skuReadinessErrors.length > 0) {
        const detail = skuReadinessErrors.map(item => `${item.gradeCode}/${item.specCode}: ${item.reason}`).join('；');
        throw new SkuReadinessException(`SKU 就绪检查失败：${detail}`, { companyCode, sourceProfileCode: sourceProfile.profileCode, items: skuReadinessErrors });
      }
      await this.assertDailyReportCapacity(mgr, dto, companyCode, effectiveItems, collectionRef);
      for (const item of effectiveItems) {
        const { qty, grade } = item;
        const sku = resolved.get(`${grade}\u0000${item.spec ?? ''}`)!;
        const policy = gradePolicies[grade]!;
        const productCode = sku.productCode;
        const params = {
          companyCode, warehouseCode, locationCode, eggDate: dto.eggDate,
          qualityGrade: grade, skuCode: sku.skuCode, gradeCodeStd: sku.gradeCode,
          specCode: sku.specCode, packagingSpec: sku.specCode, productCode, qty,
          varietyCode: sku.varietyCode,
          sourceProfileCode: sourceProfile.profileCode, houseCode: sourceProfile.houseCode,
          farmCode: sourceProfile.farmCode, siteCode: sourceProfile.siteCode,
          sourceNo, sourceType: 'TEMP_PRODUCTION', ledgerChangeType: INV_LEDGER_CHANGE_TYPE.TEMP_PRODUCTION_INBOUND,
          collectionBatchRef: collectionRef ?? undefined,
          inventoryStatus: policy.defaultStockStatus,
          // INV-401 / F1：生产入库成本来源待财务确认——brd_daily_logs 仅有
          // 数量/环境字段（eggs_by_grade/feed_qty/water_qty 等），无任何成本列，
          // 当前不传 unitCost（批次按 0 挂账）。财务确认口径后在此接入
          // （日报成本 vs 包装工时分摊），存量批次回填走 scripts/ 运维脚本。
        };
        const batch = await this.eggInv.createProductionBatch(params, mgr);
        batches.push({ batchNo: batch.batch_no, grade, qty, productCode, varietyCode: sku.varietyCode ?? null,
          status: (batch.status ?? policy.defaultStockStatus) as GradeStockStatus });
      }
    };
    await this.ds.transaction((mgr: any) => run(mgr));

    const totalInbound = batches.reduce((s, b) => s + b.qty, 0);
    this.logger.log(
      `[ProdInbound] 临时生产入库 company=${companyCode} date=${dto.eggDate} 批次=${batches.length} 入库=${totalInbound}`,
    );
    return { mode: 'TEMP_PRODUCTION_INBOUND', companyCode, siteCode, warehouseCode, locationCode, eggDate: dto.eggDate, batches, totalInbound, idempotent };
  }
}
