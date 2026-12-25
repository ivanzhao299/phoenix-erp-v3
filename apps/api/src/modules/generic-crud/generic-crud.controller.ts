import { presentSaleOwners } from '../wms/outbound-ownership';
import { InjectEntityManager } from '@nestjs/typeorm';
import { EntityManager } from 'typeorm';
import { removeEggSourceManagedRole } from '../../auth/egg-source-organization-grants';
import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Param,
  Query,
  Body,
  UseGuards,
  Req,
  ForbiddenException,
  BadRequestException,
  ConflictException,
  Header,
  GoneException,
  ServiceUnavailableException,
  Optional,
} from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { GenericCrudService } from './generic-crud.service';
import { AuthGuard } from '@nestjs/passport';
import { ALLOWED_TABLES, BREEDING_SCOPED_TABLES, BreedingScopedTable } from './crud.constants';
import { hasPerm, PermCode } from '../../auth/permissions.util';
import { DataScopeContext, DataScopeService } from '../org/services/data-scope.service';
import { WmsService } from '../wms/wms.service';
import { WMS_ISSUE_OUTBOUND_TYPES } from '../wms/wms-outbound-policy';
import { redactSensitive } from '../../common/logging/redact-sensitive';

type WarehouseDocument = 'wms_inbound' | 'wms_stocktake';

@Controller('api/crud')
@UseGuards(AuthGuard('jwt'))
export class GenericCrudController {
  constructor(
    private readonly crudService: GenericCrudService,
    private readonly dataScopeService: DataScopeService,
    private readonly wmsService: WmsService,
    private readonly cls: ClsService,
    @Optional() @InjectEntityManager() private readonly entityManager?: EntityManager,
  ) {}

  /**
   * V2 Runtime 表前缀黑名单 — 禁止通过 Generic CRUD 直接访问。
   * 这些表由各自的 Runtime API（ProcurementV2、SalesV2、FinanceV2、ApprovalEngine）独家管理，
   * 任何绕过 Runtime 的直接写入都会破坏业务状态机完整性。
   * 即使某个表被意外加入 ALLOWED_TABLES，此处也会拦截。
   */
  private static readonly RUNTIME_V2_PREFIXES = [
    'production_',        // Formal inventory provenance/cutover facts use dedicated scoped workflows only.
    'prc2_',              // Procurement V2 Runtime
    'sal_',               // Sales V2 Runtime (sal_orders, sal_price_books 等)
    'wf_approval_',       // Approval Engine Runtime
    'fin_ar_',            // Finance V2 AR (fin_ar_invoices, fin_ar_receipts 等)
    'fin_ap_',            // Finance V2 AP (fin_ap_invoices)
    'fin_cash_',          // Finance V2 Cash (fin_cash_accounts, fin_cash_transactions)
    'fin_fund_',          // Finance V2 Fund Transfers
    'fin_shareholder_',   // Finance V2 Shareholder
    'fin_expense_',       // Finance V2 Expense Requests
    'fin_reimbursement',  // Finance V2 Reimbursements
    'sys_approval_',      // [Phase 2C] 旧审批规则/日志表已停用，禁止 Generic CRUD 直接访问
    'ord_',               // [Phase 2D] 旧销售订单表 — 由 Sales V2 专属 Runtime API 管理
    'b2b_',               // [Phase 2D] 旧 B2B 分销表 — 由 Sales V2 专属 Runtime API 管理
    'log_',               // [Phase 2D] 旧配送日志表 — 由 Sales V2 Delivery Runtime 管理
  ];
  private static readonly RUNTIME_V2_EXACT = new Set([
    'sys_exchange_rates',  // Procurement V2 汇率表（SysExchangeRateEntity）
    'fin_exchange_rates',  // Finance V2 汇率表
    'fin_transactions',    // [Phase 2D] 旧总账流水表 — 已废弃，禁止新增写入
  ]);
  private static readonly RETIRED_STORE_WRITE_TABLES = new Set([
    'pos_sales',
    'pos_sale_items',
    'daily_close',
    'store_inventory',
  ]);
  private static readonly DEDICATED_CORE_WRITE_TABLES = new Set([
    'sys_audit_log',
    'sys_user_role',
    'sys_permission_set_item',
    'sys_role_permission_set',
    'sys_user_permission_set',
    'brd_daily_logs',
    'brd_vaccinations',
    'brd_medications',
    'brd_medication_records',
    'brd_medication_issue_lines',
    'inv_batches',
    'inv_ledger',
  ]);

