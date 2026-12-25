/**
 * Phoenix ERP V3 — DataScopeService
 * RBAC-2 组织范围 + 数据范围解析
 * 2026-05-25
 */
import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import { ClsService } from 'nestjs-cls';
import { SysDataScopeEntity } from '../entities/sys-data-scope.entity';
import { SysUserOrgEntity } from '../entities/sys-user-org.entity';
import { SysUserProjectScopeEntity } from '../entities/sys-user-project-scope.entity';
import { SysUserWarehouseScopeEntity } from '../entities/sys-user-warehouse-scope.entity';
import { SysUserFarmScopeEntity } from '../entities/sys-user-farm-scope.entity'; // G4-E
import { SysOrganizationEntity } from '../entities/sys-organization.entity';
import { OrgOwnershipService } from './org-ownership.service';

export type ScopeLevel = 'SELF' | 'PROJECT' | 'COMPANY' | 'REGION' | 'GROUP';

export interface DataScopeContext {
  isGlobal: boolean;
  scopeLevel: ScopeLevel;
  allowedCompanyCodes: string[];
  /** Active company or region assignments, excluding ancestor-only master-data visibility. */
  allowedFinancialCompanyCodes?: string[];
  /** Explicit company bindings and authorized regional branches for financial reports. */
  reportCompanyCodes?: string[];
  /** Explicit company/region grants for farm records; excludes SITE parent-company projection. */
  allowedBreedingCompanyCodes?: string[];
  allowedExplicitBreedingCompanyCodes?: string[];
  /** Explicit SITE projections and verified extra farms for daily reports only. */
  allowedBreedingSiteCodes?: string[];
  allowedBreedingFarmCodes?: string[];
  allowedProjectCodes: string[];
  allowedWarehouseCodes: string[];
  allowedFarmCodes: string[]; // G4-E: FarmScope（在 CompanyScope 之下，与 Warehouse 同层）
  allowedSiteCodes: string[]; // G5-D: SiteScope（MDM-1 后 SITE 是独立维度，sys_user_orgs 含 SITE 类型行）
  userId: string;
}

// 范围等级排序（越大权限越宽松）
const SCOPE_RANK: Record<ScopeLevel, number> = {
  SELF: 0,
  PROJECT: 1,
  COMPANY: 2,
  REGION: 3,
  GROUP: 4,
};

// Cache only independently granted role GROUP contexts, after re-reading current role rules.
interface CacheEntry {
  context: DataScopeContext;
  expireAt: number;
}
const cache = new Map<string, CacheEntry>();

@Injectable()
export class DataScopeService {
  constructor(
    @InjectRepository(SysDataScopeEntity)
    private readonly dataScopeRepo: Repository<SysDataScopeEntity>,
    @InjectRepository(SysUserOrgEntity)
    private readonly userOrgRepo: Repository<SysUserOrgEntity>,
    @InjectRepository(SysUserProjectScopeEntity)
    private readonly userProjRepo: Repository<SysUserProjectScopeEntity>,
    @InjectRepository(SysUserWarehouseScopeEntity)
    private readonly userWhRepo: Repository<SysUserWarehouseScopeEntity>,
    @InjectRepository(SysUserFarmScopeEntity)
    private readonly userFarmRepo: Repository<SysUserFarmScopeEntity>, // G4-E
    @InjectRepository(SysOrganizationEntity)
    private readonly orgRepo: Repository<SysOrganizationEntity>,
    private readonly cls: ClsService,
    private readonly ownership: OrgOwnershipService,
  ) {}

  withManager(manager: EntityManager): DataScopeService {
    return new DataScopeService(
      manager.getRepository(SysDataScopeEntity), manager.getRepository(SysUserOrgEntity),
      manager.getRepository(SysUserProjectScopeEntity), manager.getRepository(SysUserWarehouseScopeEntity),
      manager.getRepository(SysUserFarmScopeEntity), manager.getRepository(SysOrganizationEntity),
      this.cls, new OrgOwnershipService(manager),
    );
  }

