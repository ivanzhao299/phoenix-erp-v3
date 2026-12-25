import { Controller, ForbiddenException, Get, NotFoundException, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ClsService } from 'nestjs-cls';
import { DataSource } from 'typeorm';
import { MenuGuard, RequireMenu } from '../../common/guards/menu.guard';
import { DataScopeGuard } from '../org/guards/data-scope.guard';
import { DataScopeContext } from '../org/services/data-scope.service';
import { OrgOwnershipService } from '../org/services/org-ownership.service';
import { deriveOrgScope } from '../farm/farm.service';
import { firstSiteHouse } from './first-site-policy';

// Read-only cross-checks for the dedicated pilot. No caller-controlled house, company or table.
@Controller('api/v2/inventory/first-site-review')
@UseGuards(AuthGuard('jwt'), MenuGuard, DataScopeGuard)
export class FirstSiteReviewController {
  constructor(private readonly db: DataSource, private readonly cls: ClsService) {}

  private async scope() {
    const house = firstSiteHouse();
    if (!house) throw new NotFoundException();
    const owner = await new OrgOwnershipService(this.db.manager).resolveHouseIdentity(house);
    const scope = this.cls.get('dataScope') as DataScopeContext | undefined;
    if (!scope || typeof scope.isGlobal !== 'boolean') throw new ForbiddenException('缺少有效数据范围');
    const org = deriveOrgScope({dataScope: scope});
    if (!org.isGlobal && !org.companyCodes?.includes(owner.companyCode)
      && !org.farmCodes?.includes(owner.farmCode) && !org.siteCodes?.includes(owner.siteCode ?? '')) {
      throw new ForbiddenException('无权核对首场农场或场区');
    }
    return { house, ...owner, warehouses: scope.isGlobal ? null : scope.allowedWarehouseCodes ?? [] };
  }

  @Get('houses') @RequireMenu('MENU_FARM_MASTER', 'V')
  async houses() {
    const { house, companyCode, farmCode, siteCode } = await this.scope();
    const rows: { house_code: string; farm_code: string; status: string }[] = await this.db.query(
      `SELECT house_code, farm_code, status FROM brd_houses WHERE house_code=$1 AND farm_code=$2`,
      [house, farmCode],
    );
    return rows.map(row => ({ ...row, company_code: companyCode, site_code: siteCode }));
  }

  @Get('flocks') @RequireMenu('MENU_FARM_DATA', 'V')
  async flocks() {
    const { house, companyCode, farmCode } = await this.scope();
    return this.db.query(`SELECT o.house_code, o.flock_no, f.breed_code, f.status, b.quantity
      FROM brd_flock_occupancies o
      JOIN brd_flocks f ON f.flock_no=o.flock_no AND f.house_code=o.house_code AND f.farm_code=o.farm_code
      LEFT JOIN brd_flock_balances b ON b.flock_no=o.flock_no AND b.house_code=o.house_code
        AND b.company_code=o.company_code AND b.farm_code=o.farm_code
      WHERE o.house_code=$1 AND o.company_code=$2 AND o.farm_code=$3 AND o.ended_on IS NULL`,
    [house, companyCode, farmCode]);
  }

  @Get('lifecycle') @RequireMenu('MENU_FARM_DATA', 'V')
  async lifecycle() {
    const { house, companyCode, farmCode } = await this.scope();
    return this.db.query(`SELECT house_code, flock_no, id AS occupancy_id, began_on::text, ended_on::text,
        opened_document_id FROM brd_flock_occupancies
      WHERE house_code=$1 AND company_code=$2 AND farm_code=$3 ORDER BY began_on DESC, id`,
    [house, companyCode, farmCode]);
  }

  @Get('source') @RequireMenu('MENU_INV_SOURCE_MODE', 'V')
  async source() {
    const { house, companyCode, farmCode } = await this.scope();
    // SITE is keyed by farm code. Match lockProductionEntryMode, without acquiring a write lock.
    return this.db.query(`SELECT $3::text AS house_code, m.scope_level, m.scope_code, m.mode,
        s.state, s.first_production_date::text
      FROM (SELECT 1) anchor LEFT JOIN LATERAL (
        SELECT scope_level, scope_code, mode FROM inv_source_mode
        WHERE (scope_level='SITE' AND scope_code=$1) OR (scope_level='COMPANY' AND scope_code=$2)
           OR (scope_level='GROUP' AND scope_code='ALL')
        ORDER BY CASE scope_level WHEN 'SITE' THEN 1 WHEN 'COMPANY' THEN 2 ELSE 3 END LIMIT 1
      ) m ON true LEFT JOIN production_cutover_scopes s ON s.company_code=$2
          AND s.house_code=$3 AND s.state<>'DRAFT'`, [farmCode, companyCode, house]);
  }

  private async warehouseRows(kind: 'warehouses' | 'zones' | 'locations') {
    const { house, companyCode, warehouses, siteCode } = await this.scope();
    const projection = {
      warehouses: 'SELECT warehouse_code, site_code, status, admission FROM permitted ORDER BY warehouse_code',
      zones: `SELECT z.warehouse_code, z.zone_code, z.status, w.admission FROM permitted w
        JOIN wms_zones z ON z.warehouse_code=w.warehouse_code ORDER BY z.warehouse_code,z.zone_code`,
      locations: `SELECT l.warehouse_code, l.zone_code, l.location_code, l.status, z.status AS zone_status, w.admission
        FROM permitted w JOIN wms_locations l ON l.warehouse_code=w.warehouse_code
        LEFT JOIN wms_zones z ON z.warehouse_code=l.warehouse_code AND z.zone_code=l.zone_code
        ORDER BY l.warehouse_code,l.zone_code,l.location_code`,
    };
    // Before the first admission, offer same-site candidates for reconciliation only.
    // Once any scope exists, missing domains or missing grants must not widen the list.
    return this.db.query(`WITH admitted AS (
      SELECT id,state FROM production_cutover_scopes WHERE company_code=$1 AND house_code=$2
        AND state IN ('ACTIVE','SUSPENDED')
    ), permitted AS (
      SELECT DISTINCT w.warehouse_code, w.site_code, w.status, COALESCE(a.state::text,'CANDIDATE') AS admission
        FROM wms_warehouses w
        LEFT JOIN production_inventory_domains d ON d.company_code=w.company_code
          AND d.warehouse_code=w.warehouse_code AND d.scope_id IN (SELECT id FROM admitted)
        LEFT JOIN admitted a ON a.id=d.scope_id
        WHERE w.company_code=$1 AND ($3::text[] IS NULL OR w.warehouse_code=ANY($3::text[]))
          AND (a.id IS NOT NULL OR (NOT EXISTS (SELECT 1 FROM production_cutover_scopes
            WHERE company_code=$1 AND house_code=$2 AND state<>'DRAFT')
            AND w.site_code=NULLIF($4::text,'') AND w.domain='OPERATIONAL'))
    ) ${projection[kind]}`, [companyCode, house, warehouses, siteCode]);
  }

  @Get('warehouses') @RequireMenu('MENU_WMS_MASTER', 'V')
  warehouses() { return this.warehouseRows('warehouses'); }

  @Get('zones') @RequireMenu('MENU_WMS_MASTER', 'V')
  zones() { return this.warehouseRows('zones'); }

  @Get('locations') @RequireMenu('MENU_WMS_MASTER', 'V')
  locations() { return this.warehouseRows('locations'); }
}