  private checkTableAccess(table: string, req: any, method: string) {
    if (['brd_flock_','brd_egg_','inv_flock_'].some(prefix=>table.startsWith(prefix))) throw new ForbiddenException('鸡群事件账仅可通过专用范围接口访问');
    if (method === 'DELETE' && ['brd_flocks','brd_houses'].includes(table)) throw new ForbiddenException('鸡群与鸡舍须保留追溯档案，禁止物理删除');
    if (method !== 'GET' && GenericCrudController.DEDICATED_CORE_WRITE_TABLES.has(table)) {
      throw new ForbiddenException(
        `核心表 [${table}] 禁止通过 Generic CRUD 写入，请使用专用业务接口`,
      );
    }
    if (method !== 'GET' && GenericCrudController.RETIRED_STORE_WRITE_TABLES.has(table)) {
      throw new GoneException(
        `旧门店表 [${table}] 写入口已退役；历史查询保持只读，请使用 Store POS V2 专用 API`,
      );
    }
    // ─── V2 Runtime 表强制拦截（优先于 ALLOWED_TABLES 检查）──────────────────
    const isRuntimeTable =
      GenericCrudController.RUNTIME_V2_PREFIXES.some(p => table.startsWith(p)) ||
      GenericCrudController.RUNTIME_V2_EXACT.has(table);
    if (isRuntimeTable) {
      throw new ForbiddenException(
        `Runtime table [${table}] is managed exclusively by its dedicated Runtime API — ` +
        `direct Generic CRUD access is disabled to protect business state integrity`
      );
    }

    if (!ALLOWED_TABLES.includes(table)) {
      throw new ForbiddenException('Forbidden Table');
    }

    if (method === 'GET' && ['sys_dict'].includes(table)) {
      return;
    }

    // 超管旁路：permissions=['*'] 或 username=admin（与 auth.service.ts L91 保持一致）
    const perms: string[] = req.user?.permissions || [];
    if (perms.includes('*') || req.user?.username === 'admin') {
      return;
    }

    const userRole = req.user?.role;
    const userRoles = Array.isArray(req.user?.roles) ? req.user.roles : [userRole];

    // UAT-BRD-905: 专门放行 CEO 角色对养殖表 (brd_*) 的只读 (GET) 权限
    if (method === 'GET' && userRoles.includes('ROLE_CEO') && table.startsWith('brd_')) {
      return;
    }

    // G21-1：彻底走 PBAC（菜单权限），删除 TABLE_PERM_MAP role 白名单。
    //   G19-D 已 PBAC-first 并验证稳定（a08af4e/b7c34fa），白名单 fallback 已无价值。
    //   新角色必须走菜单权限赋权（sys_role_menu_permission），不能再靠加 hardcode 白名单。
    //   流程：JWT.permissions menu+op check 通过 → 放行；否则 403。
    // G33-A：method → PermCode 映射独立 DELETE='D'（防 'E' 权限误开删除权）
    //   旧：PUT/DELETE 都用 'E' → 持 E 权角色可 DELETE 生产数据（宋明光被实证可删 brd_flocks）
    //   新：DELETE 需独立 'D' perm；多数业务方角色不持 'D'，admin '*' 永远通过
    const fallbackMenu = this.tableToFallbackMenu(table, method);
    if (fallbackMenu) {
      const requiredOp: PermCode = method === 'GET' ? 'V'
        : method === 'POST'   ? 'C'
        : method === 'DELETE' ? 'D'   // G33-A：DELETE 升级为 D 权限
        : 'E';
      if (hasPerm(perms, fallbackMenu, requiredOp)) return;
      // F9(task #27 加固)：部分表后端主码与前端 usePermission 域刻意不同
      //   （brd_vaccinations/medications：BE=MENU_FARM_DATA 录入域 / FE=MENU_FARM_VET 兽医防疫域，
      //    见 G33-B 与 G18-1/G24-A）。补 altMenu OR：持任一域对应操作权即放行，让兽医防疫域用户
      //   （如宋明光持 FARM_VET 无 FARM_DATA）按 FE 意图录入而不被 BE 误 403。
      for (const alt of this.tableToAltMenus(table, method)) {
        if (hasPerm(perms, alt, requiredOp)) return;
      }
    }

    throw new ForbiddenException(`权限不足：您（角色=${userRole}）无权 ${method} 访问 [${table}]，需 menu=${fallbackMenu ?? '-'} 的对应权限`);
  }

  /**
   * F9：表名 → 备选菜单码（OR 关系）。用于 FE/BE 域刻意不同的表，避免持 FE 域权的用户被 BE 误 403。
   */
  private tableToAltMenus(table: string, method: string): string[] {
    // BUG-20260707-0002: 库存总览只读拉取 wms_* 汇总数据时应接受仓储查看权。
    // 保留 MENU_WMS_INOUT 作为 GET 备选，避免已有出入库作业角色因未显式持 MENU_WMS_VIEW 被误挡。
    if (table === 'wms_outbound') {
      if (method === 'GET') return ['MENU_WMS_INOUT', 'MENU_WMS_ISSUE'];
      return ['MENU_WMS_ISSUE'];
    }
    if (method === 'GET' && table === 'wms_transfer') return ['MENU_INV_BATCH', 'MENU_WMS_INOUT'];
    if (method === 'GET' && table.startsWith('wms_')) return ['MENU_WMS_INOUT'];
    // BUG-20260707-0004: 库存查询/台账是只读库存事实表，历史仓库作业角色常持
    // MENU_INV_BATCH / MENU_INV_LEDGER / MENU_WMS_INOUT，而不一定持 MENU_WMS_VIEW。
    if (method === 'GET' && table === 'inv_batches') return ['MENU_INV_BATCH', 'MENU_WMS_INOUT'];
    if (method === 'GET' && table === 'inv_ledger') return ['MENU_INV_LEDGER', 'MENU_INV_BATCH', 'MENU_WMS_INOUT'];
    // The farm archive is surfaced from the organization master-data center.
    // Accept organization permissions for view/create/edit while delete remains
    // restricted to the breeding master permission. Use the route suffix here so
    // this compatibility bridge does not add another hard dependency on the
    // legacy farm table name.
    if (table.endsWith('_farms') && method !== 'DELETE') return ['MENU_MD_ORG'];
    if (table === 'brd_vaccinations' || table === 'brd_medications') return ['MENU_FARM_VET'];
    return [];
  }

  private readonly WAREHOUSE_SCOPED_TABLES = new Set([
    'wms_warehouses',
    'wms_zones',
    'wms_locations',
    'inv_batches',
    'inv_ledger',
    'wms_inbound',
    'wms_outbound',
    'wms_stocktake',
    'wms_loss',
    'wms_transfer',
  ]);

  private async resolveTableScope(table: string, req: any, method: string): Promise<DataScopeContext | null> {
    const menu = this.resolveAccessMenu(table, req, method);
    const userId = String(req.user?.userId ?? req.user?.id ?? '');
    if (!menu || !userId) return null;
    const roles = Array.isArray(req.user?.roles) ? req.user.roles : (req.user?.role ? [req.user.role] : []);
    const rawPermsVersion = req.user?.perms_version;
    const permsVersion = rawPermsVersion == null ? undefined : Number(rawPermsVersion);
    return this.dataScopeService.resolve(
      userId,
      roles,
      menu,
      Number.isFinite(permsVersion) ? permsVersion : undefined,
    );
  }

  private resolveAccessMenu(table: string, req: any, method: string): string | null {
    const fallbackMenu = this.tableToFallbackMenu(table, method);
    const requiredOp: PermCode = method === 'GET' ? 'V'
      : method === 'POST'   ? 'C'
      : method === 'DELETE' ? 'D'
      : 'E';
    const perms: string[] = req.user?.permissions || [];
    if (!fallbackMenu || hasPerm(perms, fallbackMenu, requiredOp)) return fallbackMenu;
    return this.tableToAltMenus(table, method).find((alt) => hasPerm(perms, alt, requiredOp)) ?? fallbackMenu;
  }