  async assertActiveHouseOwnership(houseCode: string) {
    const resolved = await this.ownership.resolveHouse(houseCode);
    const scope = this.cls.get('dataScope') as DataScopeContext | undefined;
    if (scope && !scope.isGlobal && !scope.allowedCompanyCodes.includes(resolved.companyCode)) {
      throw new BadRequestException(`无权接收鸡舍 ${houseCode} 的来源批次`);
    }
    return {
      farm_code: resolved.farmCode,
      company_code: resolved.companyCode,
      site_code: resolved.siteCode,
    };
  }

  /** Role GROUP is independent authority, but only while the role is ACTIVE.
   * Re-read before any cached global context; failures must never fall back to claims. */
  private async activeGroupRoleCodes(rules: Array<{ roleCode: string; scopeType: string }>, roles: string[]): Promise<Set<string>> {
    const candidates = [...new Set(rules.filter(rule => rule.scopeType === 'GROUP' && roles.includes(rule.roleCode)).map(rule => rule.roleCode))];
    if (!candidates.length) return new Set();
    const rows: Array<{ role_code: string }> = await this.dataScopeRepo.manager.query(
      "SELECT role_code FROM sys_role WHERE role_code = ANY($1::text[]) AND status = 'ACTIVE'", [candidates],
    );
    return new Set(rows.map(row => row.role_code));
  }