  private async assertBreedingWriteScope(table: string, row: any, scope: DataScopeContext | null) {
    if (!['brd_houses','brd_flocks'].includes(table)) return;
    if (scope?.isGlobal) return;
    if (!scope) throw new ForbiddenException('养殖数据范围无法解析');
    const allowed = {
      farmCodes: scope.allowedBreedingFarmCodes ?? scope.allowedFarmCodes ?? [],
      siteCodes: scope.allowedBreedingSiteCodes ?? scope.allowedSiteCodes ?? [],
      companyCodes: scope.allowedBreedingCompanyCodes ?? scope.allowedCompanyCodes ?? [],
    };
    const rows = await this.crudService.findAllBreedingScoped(table as BreedingScopedTable,
      table === 'brd_flocks' ? { flock_no: row.flock_no } : { house_code: row.house_code }, allowed);
    if (!rows.length) throw new ForbiddenException('无权修改该鸡群或鸡舍');
  }

  private async assertBreedingDestination(table: string, body: any, scope: DataScopeContext | null) {
    if (!['brd_houses','brd_flocks'].includes(table)) return;
    if (scope?.isGlobal) return;
    if (!scope || !body.farm_code) throw new ForbiddenException('养殖数据缺少授权农场');
    const rows = await this.crudService.findAllBreedingScoped('brd_farms', { farm_code: body.farm_code }, {
      farmCodes: scope.allowedBreedingFarmCodes ?? scope.allowedFarmCodes ?? [],
      siteCodes: scope.allowedBreedingSiteCodes ?? scope.allowedSiteCodes ?? [],
      companyCodes: scope.allowedBreedingCompanyCodes ?? scope.allowedCompanyCodes ?? [],
    });
    if (!rows.length) throw new ForbiddenException('无权写入目标农场');
  }

  private applyWarehouseScope(table: string, query: any, scope: DataScopeContext | null) {
    if (!this.WAREHOUSE_SCOPED_TABLES.has(table)) return query;
    if (scope?.isGlobal) return query;
    const warehouses = scope?.allowedWarehouseCodes ?? [];
    if (warehouses.length === 0) return { ...query, warehouse_code: [] };
    return { ...query, warehouse_code: warehouses };
  }

  private async assertWarehouseWriteScope(table: string, body: any, scope: DataScopeContext | null, requireWarehouse = true) {
    if (!this.WAREHOUSE_SCOPED_TABLES.has(table)) return;
    await this.crudService.assertOperationalWarehouseCodes([
      body.warehouse_code, body.from_warehouse, body.to_warehouse,
      body.from_warehouse_code, body.to_warehouse_code,
    ]);
    if (scope?.isGlobal) return;

    const warehouses = scope?.allowedWarehouseCodes ?? [];
    if (warehouses.length === 0) {
      throw new ForbiddenException(`无权写入 [${table}]（未配置仓库范围）`);
    }

    const warehouseCode = typeof body.warehouse_code === 'string' ? body.warehouse_code.trim() : '';
    if (!warehouseCode && !requireWarehouse) return;
    if (!warehouseCode && warehouses.length === 1) {
      body.warehouse_code = warehouses[0];
      return;
    }
    if (!warehouseCode) {
      throw new ForbiddenException(`无权写入 [${table}]（缺少仓库归属）`);
    }
    if (!warehouses.includes(warehouseCode)) {
      throw new ForbiddenException(`无权写入 [${table}]（仓库范围不匹配）`);
    }
  }

  private assertWarehouseRowScope(table: string, row: any, scope: DataScopeContext | null) {
    if (!this.WAREHOUSE_SCOPED_TABLES.has(table)) return;
    if (scope?.isGlobal) return;

    const warehouses = scope?.allowedWarehouseCodes ?? [];
    if (warehouses.length === 0) {
      throw new ForbiddenException(`无权操作 [${table}]（未配置仓库范围）`);
    }
    const warehouseCode = typeof row?.warehouse_code === 'string' ? row.warehouse_code.trim() : '';
    if (!warehouseCode || !warehouses.includes(warehouseCode)) {
      throw new ForbiddenException(`无权操作 [${table}]（仓库范围不匹配）`);
    }
  }

  /**
   * 表名 → 业务菜单 menu_code 映射（与 sidebar perm 一致）
   * 用于 RBAC fallback：持有该菜单对应操作权限即可访问该表。
   */
  private tableToFallbackMenu(table: string, method: string): string | null {
    // G33-B：brd_* 主档 vs 业务记录拆分（A1 menu 粒度收口）
    //   主档表（houses/farms/flocks 档案）→ MENU_FARM_MASTER（高权限）
    //   业务记录表（daily_logs/medication_records/vaccinations）→ MENU_FARM_DATA（业务录入权）
    //   宋明光持 MENU_FARM_DATA:V,C,E 但不持 MENU_FARM_MASTER → 主档建/改/删都拒
    if (table === 'brd_houses' || table === 'brd_farms') return 'MENU_FARM_MASTER';
    if (table.startsWith('brd_'))            return 'MENU_FARM_DATA';
    // G33-D：product_grades / product_specs 等等级/规格主档
    if (table === 'product_grades' || table === 'product_specs' || table === 'product_packaging') return 'MENU_MASTER_GRADE';
    if (table === 'sys_role' || table === 'sys_user_role' || table === 'sys_role_menu_permission' || table === 'sys_role_conflict' || table === 'sys_menu' || table === 'sys_permissions') {
      return 'MENU_SETTINGS_ROLE';
    }
    if (table === 'sys_user')                return 'MENU_SETTINGS_USER';
    if (table === 'sys_dict')                return 'MENU_SYS_DICT';
    if (table === 'sys_approval_log' || table === 'sys_audit_log') return 'MENU_SETTINGS_AUDIT';
    if (table === 'sys_approval_flows')      return 'MENU_WORKFLOW_CONFIG';
    if (table === 'sys_approval_rule')       return 'MENU_WORKFLOW_RULES';
    if (table === 'sys_settings')            return 'MENU_SETTINGS_CONFIG';
    if (table === 'pda_terminals')           return 'MENU_SETTINGS_TERMINAL';
    if (table.startsWith('fin_cash_'))       return 'MENU_FIN2_CASH_VIEW';
    if (table.startsWith('fin_ar_'))         return 'MENU_FIN2_AR';
    if (table.startsWith('fin_ap_'))         return 'MENU_FIN2_AP';
    if (table.startsWith('fin_expense'))     return 'MENU_FIN2_EXPENSE';
    if (table.startsWith('fin_shareholder')) return 'MENU_FIN2_SHAREHOLDER';
    if (table === 'fin_payments' || table === 'fin_pay_records') return 'MENU_FIN2_AP';
    if (table === 'fin_store_settlements')   return 'MENU_FIN2_REPORT';
    if (table.startsWith('fin_'))            return null;
    if (table === 'inv_batches' || table === 'inv_ledger') return 'MENU_WMS_VIEW';
    if (table.startsWith('inv_'))            return 'MENU_WMS_VIEW';
    if (table.startsWith('wms_'))            return method === 'GET' ? 'MENU_WMS_VIEW' : 'MENU_WMS_INOUT';
    if (table.startsWith('prc_purchase_request')) return 'MENU_PRC2_REQUEST';
    if (table.startsWith('prc_purchase_payment')) return 'MENU_PRC2_PAYMENT';
    if (table.startsWith('prc_receipt'))     return 'MENU_PRC2_RECEIPT';
    if (table.startsWith('prc_supplier'))    return 'MENU_PRC2_SUPPLIER';
    if (table.startsWith('prc_purchase'))    return 'MENU_PRC2_ORDER';
    if (table.startsWith('prc_'))            return null;
    if (table.startsWith('prc2_purchase'))   return 'MENU_PRC2_ORDER';
    if (table.startsWith('prc2_'))           return null;
    if (table === 'sal_customers')           return 'MENU_SALES2_CUSTOMER';
    if (table === 'sal_channels')            return 'MENU_SALES2_CHANNEL';
    if (table === 'sal_price_books' || table === 'sal_price_items') return 'MENU_SALES2_PRICE';
    if (table === 'sal_sales_orders' || table === 'sal_order_items') return 'MENU_SALES2_ORDER';
    if (table.startsWith('sal_delivery') || table === 'sal_receipts') return 'MENU_SALES2_DELIVERY';
    if (table.startsWith('sal_return'))      return 'MENU_SALES2_RETURN';
    if (table === 'sal_drivers')             return 'MENU_MD_DRIVER';
    if (table === 'sal_vehicles')            return 'MENU_MD_VEHICLE';
    if (table.startsWith('sal_'))            return null;
    if (table.startsWith('pkg_'))            return 'MENU_PKG_OP';
    // M2 修:质检记录表(qa_inspections/qa_product_inspections)原无映射→落 null→非管理员恒 403,
    //   质检员无法管质检记录(页面形同管理员专属)。映射到 MENU_QA_OP,让质检操作角色可用,前端同码门控。
    if (table.startsWith('qa_'))             return 'MENU_QA_OP';
    // 门店 / POS 业务表（pos_sales/pos_sessions/store_receiving/store_losses/store_replenish_req…）
    //   → 门店工作台菜单；店长持 MENU_STORE_MGR/MENU_POS_STORE，行级 store_code 隔离保证仅本店数据。
    //   修复：原无此映射 → 门店工作台拉 pos_sales/store_receiving 报 403（店长自己工作台报权限错）。
    if (table.startsWith('pos_'))            return 'MENU_POS_STORE';
    if (table.startsWith('store_'))          return 'MENU_STORE_MGR';
    if (table === 'mst_stores')              return 'MENU_MD_STORE';
    if (table === 'mst_products')            return 'MENU_MD_PRODUCT';
    if (table === 'mst_suppliers')           return 'MENU_MD_SUPPLIER';
    if (table === 'mst_customers')           return 'MENU_MD_CUSTOMER';
    if (table === 'mst_skus')                return 'MENU_MD_SKU';
    if (table.startsWith('mst_'))            return null;
    return null;
  }

  private filterBlockedFields(table: string, body: any) {
    const COLUMN_BLACKLIST: Record<string, string[]> = {
      // 评分加固：键名修正 sys_users(复数,已下架)→ sys_user(实表)。原 typo 使该黑名单形同虚设，
      //   持 MENU_SETTINGS_USER:E 者可经 /api/crud 直写 password_hash/role/status 提权。两名都列以防回归。
      sys_user: ['password_hash', 'salt', 'role', 'status', 'org_id'],
      sys_users: ['password_hash', 'salt', 'role', 'status', 'org_id'],
      _global: ['id', 'created_at'],
    };

    const tableBlacklist = COLUMN_BLACKLIST[table] || [];
    const globalBlacklist = COLUMN_BLACKLIST['_global'];
    
    const safeBody = { ...body };
    for (const key of Object.keys(safeBody)) {
      if (tableBlacklist.includes(key) || globalBlacklist.includes(key)) {
        delete safeBody[key];
      }
    }
    return safeBody;
  }

  private assertNoHouseOwnershipWrite(table: string, body: any) {
    if (table !== 'brd_houses') return;
    const blocked = ['company_code', 'site_code', 'store_code'].filter((field) =>
      Object.prototype.hasOwnProperty.call(body ?? {}, field),
    );
    if (blocked.length > 0) {
      throw new BadRequestException(
        `鸡舍业务归属由农场投影维护，禁止直接写入：${blocked.join(', ')}`,
      );
    }
  }

  private isCompletingWmsInbound(table: string, existing: any, body: any): boolean {
    if (table !== 'wms_inbound') return false;
    const nextStatus = String(body?.status ?? '').trim().toUpperCase();
    const currentStatus = String(existing?.status ?? '').trim().toUpperCase();
    return nextStatus === 'COMPLETED' && currentStatus !== 'COMPLETED';
  }

  private isCompletingWmsOutbound(table: string, existing: any, body: any): boolean {
    if (table !== 'wms_outbound') return false;
    const nextStatus = String(body?.status ?? '').trim().toUpperCase();
    const currentStatus = String(existing?.status ?? '').trim().toUpperCase();
    return nextStatus === 'DONE' && currentStatus !== 'DONE';
  }