  /**
   * 解析用户在指定菜单下的数据范围
   * 1. ROLE_ADMIN → isGlobal=true（不查DB）
   * 2. 每次查询当前 sys_data_scopes；独立角色 GROUP 须实时为 ACTIVE 才可复用全局 context
   * 3. 组织授权每次重算，绑定及祖先必须处于 ACTIVE 根树中
   * 4. ACTIVE GROUP 绑定 → isGlobal=true；其余 → 展开 org codes
   * 5. 追加独立 project/warehouse/farm 授权；不从 storeCode 推导范围
   */
  async resolve(
    userId: string,
    roles: string[],
    menuCode: string,
    permsVersion?: number,
    boundToOrganizations = false,
  ): Promise<DataScopeContext> {
    if (!userId?.trim()) throw new ForbiddenException('DATA_SCOPE_IDENTITY_REQUIRED');
    // ROLE_ADMIN 直接全局
    if (roles.includes('ROLE_ADMIN')) {
      return {
        isGlobal: true,
        scopeLevel: 'GROUP',
        allowedCompanyCodes: [],
        allowedProjectCodes: [],
        allowedWarehouseCodes: [],
        allowedFarmCodes: [], // G4-E
        allowedSiteCodes: [], // G5-D
        userId,
      };
    }

    const cacheKey = `${userId}:${[...roles].sort().join(',')}:${menuCode}:${permsVersion ?? 'legacy'}`;
    // Re-read role rules and organization grants before reuse. A disabled organization
    // must revoke access even for a versionless token or a different API process.

    // 查 sys_data_scopes：取当前角色集合中匹配该菜单的最高 scope_type
    const scopeRules = await this.dataScopeRepo.find({
      where: { enabled: true, moduleCode: menuCode },
    });

    const activeGroups = await this.activeGroupRoleCodes(scopeRules, roles);
    let topLevel: ScopeLevel = 'SELF';
    for (const rule of scopeRules) {
      if (roles.includes(rule.roleCode) && (rule.scopeType !== 'GROUP' || activeGroups.has(rule.roleCode))) {
        if (SCOPE_RANK[rule.scopeType] > SCOPE_RANK[topLevel]) {
          topLevel = rule.scopeType;
        }
      }
    }

    // GROUP → 全局
    if (topLevel === 'GROUP' && !boundToOrganizations) {
      const cached = cache.get(cacheKey);
      if (cached && cached.expireAt > Date.now()) return cached.context;
      const ctx: DataScopeContext = {
        isGlobal: true,
        scopeLevel: 'GROUP',
        allowedCompanyCodes: [],
        allowedProjectCodes: [],
        allowedWarehouseCodes: [],
        allowedFarmCodes: [], // G4-E
        allowedSiteCodes: [], // G5-D
        userId,
      };
      this._setCache(cacheKey, ctx);
      return ctx;
    }

    // 展开组织范围
    const userIdNum = parseInt(userId, 10);
    // 使用 raw JOIN 查询（避免 TypeORM relations 依赖）
    // G5-D：增加 org_type 与 site_code（业务 SITE 维度），让 SITE 类型组织绑定能进入 scope
    const userOrgRows: Array<{
      org_id: number; is_primary: boolean; data_scope_level: string;
      company_code: string | null; project_code: string | null;
      warehouse_code: string | null; parent_id: number | null;
      parent_type: string | null; org_status: string; org_type: string | null; site_code: string | null; org_code: string;
    }> = await this.orgRepo.manager.query(`
      WITH RECURSIVE active_orgs AS (
        SELECT id FROM sys_organizations WHERE status = 'ACTIVE' AND parent_id IS NULL
        UNION
        SELECT child.id FROM sys_organizations child
        JOIN active_orgs parent ON child.parent_id = parent.id
        WHERE child.status = 'ACTIVE'
      )
      SELECT uo.org_id, uo.is_primary, uo.data_scope_level,
             o.company_code, o.project_code, o.warehouse_code, o.parent_id,
             o.status AS org_status, o.org_type, o.site_code, o.org_code, parent_org.org_type AS parent_type
      FROM sys_user_orgs uo
      JOIN sys_organizations o ON o.id = uo.org_id
      JOIN active_orgs active ON active.id = o.id
      LEFT JOIN sys_organizations parent_org ON parent_org.id = o.parent_id
      WHERE uo.user_id = $1
    `, [userIdNum]);

    // G124 修复：isGlobal 原仅看 sys_data_scopes 角色规则，忽略了 sys_user_orgs 绑定的
    //   data_scope_level。G114 给部门绑定(DEPT-HQ-*)显式授 GROUP 范围的用户(郭大鹏/刘杰/
    //   刘汉涛/王乐金/范镇豪)，因角色无 GROUP 规则 → 非全局 + 部门展开无公司 → 公司级主数据
    //   (客户/项目/资金账户)被 DENY 看空。绑定的 GROUP 范围是权威 per-user 授权 → 视为全局。
    if (!boundToOrganizations && userOrgRows.some((r) => r.org_status === 'ACTIVE' && r.data_scope_level === 'GROUP')) {
      const ctx: DataScopeContext = {
        isGlobal: true,
        scopeLevel: 'GROUP',
        allowedCompanyCodes: [],
        allowedProjectCodes: [],
        allowedWarehouseCodes: [],
        allowedFarmCodes: [],
        allowedSiteCodes: [],
        userId,
      };
      return ctx;
    }

    const companyCodes = new Set<string>();
    // Financial authority must originate at a company or business unit, never a site projection.
    const financialCompanyCodes = new Set<string>();
    const reportCompanyCodes = new Set<string>();
    const breedingCompanyCodes = new Set<string>();
    const explicitBreedingCompanyCodes = new Set<string>();
    const breedingSiteCodes = new Set<string>();
    const projectCodes = new Set<string>();
    const warehouseCodes = new Set<string>();
    const siteCodes = new Set<string>();  // G5-D

    if (userOrgRows.length > 0) {
      for (const row of userOrgRows) {
        const activeBinding = row.org_status === 'ACTIVE';
        const explicitCompany = activeBinding && row.org_type === 'COMPANY';
        const regionalReport = topLevel === 'REGION' && ['REGION', 'BU'].includes(row.data_scope_level);
        const companyTree = activeBinding && (row.org_type === 'BU' || (!boundToOrganizations && row.org_type === 'GROUP'));
        if (row.company_code) {
          companyCodes.add(row.company_code);
          if (explicitCompany) {
            financialCompanyCodes.add(row.company_code);
            if (['COMPANY', 'REGION'].includes(row.data_scope_level) && row.company_code.trim()
              && row.company_code !== 'ALL') reportCompanyCodes.add(row.company_code);
            breedingCompanyCodes.add(row.company_code);
            explicitBreedingCompanyCodes.add(row.company_code);
          }
        }
        if (row.project_code) projectCodes.add(row.project_code);
        if (row.warehouse_code) warehouseCodes.add(row.warehouse_code);
        // G5-D：SITE 类型组织绑定 → 用 org_code（如 'SITE-MENGSAI-LAYER'）作为 site_code
        if (row.org_type === 'SITE') {
          siteCodes.add(row.org_code);
          if (activeBinding) breedingSiteCodes.add(row.org_code);
        } else if (row.site_code) siteCodes.add(row.site_code); // 兼容 SITE 字段

        // REGION 级别：展开同一父节点下所有子公司
        if (topLevel === 'REGION' && !boundToOrganizations && row.parent_id) {
          const siblings = await this.orgRepo.find({
            where: { parentId: row.parent_id, status: 'ACTIVE' },
          });
          for (const s of siblings) {
            if (s.companyCode) {
              companyCodes.add(s.companyCode);
              if (explicitCompany && s.orgType === 'COMPANY') {
                // Siblings under the GROUP root need separate financial grants.
                if (row.parent_type === 'BU') {
                  financialCompanyCodes.add(s.companyCode);
                  if (regionalReport) reportCompanyCodes.add(s.companyCode);
                }
                breedingCompanyCodes.add(s.companyCode);
              }
            }
          }
        }

        // Phase B 增强：BU 级别展开——向下穿透到 COMPANY 子节点
        // 当 org 节点本身无 company_code（如 BU-AGRI 这类事业群节点）时，
        // 查找其下所有 COMPANY 类型子节点，收集它们的 company_code
        if (!row.company_code && row.org_id) {
          const childCompanies = await this.orgRepo.manager.query(`
            SELECT company_code FROM sys_organizations
            WHERE parent_id = $1 AND org_type = 'COMPANY' AND status = 'ACTIVE'
              AND company_code IS NOT NULL
          `, [row.org_id]);
          for (const c of childCompanies) {
            if (c.company_code) {
              companyCodes.add(c.company_code);
              if (companyTree) breedingCompanyCodes.add(c.company_code);
              if (companyTree && row.org_type === 'BU') {
                financialCompanyCodes.add(c.company_code);
                if (regionalReport) reportCompanyCodes.add(c.company_code);
              }
            }
          }
          // 如果还是空（GROUP/HQ 节点），再向下一层
          if (childCompanies.length === 0) {
            const grandChildren = await this.orgRepo.manager.query(`
              SELECT o2.company_code, o1.org_type AS parent_type FROM sys_organizations o1
              JOIN sys_organizations o2 ON o2.parent_id = o1.id
              WHERE o1.parent_id = $1 AND o1.status = 'ACTIVE' AND o2.org_type = 'COMPANY'
                AND o2.status = 'ACTIVE' AND o2.company_code IS NOT NULL
            `, [row.org_id]);
            for (const c of grandChildren) {
              if (c.company_code) {
                companyCodes.add(c.company_code);
                if (companyTree) breedingCompanyCodes.add(c.company_code);
                if (companyTree && row.org_type === 'BU' && c.parent_type === 'BU') {
                  financialCompanyCodes.add(c.company_code);
                  if (regionalReport) reportCompanyCodes.add(c.company_code);
                }
              }
            }
          }

          // G125 修复：SITE/DEPT 等"公司之下"的节点 company_code 为 null，向上回溯到最近的
          //   COMPANY 祖先，把所属公司加入范围。Why：仓库/客户/供应商等主数据**本身只有公司
          //   维度**（无 site 列），场站/部门员工就是公司员工，对这类只到公司粒度的主数据，唯一
          //   合理范围即公司级；且菜单权限是第一道闸（宋守江只有仓库主数据菜单，DataScope 仅在
          //   已授权类型内做行过滤），故上卷安全。与上面"向下穿透"互补：向下治 BU/集团（公司之上），
          //   向上治 SITE/DEPT（公司之下）。实证：宋守江(孟赛场仓储经理)仓库主数据 0→公司全量。
          const ancestorCompany = await this.orgRepo.manager.query(`
            WITH RECURSIVE up AS (
              SELECT id, parent_id, company_code, org_type
                FROM sys_organizations WHERE id = $1
              UNION ALL
              SELECT o.id, o.parent_id, o.company_code, o.org_type
                FROM sys_organizations o JOIN up ON o.id = up.parent_id
            )
            SELECT company_code FROM up
            WHERE company_code IS NOT NULL AND org_type = 'COMPANY'
            LIMIT 1
          `, [row.org_id]);
          for (const c of ancestorCompany) {
            if (c.company_code) {
              companyCodes.add(c.company_code);
              // Ancestor company is a master-data projection, not a daily-report grant.
            }
          }
        }
      }
    }
    // G76：store_code 已降级为 POS 门店行级隔离专用，**不再**作为 DataScope 公司范围回退。
    //   无 sys_user_orgs 绑定的用户 → 空 companyCodes（= 拒绝全部，isGlobal=false）。
    //   全局/跨公司访问只认：ROLE_ADMIN（见上 line ~79）或 sys_data_scopes 的 GROUP 规则，
    //   或在组织树显式绑 GROUP/多公司节点；而**不再**靠 store_code='ALL' 静默全局。
    //   —— 杜绝"新建用户默认 store_code='ALL' → 越权看所有公司"的安全洞（用户范围唯一源=组织绑定）。

    // 追加额外项目/仓库授权
    const extraProjects = await this.userProjRepo.find({ where: { userId: userIdNum } });
    extraProjects.forEach((ep) => projectCodes.add(ep.projectCode));

    // A 阶段：SITE 用户不再继承公司全仓。其范围只能来自“所属 SITE 的 ACTIVE
    // OPERATIONAL 仓 ∩ sys_user_warehouse_scopes”；没有显式授权即保持空集合。
    // COMPANY/REGION 等非 SITE 绑定继续沿用公司操作仓全量，语义不变。
    const hasSiteBinding = siteCodes.size > 0;
    if (!boundToOrganizations && companyCodes.size > 0 && !hasSiteBinding) {
      const companyWarehouseRows: Array<{ warehouse_code: string | null }> =
        await this.orgRepo.manager.query(`
          SELECT warehouse_code
          FROM wms_warehouses
          WHERE company_code = ANY($1)
            AND warehouse_code IS NOT NULL
            AND COALESCE(status, 'ACTIVE') NOT IN ('DISABLED', 'INACTIVE', 'DELETED')
            AND domain = 'OPERATIONAL'
        `, [[...companyCodes]]).catch(() => []);
      for (const row of companyWarehouseRows) {
        if (row.warehouse_code) warehouseCodes.add(row.warehouse_code);
      }
    }

    const extraWarehouses = await this.userWhRepo.find({ where: { userId: userIdNum } });
    const explicitWarehouseCodes = [...new Set(extraWarehouses.map((ew) => ew.warehouseCode).filter(Boolean))];
    if (explicitWarehouseCodes.length > 0) {
      const operationalRows: Array<{ warehouse_code: string }> = await this.orgRepo.manager.query(`
        SELECT warehouse_code FROM wms_warehouses
        WHERE warehouse_code = ANY($1)
          AND domain = 'OPERATIONAL'
          ${boundToOrganizations ? '' : "AND COALESCE(status, 'ACTIVE') NOT IN ('DISABLED', 'INACTIVE', 'DELETED')"}
          ${hasSiteBinding ? (boundToOrganizations ? "AND (site_code = ANY($2) OR NULLIF(site_code,'') IS NULL)" : 'AND site_code = ANY($2)') : ''}
      `, hasSiteBinding ? [explicitWarehouseCodes, [...siteCodes]] : [explicitWarehouseCodes]);
      operationalRows.forEach((row) => warehouseCodes.add(row.warehouse_code));
    }

    // G4-E：追加场站授权
    const farmCodes = new Set<string>();
    const breedingFarmCodes = new Set<string>();
    const extraFarms = await this.userFarmRepo.find({ where: { userId: userIdNum } });
    const explicitlyGrantedFarmCodes = [...new Set(extraFarms.map((ef) => ef.farmCode).filter(Boolean))];
    if (explicitlyGrantedFarmCodes.length > 0) {
      const activeFarms: Array<{ farm_code: string }> = await this.orgRepo.manager.query(`
        SELECT farm_code
        FROM ${OrgOwnershipService.FARM_TABLE}
        WHERE farm_code = ANY($1)
          AND status = 'ACTIVE'
      `, [explicitlyGrantedFarmCodes]);
      activeFarms.forEach((farm) => { farmCodes.add(farm.farm_code); breedingFarmCodes.add(farm.farm_code); });
    }

    // 方案 A：SITE 仅是 FARM 的组织树投影。保留 allowedSiteCodes 给历史消费方，
    // 同时把有效 SITE 绑定映射为 ACTIVE farm 范围；未映射保持空，严格 fail-closed。
    if (siteCodes.size > 0) {
      const projectedFarmCodes = await this.ownership.resolveFarmCodesBySiteCodes([...siteCodes]);
      projectedFarmCodes.forEach((farmCode) => farmCodes.add(farmCode));
      if ([...siteCodes].every(code => breedingSiteCodes.has(code))) {
        projectedFarmCodes.forEach(farmCode => breedingFarmCodes.add(farmCode));
      } else if (breedingSiteCodes.size > 0) {
        const explicitSiteFarms = await this.ownership.resolveFarmCodesBySiteCodes([...breedingSiteCodes]);
        explicitSiteFarms.forEach(farmCode => breedingFarmCodes.add(farmCode));
      }
    }

    const ctx: DataScopeContext = {
      isGlobal: false,
      scopeLevel: topLevel,
      allowedCompanyCodes: [...companyCodes],
      allowedFinancialCompanyCodes: [...financialCompanyCodes],
      reportCompanyCodes: [...reportCompanyCodes].filter(code => code.trim() && code !== 'ALL'),
      allowedBreedingCompanyCodes: [...breedingCompanyCodes],
      allowedExplicitBreedingCompanyCodes: [...explicitBreedingCompanyCodes],
      allowedBreedingSiteCodes: [...breedingSiteCodes],
      allowedBreedingFarmCodes: [...breedingFarmCodes],
      allowedProjectCodes: [...projectCodes],
      allowedWarehouseCodes: [...warehouseCodes],
      allowedFarmCodes: [...farmCodes], // G4-E
      allowedSiteCodes: [...siteCodes], // G5-D
      userId,
    };
    return ctx;
  }