  private canonicalizeWmsInboundBody(body: any): Record<string, any> {
    const result = { ...(body || {}) };
    const aliases: Array<[string, string]> = [
      ['item_type', 'itemType'],
      ['material_type', 'materialType'],
      ['material_code', 'materialCode'],
      ['sku_code', 'skuCode'],
      ['product_code', 'productCode'],
      ['item_name', 'itemName'],
    ];
    for (const [canonical, legacy] of aliases) {
      if ((result[canonical] === undefined || result[canonical] === null || result[canonical] === '')
        && result[legacy] !== undefined && result[legacy] !== null && result[legacy] !== '') {
        result[canonical] = result[legacy];
      }
      delete result[legacy];
    }
    return result;
  }

  private buildWmsInboundConfirmPayload(existing: any, body: any) {
    const row = { ...(existing || {}), ...(body || {}) };
    const taskNo = String(existing.task_no || existing.inbound_no || '').trim();
    if (!taskNo) {
      throw new BadRequestException('wms_inbound task_no 必填，无法确认入库');
    }

    const qty = Number(row.actual_qty ?? row.qty ?? row.expected_qty) || 0;
    const skuCode = row.sku_code ?? row.skuCode;
    const materialCode = row.material_code ?? row.materialCode;
    const productCode = row.product_code ?? row.productCode ?? (!skuCode && !materialCode ? row.item : undefined);
    const itemType = row.item_type ?? row.itemType;
    const materialType = row.material_type ?? row.materialType;
    const item: Record<string, any> = {
      product_code: productCode,
      sku_code: skuCode,
      qty,
      actual_qty: row.actual_qty ?? qty,
      expected_qty: row.expected_qty,
      broken_qty: row.broken_qty,
      warehouse_code: row.warehouse_code,
      location_code: row.location_code,
    };
    if (materialCode !== undefined && materialCode !== null && materialCode !== '') item.material_code = materialCode;
    if (itemType !== undefined && itemType !== null && itemType !== '') item.item_type = itemType;
    if (materialType !== undefined && materialType !== null && materialType !== '') item.material_type = materialType;
    if (row.unit !== undefined && row.unit !== null && row.unit !== '') item.unit = row.unit;
    if (row.batch_no || row.batch_code) {
      item.batch_no = row.batch_no || row.batch_code;
    }

    return { task_no: taskNo, items: [item] };
  }

  @Get('brd_daily_logs/export')
  @Header('Cache-Control', 'no-store')
  async exportDailyReports(@Query() query: Record<string, unknown>, @Req() req: any) {
    this.checkTableAccess('brd_daily_logs', req, 'GET');
    if (!hasPerm(req.user?.permissions, 'MENU_FARM_DAILY', 'X')) throw new ForbiddenException('缺少日报导出权限');
    const date = query.log_date;
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)
        || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) {
      throw new BadRequestException('日报日期必须为真实 YYYY-MM-DD');
    }
    const scope = await this.resolveTableScope('brd_daily_logs', req, 'GET');
    const data = await this.crudService.exportDailyReports(date, query, scope);
    return { code: 200, data };
  }

  @Get(':table')
  @Header('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate')
  async findAll(@Param('table') table: string, @Query() query: any, @Req() req: any) {
    this.checkTableAccess(table, req, 'GET');
    const tableScope = await this.resolveTableScope(table, req, 'GET');
    const permissions: string[] = req.user?.permissions || [];
    const isAdmin = permissions.includes('*') || req.user?.username === 'admin';
    if (table === 'wms_outbound' && !isAdmin) {
      const canViewInout = hasPerm(permissions, 'MENU_WMS_INOUT', 'V');
      const canViewIssue = hasPerm(permissions, 'MENU_WMS_ISSUE', 'V');
      if (canViewIssue && !canViewInout) {
        query = { ...query, type: [...WMS_ISSUE_OUTBOUND_TYPES] };
      } else if (canViewInout && !canViewIssue) {
        query = { ...query, type: ['SALE', 'TRANSFER', 'SCRAP', 'RETURN'] };
      }
    }

    // 行级租户隔离：非全局角色自动注入 store_code 过滤，防止跨站点数据泄露
    const userStoreCode: string | undefined = req.user?.storeCode;
    const roles: string[] = req.user?.roles || (req.user?.role ? [req.user.role] : []);
    // G125：集团层级角色（超管/CEO/集团财务）视为全局——修「ROLE_ADMIN 被默认绑单场(如孟赛)后
    //   username≠'admin' → 被判非全局 → brd_daily_logs 等行级注入 store/site → 只看一个场」。
    const GLOBAL_ROLES = new Set(['ROLE_ADMIN', 'ROLE_CEO', 'ROLE_GROUP_FINANCE']);
    const legacyGlobal =
      userStoreCode === 'ALL' ||
      (req.user?.permissions || []).includes('*') ||
      req.user?.username === 'admin' ||
      roles.some((r) => GLOBAL_ROLES.has(r));
    // Daily reports require resolved identity; a legacy ALL snapshot is not a scope grant.
    const isGlobal = table === 'brd_daily_logs'
      ? tableScope?.isGlobal === true
      : (tableScope ? tableScope.isGlobal === true : legacyGlobal);

    // 行级 scope 字段映射（2026-06-06 修）：
    // 历史上 brd_* 一律按 farm_code 过滤，但 userStoreCode 是 SITE 维度（如
    // 'SITE-MENGSAI-LAYER'），而 brd_daily_logs.farm_code 是 farm 维度（如
    // 'LPH_MENGSAI'），永远不匹配 → 宋明光"数据看不见"假象。
    // MDM-1 后 brd_daily_logs 有 site_code、brd_farms 有 mapped_site_code，
    // 改按这些列过滤即可与 userStoreCode 同维度对齐。
    const BRD_SCOPE_FIELD: Record<string, string | null> = {
      brd_daily_logs:   'site_code',         // mdm1_05 已加 + 回填
      brd_farms:        'mapped_site_code',  // mdm1_03 已加 + 回填
      brd_medications:        'store_code',  // v3_schema 已有（主档表）
      brd_medication_records: 'site_code',   // G21-4 业务记录表按 site 隔离
      brd_vaccinations: 'site_code',
      // 三张 breeding 主表在下方走 findAllBreedingScoped；这里不再承担其隔离。
      brd_houses:       null,
      brd_flocks:       null,
    };
    // G17：历史 WMS / INV 类表曾按 site_code 隔离，但库存事实表真实口径是 warehouse_code。
    //   若继续用 site_code，仓储角色会出现“自己新建后列表看不到，admin 能看到”的假象。
    //   现在 WMS/INV 统一由 DataScopeService 派生 allowedWarehouseCodes，并在下方 applyWarehouseScope 收口。
    const WMS_SCOPE_FIELD: Record<string, string | null> = {
      wms_outbound: null,
      wms_inbound:  null,
      wms_stocktake: null,
      // 其余 wms_* 默认 store_code（不在 map 走默认）
    };
    // G21-NEW：sys_* / mst_* / 字典/产品/等级等全局系统表无 store_code 列 → scopeField=null 不做行级过滤
    //   之前 sys_dict 走默认 'store_code' → 注入 WHERE store_code='SITE-MENGSAI-LAYER'
    //   → 列不存在 SQL 报错 → DictSelect 全失败 → 入库类型/出库类型等下拉空
    const GLOBAL_TABLES = new Set([
      'sys_dict', 'sys_menu', 'sys_role', 'sys_organizations', 'sys_approval_flows', 'sys_permissions',
      'mst_currencies', 'product_grades', 'product_specs', 'product_packaging',
      // G30：仓储主数据无 store_code 列（cause warehouse 看板 500），统一全局可读
      'wms_warehouses', 'wms_zones', 'wms_locations',
      // 其他常用主数据表
      'mst_skus', 'mst_products', 'mst_customers', 'mst_suppliers',
    ]);
    let scopeField: string | null;
    if (GLOBAL_TABLES.has(table)) {
      scopeField = null;  // 全局表不做行级过滤
    } else if (table.startsWith('brd_')) {
      scopeField = table in BRD_SCOPE_FIELD ? BRD_SCOPE_FIELD[table] : 'store_code';
    } else if (table in WMS_SCOPE_FIELD) {
      scopeField = WMS_SCOPE_FIELD[table];
    } else {
      scopeField = 'store_code';
    }

    if (table === 'wms_transfer') {
      const warehouses = tableScope?.isGlobal ? null : tableScope?.allowedWarehouseCodes ?? [];
      return { code: 200, ...await this.wmsService.findAllTransferScoped(query, warehouses) };
    }

    if (isInventoryFactTable(table)) {
      const allowedWarehouseCodes = isGlobal ? null : (tableScope?.allowedWarehouseCodes ?? []);
      if (table === 'inv_ledger') {
        const { withTotal, ...filters } = query;
        if (withTotal === 'true') {
          const page = await this.crudService.findInventoryLedgerPage(filters, allowedWarehouseCodes);
          if (this.entityManager && tableScope) await presentSaleOwners(this.entityManager, page.data, tableScope, true);
          return { code: 200, ...page };
        }
        const data = await this.crudService.findAllInventoryScoped(table, filters, allowedWarehouseCodes);
        if (this.entityManager && tableScope) await presentSaleOwners(this.entityManager, data, tableScope, true);
        return { code: 200, data };
      }
      const data = await this.crudService.findAllInventoryScoped(table, query, allowedWarehouseCodes);
      return { code: 200, data };
    }

    if (BREEDING_SCOPED_TABLES.includes(table as BreedingScopedTable)) {
      // Daily-log grants are ORed by the service: generic company projections
      // must not widen a SITE-only grant to every farm in its parent company.
      const breedingScope = isGlobal ? null : table === 'brd_daily_logs' ? {
        farmCodes: tableScope?.allowedBreedingFarmCodes ?? [],
        siteCodes: tableScope?.allowedBreedingSiteCodes ?? [],
        companyCodes: tableScope?.allowedBreedingCompanyCodes ?? [],
      } : {
        farmCodes: tableScope?.allowedFarmCodes ?? [],
        siteCodes: tableScope?.allowedSiteCodes ?? [],
        companyCodes: tableScope?.allowedCompanyCodes ?? [],
      };
      const data = await this.crudService.findAllBreedingScoped(table as BreedingScopedTable, query, breedingScope);
      return { code: 200, data };
    }

    const baseQuery = (isGlobal || !scopeField)
      ? query
      : { ...query, [scopeField]: userStoreCode };
    const effectiveQuery = this.applyWarehouseScope(table, baseQuery, tableScope);

    const data = await this.crudService.findAll(table, effectiveQuery);
    if (table === 'wms_outbound' && this.entityManager && tableScope) {
      await presentSaleOwners(this.entityManager, data, tableScope, false);
    }
    return { code: 200, data };
  }

  private eggSourceConfigError(error: unknown): never {
    if (error instanceof Error && error.message === 'EGG_SOURCE_MENU_MANAGED') {
      throw new ForbiddenException('蛋品来源权限目录由受控迁移管理');
    }
    if (error instanceof Error && error.message === 'EGG_SOURCE_ROLE_CONFIG_REQUIRED') {
      throw new ForbiddenException('请通过角色与权限配置蛋品来源档案');
    }
    throw error;
  }

  @Post(':table')
  async create(@Param('table') table: string, @Body() body: any, @Req() req: any) {
    this.checkTableAccess(table, req, 'POST');
    const tableScope = await this.resolveTableScope(table, req, 'POST');
    const status = String(body.status ?? '').trim().toUpperCase();
    if (table === 'wms_stocktake' && typeof body.status === 'string') body = { ...body, status };
    if ((table === 'wms_stocktake' && (status === 'APPROVED' || /^DC-/i.test(body.stocktake_no ?? '')))
      || (table === 'wms_inbound' && status === 'COMPLETED')) {
      throw new BadRequestException('库存过账须使用对应的确认接口');
    }
    if (table === 'wms_inbound') {
      body = this.canonicalizeWmsInboundBody(body);
    }
    this.assertNoHouseOwnershipWrite(table, body);
    await this.assertBreedingDestination(table, body, tableScope);
    
    // Auto populate store_code if not present, and auto populated created_by
    if (table === 'wms_stocktake') {
      delete body.store_code;
    } else if (table !== 'brd_houses' && !body.store_code && req.user?.storeCode) {
        body.store_code = req.user.storeCode;
    }
    // G17：wms_outbound/inbound 走 site_code 隔离 — 自动注入 site_code
    const sc: string | undefined = req.user?.storeCode;
    if ((table === 'wms_outbound' || table === 'wms_inbound') && !body.site_code && sc && sc.startsWith('SITE-')) {
      body.site_code = sc;
    }
    await this.assertWarehouseWriteScope(table, body, tableScope);
    if (table === 'wms_warehouses') {
      await this.wmsService.assertWarehouseOwnership(body);
    }

    // G31：自动注入 operator/picker/auditor/executor 默认 = 当前登录用户
    //   业务方原话："谁操作不就应该默认是谁吗？"
    //   G33 修：限定白名单表（之前对所有 generic-crud 表注入，导致主档表如
    //   brd_flocks 触发 AutoRepair 加列失败 → INSERT 异常 → 测试 fail）
    const currentUser: string = req.user?.username || '';
    const TABLES_WITH_OPERATOR: Record<string, string[]> = {
      wms_inbound:             ['operator'],
      wms_outbound:            ['operator', 'picker'],
      wms_transfer:            ['operator'],
      wms_stocktake:           ['operator', 'auditor'],
      wms_loss:                ['operator'],
      pkg_inbound:             ['operator'],
      brd_medication_records:  ['executor'],
      brd_vaccinations:        ['executor'],
      fin_cash_transactions:   ['operator'],
    };
    if (currentUser && TABLES_WITH_OPERATOR[table]) {
      for (const f of TABLES_WITH_OPERATOR[table]) {
        if (f === 'operator' || body[f] === undefined || body[f] === null || body[f] === '') {
          body[f] = currentUser;
        }
      }
    }

    if (table === 'wms_outbound') {
      if (tableScope) this.cls.set('dataScope', tableScope);
      return await this.wmsService.createStandaloneOutbound(body, req.user);
    }

    // Minimal safety check
    const fields = Object.keys(body);
    if (!fields.every((f) => /^[a-zA-Z0-9_]+$/.test(f))) {
      throw new BadRequestException('Security Violation: Invalid field names detected');
    }

    const result = await this.crudService.create(table, body).catch(this.eggSourceConfigError);
    if (table === 'brd_houses' && 'houseCode' in result && typeof result.houseCode === 'string') {
      return { code: 200, msg: result.msg, houseCode: result.houseCode };
    }
    return { code: 200, msg: result.msg };
  }

  private assertWarehouseDocumentKey(table: string, column: string): void {
    if (!isWarehouseDocument(table) || column === 'id') return;
    const documentKey = table === 'wms_inbound' ? 'task_no' : 'stocktake_no';
    if (column !== documentKey) throw new BadRequestException('库存单据须使用主键或单据号定位');
  }

  private async mutateWarehouseDraft(table: WarehouseDocument, idColumn: string, id: string,
    rowId: number | string, scope: DataScopeContext | null, change: 'remove' | Record<string, unknown>) {
    if (!this.entityManager) throw new ServiceUnavailableException('库存单据服务暂不可用');
    return this.entityManager.transaction(async manager => {
      const numberColumn = table === 'wms_inbound' ? 'task_no' : 'stocktake_no';
      const [row] = await manager.query(`SELECT id,warehouse_code,status,"${numberColumn}" AS document_no FROM "${table}"
        WHERE id=$1 AND "${idColumn}"=$2 FOR UPDATE`, [rowId, id]);
      if (!row) throw new BadRequestException('Record not found');
      this.assertWarehouseRowScope(table, row, scope);
      const status = String(row.status ?? '').trim().toUpperCase();
      const closed = table === 'wms_inbound' ? ['COMPLETED', 'CANCELLED'].includes(status) : status === 'APPROVED';
      if (closed) throw new ConflictException('已完成或已取消的库存单据不可修改或删除');
      const crud = new GenericCrudService(manager);
      if (change === 'remove') {
        if (table === 'wms_inbound' && row.document_no) {
          await manager.query('DELETE FROM wms_inbound_items WHERE task_no=$1', [row.document_no]);
        }
        return crud.remove(table, 'id', row.id);
      }
      return crud.update(table, 'id', row.id, change);
    });
  }

  @Put(':table/:idColumn/:id')
  async updateWithColumn(
    @Param('table') table: string,
    @Param('idColumn') idColumn: string,
    @Param('id') id: string,
    @Body() body: any,
    @Req() req: any,
  ) {
    this.checkTableAccess(table, req, 'PUT');
    this.assertWarehouseDocumentKey(table, idColumn);
    const tableScope = await this.resolveTableScope(table, req, 'PUT');
    const existing = await this.crudService.findOneByColumn(table, idColumn, id);
    if (!existing) {
      throw new BadRequestException('Record not found');
    }
    if (table==='sys_role' && (Object.prototype.hasOwnProperty.call(body,'status') || Object.prototype.hasOwnProperty.call(body,'role_id')
      || Object.prototype.hasOwnProperty.call(body,'role_code') && body.role_code!==existing.role_code)) {
      throw new ForbiddenException('角色编码固定，角色状态须通过角色与权限管理');
    }
    this.assertWarehouseRowScope(table, existing, tableScope);
    await this.assertBreedingWriteScope(table, existing, tableScope);
    const safeBody = table === 'wms_inbound'
      ? this.canonicalizeWmsInboundBody(this.filterBlockedFields(table, body))
      : this.filterBlockedFields(table, body);
    if (isWarehouseDocument(table) && Object.prototype.hasOwnProperty.call(safeBody, 'warehouse_code')
      && (typeof safeBody.warehouse_code !== 'string' || !safeBody.warehouse_code.trim())) {
      throw new BadRequestException('库存单据的仓库不能为空');
    }
    if (req.user?.username && Object.prototype.hasOwnProperty.call(body, 'operator')
      && ['wms_inbound', 'wms_transfer', 'wms_stocktake', 'wms_loss'].includes(table)) {
      safeBody.operator = req.user.username;
    }
    this.assertNoHouseOwnershipWrite(table, safeBody);
    await this.assertBreedingDestination(table, { ...existing, ...safeBody }, tableScope);
    await this.assertWarehouseWriteScope(table, safeBody, tableScope, false);
    if (table === 'wms_warehouses') {
      await this.wmsService.assertWarehouseOwnership(safeBody, existing);
    }

    if (table === 'wms_inbound' && safeBody.task_no !== undefined && safeBody.task_no !== existing.task_no) {
      throw new BadRequestException('入库任务单号不可更改');
    }
    if (table === 'wms_stocktake') {
      delete safeBody.store_code;
      if (typeof safeBody.status === 'string') safeBody.status = safeBody.status.trim().toUpperCase();
    }
    if (table === 'wms_stocktake' && (String(safeBody.status ?? '').trim().toUpperCase() === 'APPROVED'
      || (safeBody.stocktake_no !== undefined && safeBody.stocktake_no !== existing.stocktake_no))) {
      throw new BadRequestException('盘点或报损审批必须使用专用接口，单号不可更改');
    }

    if (table === 'wms_transfer' && Object.prototype.hasOwnProperty.call(safeBody, 'status')) {
      throw new BadRequestException('调拨状态必须通过专用 create/dispatch/receive/complete 接口流转');
    }
    
    const fields = Object.keys(safeBody);
    if (!fields.every((f) => /^[a-zA-Z0-9_]+$/.test(f)) || !/^[a-zA-Z0-9_]+$/.test(idColumn)) {
      throw new BadRequestException('Security Violation: Invalid field names detected');
    }

    if (this.isCompletingWmsInbound(table, existing, safeBody)) {
      const detailFields = { ...safeBody };
      delete detailFields.status;
      if (tableScope) {
        this.cls.set('dataScope', tableScope);
      }
      // Confirm against the saved receipt. Draft field changes belong to a
      // separate edit before confirmation, so the header cannot diverge after posting.
      const payload = this.buildWmsInboundConfirmPayload(existing, detailFields);
      // The strict flag forces the WMS service to resolve the persisted detail
      // row instead of accepting a caller-supplied identity that is not stored.
      const result = await this.wmsService.confirmInbound(payload, req.user, undefined, true, false, String(existing.id));
      return result;
    }

    if (this.isCompletingWmsOutbound(table, existing, safeBody)) {
      const detailFields = { ...safeBody };
      delete detailFields.status;
      if (tableScope) {
        this.cls.set('dataScope', tableScope);
      }
      const outboundNo = String(detailFields.outbound_no || existing.outbound_no || '').trim();
      if (!outboundNo) {
        throw new BadRequestException('wms_outbound outbound_no 必填，无法确认出库');
      }
      if (Object.keys(detailFields).length > 0) {
        await this.wmsService.updateStandaloneOutbound(outboundNo, detailFields, req.user);
      }
      return await this.wmsService.confirmStandaloneOutbound(outboundNo, req.user);
    }

    if (table === 'wms_outbound') {
      if (tableScope) this.cls.set('dataScope', tableScope);
      const outboundNo = String(safeBody.outbound_no || existing.outbound_no || '').trim();
      if (!outboundNo) {
        throw new BadRequestException('wms_outbound outbound_no 必填');
      }
      return await this.wmsService.updateStandaloneOutbound(outboundNo, safeBody, req.user);
    }

    const result = isWarehouseDocument(table)
      ? await this.mutateWarehouseDraft(table, idColumn, id, existing.id, tableScope, safeBody)
      : await this.crudService.update(table, idColumn, id, safeBody).catch(this.eggSourceConfigError);
    return { code: 200, msg: result.msg };
  }

  @Put(':table/:id')
  async update(
    @Param('table') table: string,
    @Param('id') id: string,
    @Body() body: any,
    @Req() req: any,
  ) {
    console.log(`[CTRL PUT] /${table}/${id} | body=${JSON.stringify(redactSensitive(body))} | user=${req.user?.username}`);
    return this.updateWithColumn(table, getPkColumn(table), id, body, req);
  }

  @Delete(':table/:idColumn/:id')
  async removeWithColumn(
    @Param('table') table: string,
    @Param('idColumn') idColumn: string,
    @Param('id') id: string,
    @Req() req: any,
  ) {
    this.checkTableAccess(table, req, 'DELETE');
    this.assertWarehouseDocumentKey(table, idColumn);
    if (!/^[a-zA-Z0-9_]+$/.test(idColumn)) {
      throw new BadRequestException('Security Violation: Invalid primary key column');
    }
    const tableScope = await this.resolveTableScope(table, req, 'DELETE');
    const existing = await this.crudService.findOneByColumn(table, idColumn, id);
    if (!existing) {
      throw new BadRequestException('Record not found');
    }
    this.assertWarehouseRowScope(table, existing, tableScope);
    if (table === 'wms_transfer') {
      throw new BadRequestException('调拨单保留库存审计事实，禁止通过 Generic CRUD 删除');
    }
    if (table==='sys_role') {
      if (!this.entityManager) throw new ServiceUnavailableException('角色配置服务暂不可用');
      return {code:200,msg:await removeEggSourceManagedRole(this.entityManager,idColumn,id,req.user)};
    }
    const result = isWarehouseDocument(table)
      ? await this.mutateWarehouseDraft(table, idColumn, id, existing.id, tableScope, 'remove')
      : await this.crudService.remove(table, idColumn, id).catch(this.eggSourceConfigError);
    return { code: 200, msg: result.msg };
  }

  @Delete(':table/:id')
  async remove(
    @Param('table') table: string,
    @Param('id') id: string,
    @Req() req: any,
  ) {
    return this.removeWithColumn(table, getPkColumn(table), id, req);
  }
}

function isWarehouseDocument(table: string): table is WarehouseDocument {
  return table === 'wms_inbound' || table === 'wms_stocktake';
}

function isInventoryFactTable(table: string): table is 'inv_batches' | 'inv_ledger' {
  return table === 'inv_batches' || table === 'inv_ledger';
}

// ── 主键列名映射（非 id 主键的表）──────────────────────────
function getPkColumn(table: string): string {
  const PK_MAP: Record<string, string> = {
    // 主数据
    brd_farms:        'farm_code',
    brd_houses:       'house_code',
    brd_flocks:       'flock_no',
    // 仓储
    wms_warehouses:   'warehouse_code',
    wms_locations:    'location_code',
    wms_zones:        'zone_code',
    // 采购
    prc_suppliers:    'supplier_code',
    // 门店
    mst_stores:       'store_code',
    // 产品
    mst_products:     'product_code',
    // 系统 RBAC（V3 单数表名，PK 多为 code 列）
    sys_role:         'role_code',
    sys_menu:         'menu_code',
    sys_user:         'user_id',
  };
  return PK_MAP[table] ?? 'id';
}