  /** Bounded candidate projection of resolve(): company + warehouse only, five reads for the whole page, plus one live role lookup when GROUP rules match.
   * No authorization cache: edits take effect on the next candidate request. Confirm still calls resolve(). */
  async eligibleWarehouseRecipients(users:Array<{code:string;roles:string[]}>,menuCode:string,company:string,warehouse:string):Promise<Set<string>> {
    if(!users.length)return new Set();
    if(users.length>100)throw new BadRequestException('RECIPIENT_PAGE_TOO_LARGE');
    const ids=users.map(u=>u.code),db=this.orgRepo.manager;
    const [rules,orgs,bindings,warehouses,extras]=await Promise.all([
      this.dataScopeRepo.find({where:{enabled:true,moduleCode:menuCode}}),
      db.query('SELECT id,parent_id,company_code,warehouse_code,site_code,org_code,org_type,status FROM sys_organizations'),
      db.query('SELECT user_id,org_id,data_scope_level FROM sys_user_orgs WHERE user_id=ANY($1::bigint[])',[ids]),
      db.query("SELECT warehouse_code,company_code,site_code FROM wms_warehouses WHERE COALESCE(status,'ACTIVE') NOT IN ('DISABLED','INACTIVE','DELETED') AND domain='OPERATIONAL'"),
      db.query('SELECT user_id,warehouse_code FROM sys_user_warehouse_scopes WHERE user_id=ANY($1::bigint[])',[ids]),
    ]);
    const activeGroups = await this.activeGroupRoleCodes(rules, [...new Set(users.flatMap(user => user.roles))]);
    const byId=new Map(orgs.map((o:any)=>[String(o.id),o]));const allowed=new Set<string>();
    // Match resolve(): only ACTIVE paths rooted in an ACTIVE root grant organization access.
    // Orphans and cycles are never added; independently assigned role/farm grants stay separate.
    const activeIds = new Set<string>();
    let changed = true;
    while (changed) {
      changed = false;
      for (const org of orgs) {
        if (org.status === 'ACTIVE' && !activeIds.has(String(org.id))
          && (org.parent_id == null || activeIds.has(String(org.parent_id)))) {
          activeIds.add(String(org.id)); changed = true;
        }
      }
    }

    for(const user of users){
      const own=bindings.filter((b:any)=>String(b.user_id)===user.code && activeIds.has(String(b.org_id))),roles=user.roles;
      let top:ScopeLevel='SELF';for(const rule of rules)if(roles.includes(rule.roleCode)&&(rule.scopeType!=='GROUP'||activeGroups.has(rule.roleCode))&&SCOPE_RANK[rule.scopeType]>SCOPE_RANK[top])top=rule.scopeType;
      if(roles.includes('ROLE_ADMIN')||top==='GROUP'||own.some((b:any)=>b.data_scope_level==='GROUP')){allowed.add(user.code);continue;}
      const companies=new Set<string>(),sites=new Set<string>(),wh=new Set<string>();
      for(const binding of own){const row:any=byId.get(String(binding.org_id));if(!row)continue;
        if(row.company_code)companies.add(row.company_code);if(row.warehouse_code)wh.add(row.warehouse_code);
        if(row.org_type==='SITE')sites.add(row.org_code);else if(row.site_code)sites.add(row.site_code);
        if(top==='REGION'&&row.parent_id)for(const o of orgs)if(String(o.parent_id)===String(row.parent_id)&&activeIds.has(String(o.id))&&o.company_code)companies.add(o.company_code);
        if(!row.company_code){
          const children=orgs.filter((o:any)=>String(o.parent_id)===String(row.id)&&o.org_type==='COMPANY'&&activeIds.has(String(o.id))&&o.company_code);
          for(const o of children)companies.add(o.company_code);
          if(!children.length)for(const o of orgs){const parent:any=byId.get(String(o.parent_id));if(parent&&String(parent.parent_id)===String(row.id)&&o.org_type==='COMPANY'&&activeIds.has(String(o.id))&&o.company_code)companies.add(o.company_code);}
          let parent:any=row;const visited=new Set<string>();while(parent&&!visited.has(String(parent.id))){visited.add(String(parent.id));if(parent.org_type==='COMPANY'&&parent.company_code){companies.add(parent.company_code);break;}parent=byId.get(String(parent.parent_id));}
        }
      }
      if(!sites.size)for(const w of warehouses)if(companies.has(w.company_code))wh.add(w.warehouse_code);
      for(const e of extras)if(String(e.user_id)===user.code&&warehouses.some((w:any)=>w.warehouse_code===e.warehouse_code&&(!sites.size||sites.has(w.site_code))))wh.add(e.warehouse_code);
      if(companies.has(company)&&wh.has(warehouse))allowed.add(user.code);
    }
    return allowed;
  }

  /** 清除指定用户的所有缓存（权限变更时调用） */
  invalidate(userId: string): void {
    for (const key of cache.keys()) {
      if (key.startsWith(`${userId}:`)) {
        cache.delete(key);
      }
    }
  }

  /** 从 CLS 读取当前请求的 DataScopeContext */
  getFromCls(): DataScopeContext | undefined {
    return this.cls.get<DataScopeContext | undefined>('dataScope');
  }

  private _setCache(key: string, ctx: DataScopeContext): void {
    // Only independent role GROUP contexts are stored; live role rules are checked
    // before lookup. Organization-derived access is deliberately never cached.
    cache.set(key, { context: ctx, expireAt: Date.now() + 120_000 });
  }
}
