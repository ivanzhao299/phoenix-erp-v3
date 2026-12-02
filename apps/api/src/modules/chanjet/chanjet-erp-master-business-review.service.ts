import { lockMaterialName } from '../master-data/material-name-lock';
import { SkuPolicy } from '../product-master/services/sku-policy';
import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { createHash } from 'crypto';
import { DataSource, QueryRunner } from 'typeorm';
import { SkuWriter } from '../product-master/services/sku-writer';

export const CHANJET_ERP_MASTER_APPLY_TOKEN = 'APPROVE_CHANJET_ERP_MASTER_MAPPING';
export const CHANJET_ERP_MASTER_REVIEW_ACTION = 'CHANJET_ERP_MAP_APPLY';

export type ChanjetErpMasterReviewDecision = 'MAP_EXISTING' | 'CREATE_MASTER' | 'HOLD';

type SourceMappingRow = {
  id: string;
  mapping_type: string;
  book_id: string;
  company_code: string;
  company_name: string;
  chanjet_id: string;
  chanjet_code: string;
  chanjet_name: string;
  raw_data: Record<string, unknown> | null;
};

type ExistingMaster = {
  code: string;
  name: string;
  companyCode: string;
  currencyCode?: string;
  accountType?: string;
  bankName?: string;
  accountNo?: string;
  operationType?: string;
  targetTable: string;
  targetEntityType?: string;
  baseUom?: string;
  farmCode?: string;
  siteCode?: string;
  projectCode?: string;
};

type ProductEvidence = {
  bookId: string;
  productCode: string;
  productName: string;
  evidenceCount: number;
  baseUoms: string[];
  specs: string[];
};

type DepartmentOperationalEvidence = {
  bookId: string;
  departmentId: string;
  evidenceCount: number;
  finishedGoodsStockInCount: number;
  materialStockOutCount: number;
  otherStockOutCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
};

const HOUSE_SITE_PREFIXES: Record<string, string> = {
  'SITE-MENGSAI-LAYER': 'MS',
  'SITE-DONGPENG-LAYER': 'DP',
};

export type ChanjetErpMasterReviewCandidate = {
  mappingId: string;
  mappingType: string;
  bookId: string;
  companyCode: string;
  companyName: string;
  chanjetId: string;
  chanjetCode: string;
  chanjetName: string;
  decision: ChanjetErpMasterReviewDecision;
  targetTable: string;
  targetCode: string;
  targetName: string;
  targetEntityType: string;
  evidence: string[];
  blockers: string[];
  createPayload: Record<string, unknown> | null;
};

export type ChanjetErpMasterBusinessReviewPlan = {
  generatedAt: string;
  reviewHash: string;
  decision: 'READY_TO_APPLY' | 'HOLD';
  summary: {
    total: number;
    actionable: number;
    mapExisting: number;
    createMaster: number;
    hold: number;
    byMappingType: Record<string, Record<ChanjetErpMasterReviewDecision, number>>;
  };
  candidates: ChanjetErpMasterReviewCandidate[];
  guardrails: {
    systemBusinessReview: true;
    exactCompanyBoundary: true;
    fuzzyMapping: false;
    chanjetWrite: false;
    financialBalanceImport: false;
    inventoryFactImport: false;
    ambiguousRowsHeld: true;
    authoritySource: 'CHANJET';
    activeSyncDirection: 'CHANJET_TO_ERP';
    erpMasterWrite: true;
    reverseWriteCapability: 'READY_BUT_LOCKED';
    bidirectionalContractReady: true;
  };
};

const REVIEWED_MAPPING_TYPES = [
  'CASH_ACCOUNT',
  'PROJECT',
  'WAREHOUSE',
  'DEPARTMENT',
  'PRODUCT',
  'UOM',
];

function normalized(value: unknown): string {
  return String(value || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\-_/（）()·.，,]/g, '');
}

function compactAccountNo(value: unknown): string {
  return String(value || '').replace(/[^0-9a-z]/gi, '').toUpperCase();
}

function safeCodePart(value: unknown, fallback: string): string {
  const safe = String(value || '')
    .normalize('NFKC')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  return safe || fallback;
}

function companyAlias(companyCode: string): string {
  if (companyCode.endsWith('-AGRI')) return 'AGRI';
  if (companyCode.endsWith('-XINGCHI')) return 'XINGCHI';
  if (companyCode.endsWith('-FOOD')) return 'FOOD';
  return safeCodePart(companyCode, 'COMP').slice(-16);
}

function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 12).toUpperCase();
}

function canonicalBaseUom(value: unknown): string {
  const unit = String(value || '').normalize('NFKC').trim();
  if (/^(kg|KG|公斤|千克)$/.test(unit)) return '公斤';
  if (/^(l|L|升|公升)$/.test(unit)) return '升';
  if (/^(pcs?|PCS?|枚)$/.test(unit)) return '枚';
  if (/^(个)$/.test(unit)) return '个';
  return unit;
}

function uniqueCanonicalUoms(values: string[]): string[] {
  return [...new Set(values.map(canonicalBaseUom).filter(Boolean))].sort();
}

function inferMaterialType(name: string): string {
  if (/料|玉米|豆粕|米糠|石粉|鱼粉|麸皮|豆油|碳酸氢[钠纳]/.test(name)) return 'FEED_RAW';
  if (/箱|托|袋|筐|包装|标签|胶带/.test(name)) return 'PACKAGING';
  if (
    /疫苗|新城疫|流感|二联|四系|稀释液|霉素|环素|菌素|沙星|头孢|卡巴|葡萄糖|注射液|口服液|可溶性粉|药|多维|消毒/.test(name)
  ) return 'VET_DRUG';
  if (/纸|笔|文件夹|档案袋|办公/.test(name)) return 'OFFICE';
  if (/灯|泵|管|机|设备|配件|皮带/.test(name)) return 'EQUIPMENT';
  return 'OTHER';
}

function eggDimensions(name: string): { gradeCode: string; specCode: string } | null {
  if (!/蛋/.test(name) || /蛋鸡|鸡蛋料|蛋托|蛋筐|蛋箱|蛋白/.test(name)) return null;
  const grade = name.match(/([0-5])号/);
  const gradeCode = grade ? `CJ_G${grade[1]}` : 'CJ_GX';
  const dimensions = [
    /红/.test(name) ? 'RED' : /粉/.test(name) ? 'PINK' : 'NAT',
    /破损|破蛋/.test(name) ? 'BRK'
      : /脏/.test(name) ? 'DRT'
        : /水洗/.test(name) ? 'WSH'
          : /变蛋/.test(name) ? 'PRS'
            : /咸/.test(name) ? 'SLT'
              : 'STD',
  ];
  return { gradeCode, specCode: `CJ_${dimensions.join('_')}` };
}

function rawRecord(rawData: Record<string, unknown> | null): Record<string, unknown> {
  return rawData && typeof rawData === 'object' ? rawData : {};
}

function proposalGapClass(rawData: Record<string, unknown> | null): string {
  const proposal = rawRecord(rawData).erpMasterGapProposal;
  if (!proposal || typeof proposal !== 'object') return '';
  return String((proposal as Record<string, unknown>).gapClass || '');
}

function inferCashAccountType(name: string, rawData: Record<string, unknown>): string {
  if (/微信|支付宝/.test(name)) return 'VIRTUAL';
  if (/现金|备用金/.test(name)) return 'CASH';
  const accountNo = compactAccountNo(rawData.accountNo);
  const bankName = String(rawData.openingBank || '').trim();
  if (accountNo && accountNo !== '0' && bankName && bankName !== '--') return 'BANK';
  if (/银行|账户|LDB|BCEL/i.test(name) && bankName && bankName !== '--') return 'BANK';
  return '';
}

function inferWarehouseType(name: string): string {
  if (/冷库/.test(name)) return 'COLD_STORAGE';
  if (/粮仓/.test(name)) return 'RAW_MATERIAL';
  return 'GENERAL';
}

function reviewHash(candidates: ChanjetErpMasterReviewCandidate[]): string {
  const canonical = candidates
    .map((candidate) => ({
      mappingId: candidate.mappingId,
      mappingType: candidate.mappingType,
      bookId: candidate.bookId,
      chanjetId: candidate.chanjetId,
      companyCode: candidate.companyCode,
      decision: candidate.decision,
      targetTable: candidate.targetTable,
      targetCode: candidate.targetCode,
      createPayload: candidate.createPayload,
      blockers: candidate.blockers,
    }))
    .sort((left, right) => left.mappingId.localeCompare(right.mappingId));
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

function findExactMaster(
  source: SourceMappingRow,
  masters: ExistingMaster[],
  options: { currencyCode?: string; accountNo?: string } = {},
): { master?: ExistingMaster; ambiguous: boolean; evidence: string[] } {
  const sameCompany = masters.filter((master) => master.companyCode === source.company_code);
  const sourceName = normalized(source.chanjet_name);
  const sourceAccountNo = compactAccountNo(options.accountNo);
  const matches = sameCompany.filter((master) => {
    if (options.currencyCode && master.currencyCode !== options.currencyCode) return false;
    const targetAccountNo = compactAccountNo(master.accountNo);
    if (sourceAccountNo && targetAccountNo && sourceAccountNo === targetAccountNo) return true;
    return sourceName !== '' && normalized(master.name) === sourceName;
  });
  return {
    master: matches.length === 1 ? matches[0] : undefined,
    ambiguous: matches.length > 1,
    evidence: matches.length === 1
      ? [
          sourceAccountNo && compactAccountNo(matches[0].accountNo) === sourceAccountNo
            ? 'same company + currency + exact account number'
            : 'same company + exact normalized name',
        ]
      : [],
  };
}

function holdCandidate(source: SourceMappingRow, blockers: string[], evidence: string[] = []): ChanjetErpMasterReviewCandidate {
  return {
    mappingId: source.id,
    mappingType: source.mapping_type,
    bookId: source.book_id,
    companyCode: source.company_code,
    companyName: source.company_name,
    chanjetId: source.chanjet_id,
    chanjetCode: source.chanjet_code,
    chanjetName: source.chanjet_name,
    decision: 'HOLD',
    targetTable: '',
    targetCode: '',
    targetName: '',
    targetEntityType: '',
    evidence,
    blockers,
    createPayload: null,
  };
}

@Injectable()
export class ChanjetErpMasterBusinessReviewService {
  constructor(@InjectDataSource() private readonly ds: DataSource) {}

  async plan(): Promise<ChanjetErpMasterBusinessReviewPlan> {
    const [
      sources,
      cashAccounts,
      projects,
      warehouses,
      companyOrganizations,
      departments,
      stores,
      houses,
      breedingSites,
      productMasters,
      productEvidence,
      departmentOperationalEvidence,
    ] = await Promise.all([
      this.loadSourceMappings(),
      this.loadCashAccounts(),
      this.loadProjects(),
      this.loadWarehouses(),
      this.loadCompanyOrganizations(),
      this.loadDepartments(),
      this.loadStores(),
      this.loadHouses(),
      this.loadBreedingSites(),
      this.loadProductMasters(),
      this.loadProductEvidence(),
      this.loadDepartmentOperationalEvidence(),
    ]);

    const genericWarehouseNamesByCompany = new Map<string, number>();
    for (const source of sources.filter((item) => item.mapping_type === 'WAREHOUSE')) {
      if (proposalGapClass(source.raw_data) !== 'WAREHOUSE_MASTER_CANDIDATE') continue;
      if (/^(总仓|总库)$/.test(source.chanjet_name.trim())) {
        genericWarehouseNamesByCompany.set(
          source.company_code,
          (genericWarehouseNamesByCompany.get(source.company_code) || 0) + 1,
        );
      }
    }

    const candidates = sources.map((source) => this.reviewSource(
      source,
      {
        cashAccounts,
        projects,
        warehouses,
        companyOrganizations,
        departments,
        stores,
        houses,
        breedingSites,
        productMasters,
        productEvidence,
        departmentOperationalEvidence,
        genericWarehouseNamesByCompany,
      },
    ));
    // Candidate dimensions must be governed ACTIVE masters before review can authorize creation.
    // Do not invent CJ_* grade/spec records as a side effect of a financial integration.
    for (const candidate of candidates) {
      if (candidate.decision !== 'CREATE_MASTER' || candidate.targetTable !== 'product_skus') continue;
      const payload = candidate.createPayload || {};
      try {
        const { problems } = await SkuWriter.checkReferences(this.ds, {
          product_code: payload.productCode, grade_code: payload.gradeCode, spec_code: payload.specCode,
        });
        if (problems.length) {
          candidate.decision = 'HOLD';
          candidate.blockers.push(...problems.map(problem => `SKU_ACTIVE_REFERENCE_REQUIRED:${problem}`));
        }
      } catch {
        candidate.decision = 'HOLD';
        candidate.blockers.push('SKU_REFERENCE_CHECK_UNAVAILABLE');
      }
    }
    const byMappingType: Record<string, Record<ChanjetErpMasterReviewDecision, number>> = {};
    for (const candidate of candidates) {
      byMappingType[candidate.mappingType] ||= {
        MAP_EXISTING: 0,
        CREATE_MASTER: 0,
        HOLD: 0,
      };
      byMappingType[candidate.mappingType][candidate.decision] += 1;
    }
    const mapExisting = candidates.filter((item) => item.decision === 'MAP_EXISTING').length;
    const createMaster = candidates.filter((item) => item.decision === 'CREATE_MASTER').length;
    const hold = candidates.filter((item) => item.decision === 'HOLD').length;
    return {
      generatedAt: new Date().toISOString(),
      reviewHash: reviewHash(candidates),
      decision: mapExisting + createMaster > 0 ? 'READY_TO_APPLY' : 'HOLD',
      summary: {
        total: candidates.length,
        actionable: mapExisting + createMaster,
        mapExisting,
        createMaster,
        hold,
        byMappingType,
      },
      candidates,
      guardrails: {
        systemBusinessReview: true,
        exactCompanyBoundary: true,
        fuzzyMapping: false,
        chanjetWrite: false,
        financialBalanceImport: false,
        inventoryFactImport: false,
        ambiguousRowsHeld: true,
        authoritySource: 'CHANJET',
        activeSyncDirection: 'CHANJET_TO_ERP',
        erpMasterWrite: true,
        reverseWriteCapability: 'READY_BUT_LOCKED',
        bidirectionalContractReady: true,
      },
    };
  }

  async apply(input: {
    reviewHash: string;
    approvalToken: string;
    mappingTypes?: string[];
    actor: string;
  }) {
    if (input.approvalToken !== CHANJET_ERP_MASTER_APPLY_TOKEN) {
      throw new Error('CHANJET_ERP_MASTER_MAPPING_APPROVAL_TOKEN_INVALID');
    }
    const plan = await this.plan();
    if (!input.reviewHash || input.reviewHash !== plan.reviewHash) {
      throw new Error('CHANJET_ERP_MASTER_MAPPING_PLAN_STALE');
    }
    const requestedMappingTypes = input.mappingTypes?.map((value) => String(value || '').trim().toUpperCase());
    if (requestedMappingTypes && requestedMappingTypes.length === 0) {
      throw new Error('CHANJET_ERP_MASTER_MAPPING_SCOPE_EMPTY');
    }
    const invalidMappingTypes = requestedMappingTypes?.filter(
      (mappingType) => !REVIEWED_MAPPING_TYPES.includes(mappingType),
    ) || [];
    if (invalidMappingTypes.length > 0) {
      throw new Error(`CHANJET_ERP_MASTER_MAPPING_SCOPE_INVALID:${invalidMappingTypes.join(',')}`);
    }
    const appliedMappingTypes = requestedMappingTypes
      ? [...new Set(requestedMappingTypes)]
      : [...REVIEWED_MAPPING_TYPES];
    const actionable = plan.candidates.filter(
      (candidate) => candidate.decision !== 'HOLD' && appliedMappingTypes.includes(candidate.mappingType),
    );
    if (!actionable.length) {
      return {
        appliedAt: new Date().toISOString(),
        reviewHash: plan.reviewHash,
        created: 0,
        mappedExisting: 0,
        skipped: 0,
        hold: plan.summary.hold,
        appliedMappingTypes,
        results: [],
        writeChanjet: false,
        financialBalanceImport: false,
        inventoryFactImport: false,
        authoritySource: 'CHANJET',
        activeSyncDirection: 'CHANJET_TO_ERP',
        reverseWriteCapability: 'READY_BUT_LOCKED',
      };
    }

    const runner = this.ds.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      const results: Array<Record<string, unknown>> = [];
      let created = 0;
      let mappedExisting = 0;
      let skipped = 0;
      for (const candidate of actionable) {
        const result = await this.applyCandidate(runner, candidate, input.actor);
        results.push(result);
        if (result.status === 'CREATED') created += 1;
        else if (result.status === 'MAPPED_EXISTING') mappedExisting += 1;
        else skipped += 1;
      }
      await this.writeAudit(runner, input.actor, plan, {
        created,
        mappedExisting,
        skipped,
      });
      await runner.commitTransaction();
      return {
        appliedAt: new Date().toISOString(),
        reviewHash: plan.reviewHash,
        created,
        mappedExisting,
        skipped,
        hold: plan.summary.hold,
        appliedMappingTypes,
        results,
        writeChanjet: false,
        financialBalanceImport: false,
        inventoryFactImport: false,
        authoritySource: 'CHANJET',
        activeSyncDirection: 'CHANJET_TO_ERP',
        reverseWriteCapability: 'READY_BUT_LOCKED',
      };
    } catch (error) {
      await runner.rollbackTransaction();
      throw error;
    } finally {
      await runner.release();
    }
  }

  private async loadSourceMappings(): Promise<SourceMappingRow[]> {
    return this.ds.query(
      `SELECT m.id::text,
              m.mapping_type,
              m.book_id,
              b.company_code,
              b.company_name,
              m.chanjet_id,
              m.chanjet_code,
              m.chanjet_name,
              m.raw_data
         FROM chanjet_master_mapping m
         JOIN chanjet_book_company_map b
           ON b.bookid = m.book_id
          AND b.sync_enabled = TRUE
        WHERE m.mapping_type = ANY($1::varchar[])
          AND m.match_status = 'SOURCE_ONLY'
          AND m.review_status = 'APPROVED'
        ORDER BY m.mapping_type, m.book_id, m.chanjet_id`,
      [REVIEWED_MAPPING_TYPES],
    );
  }

  private async loadCashAccounts(): Promise<ExistingMaster[]> {
    const rows = await this.ds.query(
      `SELECT account_code AS code,
              account_name AS name,
              company_code AS "companyCode",
              currency_code AS "currencyCode",
              account_type AS "accountType",
              COALESCE(bank_name, '') AS "bankName",
              COALESCE(bank_account_no, '') AS "accountNo"
         FROM fin_cash_accounts
        WHERE status <> 'CLOSED'`,
    );
    return rows.map((row: ExistingMaster) => ({ ...row, targetTable: 'fin_cash_accounts' }));
  }

  private async loadProjects(): Promise<ExistingMaster[]> {
    const rows = await this.ds.query(
      `SELECT project_code AS code,
              project_name AS name,
              company_code AS "companyCode"
         FROM biz_projects
        WHERE deleted_at IS NULL`,
    );
    return rows.map((row: ExistingMaster) => ({ ...row, targetTable: 'biz_projects' }));
  }

  private async loadWarehouses(): Promise<ExistingMaster[]> {
    const rows = await this.ds.query(
      `SELECT warehouse_code AS code,
              COALESCE(warehouse_name_zh, warehouse_name, '') AS name,
              COALESCE(company_code, '') AS "companyCode"
         FROM wms_warehouses
        WHERE COALESCE(status, 'ACTIVE') = 'ACTIVE'`,
    );
    return rows.map((row: ExistingMaster) => ({ ...row, targetTable: 'wms_warehouses' }));
  }

  private async loadCompanyOrganizations(): Promise<ExistingMaster[]> {
    const rows = await this.ds.query(
      `SELECT org_code AS code,
              org_name AS name,
              company_code AS "companyCode"
         FROM sys_organizations
        WHERE status = 'ACTIVE'
          AND company_code <> ''
          AND org_code = company_code`,
    );
    return rows.map((row: ExistingMaster) => ({
      ...row,
      targetTable: 'sys_organizations',
      targetEntityType: 'COMPANY',
    }));
  }

  private async loadDepartments(): Promise<ExistingMaster[]> {
    const rows = await this.ds.query(
      `SELECT department.org_code AS code,
              department.org_name AS name,
              COALESCE(
                NULLIF(department.company_code, ''),
                NULLIF(parent.company_code, ''),
                NULLIF(company.org_code, ''),
                ''
              ) AS "companyCode"
         FROM sys_organizations department
         LEFT JOIN sys_organizations parent
           ON parent.org_code = department.parent_code
         LEFT JOIN sys_organizations company
           ON company.org_code = parent.parent_code
          AND company.org_type = 'COMPANY'
        WHERE department.status = 'ACTIVE'
          AND department.org_type = 'DEPARTMENT'`,
    );
    return rows.map((row: ExistingMaster) => ({
      ...row,
      targetTable: 'sys_organizations',
      targetEntityType: 'DEPARTMENT',
    }));
  }

  private async loadStores(): Promise<ExistingMaster[]> {
    const rows = await this.ds.query(
      `SELECT store_code AS code,
              store_name AS name,
              company_code AS "companyCode",
              COALESCE(operation_type, '') AS "operationType"
         FROM mst_stores
        WHERE status = 'ACTIVE'`,
    );
    return rows.map((row: ExistingMaster) => ({
      ...row,
      targetTable: 'mst_stores',
      targetEntityType: 'STORE',
    }));
  }

  private async loadHouses(): Promise<ExistingMaster[]> {
    const rows = await this.ds.query(
      `SELECT h.house_code AS code,
              h.house_name AS name,
              f.company_code AS "companyCode"
         FROM brd_houses h
         JOIN brd_farms f
           ON f.farm_code = h.farm_code
          AND f.status = 'ACTIVE'
        WHERE h.status = 'ACTIVE'
          AND NULLIF(f.company_code, '') IS NOT NULL`,
    );
    return rows.map((row: ExistingMaster) => ({
      ...row,
      targetTable: 'brd_houses',
      targetEntityType: 'HOUSE',
    }));
  }

  private async loadBreedingSites(): Promise<ExistingMaster[]> {
    const rows = await this.ds.query(
      `SELECT site.org_code AS code,
              site.org_name AS name,
              company.org_code AS "companyCode",
              farm_alias.alias_code AS "farmCode",
              site.org_code AS "siteCode",
              project.project_code AS "projectCode"
         FROM sys_organizations site
         JOIN sys_organizations company
           ON company.org_code = site.parent_code
          AND company.org_type = 'COMPANY'
         JOIN biz_projects project
           ON project.company_code = company.org_code
          AND project.deleted_at IS NULL
          AND project.status = 'ACTIVE'
          AND REPLACE(REPLACE(project.project_name, '经营项目', ''), '养殖', '')
            = REPLACE(site.org_name, '养殖', '')
         JOIN LATERAL (
           SELECT alias.alias_code
             FROM biz_site_aliases alias
            WHERE alias.site_code = site.org_code
              AND alias.alias_type = 'FARM_CODE'
              AND alias.status = 'ACTIVE'
            ORDER BY CASE WHEN EXISTS (
              SELECT 1
                FROM brd_houses house
                JOIN brd_farms farm
                  ON farm.farm_code = house.farm_code
                 AND farm.status = 'ACTIVE'
               WHERE NULLIF(to_jsonb(farm)->>'mapped_site_code', '') = site.org_code
                 AND farm.company_code = company.org_code
                 AND house.farm_code = alias.alias_code
            ) THEN 0 ELSE 1 END,
            alias.alias_code
            LIMIT 1
         ) farm_alias ON TRUE
        WHERE site.status = 'ACTIVE'
          AND site.org_type = 'SITE'
          AND site.org_code = ANY($1::varchar[])`,
      [Object.keys(HOUSE_SITE_PREFIXES)],
    );
    return rows.map((row: ExistingMaster) => ({
      ...row,
      targetTable: 'sys_organizations',
      targetEntityType: 'SITE',
    }));
  }

  private async loadProductMasters(): Promise<ExistingMaster[]> {
    const rows = await this.ds.query(
      `SELECT code, name, "companyCode", "targetEntityType", "targetTable", "baseUom"
         FROM (
           SELECT product_code AS code,
                  COALESCE(NULLIF(product_name_zh, ''), product_name, '') AS name,
                  '' AS "companyCode",
                  'PRODUCT' AS "targetEntityType",
                  'mst_products' AS "targetTable",
                  COALESCE(unit_zh, '') AS "baseUom"
             FROM mst_products
            WHERE status = 'ACTIVE'
           UNION ALL
           SELECT sku_code,
                  COALESCE(NULLIF(sku_name, ''), product_name, ''),
                  '', 'SKU', 'product_skus',
                  CASE WHEN product_code = 'EGG' OR product_code LIKE 'PRD-EGG-%' THEN '枚' ELSE '' END
             FROM product_skus s
            WHERE ${SkuPolicy.usableSql('s')}
           UNION ALL
           SELECT material_code, COALESCE(material_name, ''), '',
                  'MATERIAL', 'mst_materials', COALESCE(unit, '')
             FROM mst_materials
            WHERE status = 'ACTIVE'
         ) catalog`,
    );
    return rows;
  }

  private async loadProductEvidence(): Promise<ProductEvidence[]> {
    const rows = await this.ds.query(
      `WITH evidence AS (
         SELECT book_id,
                raw_data->>'productCode' AS product_code,
                raw_data->>'productName' AS product_name,
                NULLIF(TRIM(raw_data->>'specNo'), '') AS spec,
                NULLIF(TRIM(raw_data->>'baseUomName'), '') AS base_uom
           FROM chanjet_entity_snapshots
          WHERE entity_type IN ('INVENTORY_ON_HAND', 'INVENTORY_ON_HAND_LOT')
         UNION ALL
         SELECT s.book_id,
                line->>'productCode',
                line->>'productName',
                NULLIF(TRIM(line->>'productSpecNo'), ''),
                NULLIF(TRIM(COALESCE(line->>'productBaseUomName', line->>'transUomName')), '')
           FROM chanjet_entity_snapshots s
           CROSS JOIN LATERAL jsonb_array_elements(s.raw_data->'voucherDetailList') line
          WHERE jsonb_typeof(s.raw_data->'voucherDetailList') = 'array'
       )
       SELECT book_id AS "bookId",
              product_code AS "productCode",
              MAX(product_name) AS "productName",
              COUNT(*)::int AS "evidenceCount",
              ARRAY_REMOVE(ARRAY_AGG(DISTINCT base_uom), NULL) AS "baseUoms",
              ARRAY_REMOVE(ARRAY_AGG(DISTINCT spec), NULL) AS specs
         FROM evidence
        WHERE COALESCE(product_code, '') <> ''
        GROUP BY book_id, product_code`,
    );
    return rows.map((row: ProductEvidence) => ({
      ...row,
      evidenceCount: Number(row.evidenceCount || 0),
      baseUoms: Array.isArray(row.baseUoms) ? row.baseUoms : [],
      specs: Array.isArray(row.specs) ? row.specs : [],
    }));
  }

  private async loadDepartmentOperationalEvidence(): Promise<DepartmentOperationalEvidence[]> {
    const rows = await this.ds.query(
      `SELECT book_id AS "bookId",
              raw_data->>'departmentId' AS "departmentId",
              COUNT(*)::int AS "evidenceCount",
              COUNT(*) FILTER (WHERE entity_type = 'FINISHED_GOODS_STOCK_IN')::int
                AS "finishedGoodsStockInCount",
              COUNT(*) FILTER (WHERE entity_type = 'MATERIAL_STOCK_OUT')::int
                AS "materialStockOutCount",
              COUNT(*) FILTER (WHERE entity_type = 'OTHER_STOCK_OUT')::int
                AS "otherStockOutCount",
              MIN(COALESCE(last_seen_at, updated_at))::text AS "firstSeenAt",
              MAX(COALESCE(last_seen_at, updated_at))::text AS "lastSeenAt"
         FROM chanjet_entity_snapshots
        WHERE entity_type = ANY($1::varchar[])
          AND COALESCE(raw_data->>'departmentId', '') <> ''
        GROUP BY book_id, raw_data->>'departmentId'`,
      [['FINISHED_GOODS_STOCK_IN', 'MATERIAL_STOCK_OUT', 'OTHER_STOCK_OUT']],
    );
    return rows.map((row: DepartmentOperationalEvidence) => ({
      ...row,
      evidenceCount: Number(row.evidenceCount || 0),
      finishedGoodsStockInCount: Number(row.finishedGoodsStockInCount || 0),
      materialStockOutCount: Number(row.materialStockOutCount || 0),
      otherStockOutCount: Number(row.otherStockOutCount || 0),
    }));
  }

  private reviewSource(
    source: SourceMappingRow,
    context: {
      cashAccounts: ExistingMaster[];
      projects: ExistingMaster[];
      warehouses: ExistingMaster[];
      companyOrganizations: ExistingMaster[];
      departments: ExistingMaster[];
      stores: ExistingMaster[];
      houses: ExistingMaster[];
      breedingSites: ExistingMaster[];
      productMasters: ExistingMaster[];
      productEvidence: ProductEvidence[];
      departmentOperationalEvidence: DepartmentOperationalEvidence[];
      genericWarehouseNamesByCompany: Map<string, number>;
    },
  ): ChanjetErpMasterReviewCandidate {
    if (!source.company_code || !source.chanjet_id || !source.chanjet_name.trim()) {
      return holdCandidate(source, ['SOURCE_IDENTITY_OR_COMPANY_INCOMPLETE']);
    }
    if (source.mapping_type === 'CASH_ACCOUNT') {
      return this.reviewCashAccount(source, context.cashAccounts);
    }
    if (source.mapping_type === 'PROJECT') {
      return this.reviewProject(source, context.projects);
    }
    if (source.mapping_type === 'WAREHOUSE') {
      return this.reviewWarehouse(
        source,
        context.warehouses,
        context.genericWarehouseNamesByCompany,
      );
    }
    if (source.mapping_type === 'DEPARTMENT') {
      return this.reviewDepartment(source, context);
    }
    if (source.mapping_type === 'PRODUCT') {
      return this.reviewProduct(source, context.productMasters, context.productEvidence);
    }
    if (source.mapping_type === 'UOM') {
      return holdCandidate(source, [
        proposalGapClass(source.raw_data) || 'UOM_POLICY_REQUIRED',
        'CONVERSION_FACTOR_AND_CONTEXT_REQUIRED',
      ]);
    }
    return holdCandidate(source, ['UNSUPPORTED_MAPPING_TYPE']);
  }

  private reviewDepartment(
    source: SourceMappingRow,
    context: {
      companyOrganizations: ExistingMaster[];
      departments: ExistingMaster[];
      stores: ExistingMaster[];
      houses: ExistingMaster[];
      breedingSites: ExistingMaster[];
      departmentOperationalEvidence: DepartmentOperationalEvidence[];
    },
  ): ChanjetErpMasterReviewCandidate {
    const name = source.chanjet_name.trim();
    if (/^(总部|总\s*部|公司总部|总公司)$/.test(name)) {
      const targets = context.companyOrganizations.filter(
        (master) => master.companyCode === source.company_code,
      );
      if (targets.length !== 1) {
        return holdCandidate(source, [
          targets.length > 1
            ? 'MULTIPLE_ERP_COMPANY_ORGANIZATION_TARGETS'
            : 'ERP_COMPANY_ORGANIZATION_TARGET_MISSING',
        ]);
      }
      return this.departmentMappingCandidate(source, targets[0], [
        'source department is a deterministic headquarters/company alias',
        'one enabled company organization exists inside the account-book company boundary',
      ]);
    }

    if (/直营店$|合作店$/.test(name)) {
      const exact = findExactMaster(source, context.stores);
      if (exact.ambiguous) return holdCandidate(source, ['MULTIPLE_ERP_STORE_TARGETS']);
      if (exact.master) {
        return this.departmentMappingCandidate(source, exact.master, [
          ...exact.evidence,
          'source department has store semantics',
        ]);
      }
      const sameCompanyStores = context.stores.filter(
        (master) => master.companyCode === source.company_code,
      );
      const aliases = name === '万象仓库直营店'
        ? sameCompanyStores.filter(
            (master) => /万象/.test(master.name) && /仓储|仓库/.test(master.name),
          )
        : name === '波利坎赛合作店'
          ? sameCompanyStores.filter(
              (master) => /波利坎赛/.test(master.name)
                && /合作/.test(String(master.operationType || '')),
            )
          : [];
      if (aliases.length === 1) {
        return this.departmentMappingCandidate(source, aliases[0], [
          'reviewed store alias policy matched one same-company active store',
          name === '万象仓库直营店'
            ? 'location 万象 + warehouse semantics are equivalent'
            : 'location 波利坎赛 + cooperative operation type are equivalent',
        ]);
      }
      if (aliases.length > 1) {
        return holdCandidate(source, ['MULTIPLE_ERP_STORE_ALIAS_TARGETS']);
      }
      return holdCandidate(source, [
        'ERP_STORE_EXACT_IDENTITY_MISSING',
        'STORE_ALIAS_OR_BUSINESS_TYPE_REQUIRES_EXPLICIT_POLICY',
      ]);
    }

    if (/^(?:\d+号鸡舍|公鸡舍|育雏舍?)$/.test(name)) {
      const exact = findExactMaster(source, context.houses);
      if (exact.ambiguous) return holdCandidate(source, ['MULTIPLE_ERP_HOUSE_TARGETS']);
      if (exact.master) {
        return this.departmentMappingCandidate(source, exact.master, [
          ...exact.evidence,
          'source department has breeding-house semantics',
        ]);
      }
      const operationalEvidence = this.departmentEvidence(source, context.departmentOperationalEvidence);
      const breedingSites = context.breedingSites.filter(
        (site) => site.companyCode === source.company_code,
      );
      if (breedingSites.length !== 1) {
        return holdCandidate(source, [
          breedingSites.length > 1
            ? 'MULTIPLE_ACTIVE_ERP_BREEDING_SITES_IN_COMPANY'
            : 'ERP_BREEDING_SITE_AND_PROJECT_OWNERSHIP_MISSING',
        ], operationalEvidence ? this.departmentEvidenceLines(operationalEvidence) : []);
      }
      const site = breedingSites[0];
      const prefix = HOUSE_SITE_PREFIXES[String(site.siteCode || '')];
      const numbered = name.match(/^(\d+)号鸡舍$/);
      const number = numbered
        ? Number(numbered[1])
        : name === '公鸡舍' && source.chanjet_code === '106'
          ? 6
          : 0;
      if (!prefix || !number || number < 1 || number > 99) {
        return holdCandidate(source, [
          'HOUSE_CANONICAL_CODE_POLICY_REQUIRED',
          name.startsWith('育雏')
            ? 'BROODING_HOUSE_REQUIRES_DISTINCT_TYPE_AND_CODE_POLICY'
            : 'SOURCE_HOUSE_CODE_CANNOT_BE_MAPPED_TO_ERP_HOUSE_SEQUENCE',
        ], operationalEvidence ? this.departmentEvidenceLines(operationalEvidence) : []);
      }
      if (!operationalEvidence || operationalEvidence.evidenceCount < 3) {
        return holdCandidate(source, [
          'HOUSE_OPERATIONAL_DOCUMENT_EVIDENCE_INSUFFICIENT',
        ], operationalEvidence ? this.departmentEvidenceLines(operationalEvidence) : []);
      }
      const houseCode = `HOUSE_${prefix}_${String(number).padStart(2, '0')}`;
      const collision = context.houses.find((house) => house.code === houseCode);
      if (collision) {
        return holdCandidate(source, [
          normalized(collision.name) === normalized(name)
            ? 'ERP_HOUSE_EXISTED_BUT_WAS_NOT_SAME_COMPANY'
            : 'ERP_HOUSE_CODE_COLLISION',
        ], this.departmentEvidenceLines(operationalEvidence));
      }
      return {
        ...holdCandidate(source, [], [
          ...this.departmentEvidenceLines(operationalEvidence),
          `one active ERP breeding site ${site.siteCode}`,
          `one active ERP breeding project ${site.projectCode}`,
          'canonical house code follows HOUSE_{SITE_SHORT}_{NN}',
          'master identity only; capacity, flock, inventory and accounting facts are not imported',
        ]),
        decision: 'CREATE_MASTER',
        targetTable: 'brd_houses',
        targetCode: houseCode,
        targetName: name,
        targetEntityType: 'HOUSE',
        createPayload: {
          houseCode,
          houseName: name,
          farmCode: site.farmCode,
          farmName: site.name,
          houseType: name === '公鸡舍' ? 'ROOSTER' : 'LAYER',
          companyCode: source.company_code,
          projectCode: site.projectCode,
          siteCode: site.siteCode,
        },
      };
    }

    if (/车间$/.test(name)) {
      const operationalEvidence = this.departmentEvidence(source, context.departmentOperationalEvidence);
      const productionDepartments = context.departments.filter(
        (master) => master.companyCode === source.company_code && /生产部$/.test(master.name),
      );
      if (!operationalEvidence || operationalEvidence.evidenceCount < 3) {
        return holdCandidate(source, [
          'WORKSHOP_OPERATIONAL_DOCUMENT_EVIDENCE_INSUFFICIENT',
        ], operationalEvidence ? this.departmentEvidenceLines(operationalEvidence) : []);
      }
      if (productionDepartments.length !== 1) {
        return holdCandidate(source, [
          productionDepartments.length > 1
            ? 'MULTIPLE_ERP_PRODUCTION_DEPARTMENT_TARGETS'
            : 'ERP_PRODUCTION_DEPARTMENT_MISSING_FOR_WORKSHOP',
        ], this.departmentEvidenceLines(operationalEvidence));
      }
      return this.departmentMappingCandidate(source, productionDepartments[0], [
        ...this.departmentEvidenceLines(operationalEvidence),
        'source workshop is an accounting process dimension, not a separate legal organization',
        'one active production department exists inside the account-book company boundary',
      ]);
    }
    if (/^(鸡舍|直营店)$/.test(name)) {
      return holdCandidate(source, [
        'ACCOUNTING_DIMENSION_GROUP_NODE_MUST_NOT_MAP_TO_TRANSACTIONAL_MASTER',
      ]);
    }
    if (name === '生成部') {
      const productionDepartments = context.departments.filter(
        (master) => master.companyCode === source.company_code
          && /生产部$/.test(master.name),
      );
      if (productionDepartments.length === 1) {
        return this.departmentMappingCandidate(source, productionDepartments[0], [
          'reviewed accounting-dimension typo alias 生成部 -> 生产部',
          'one active production department exists inside the account-book company boundary',
        ]);
      }
      return holdCandidate(source, [
        productionDepartments.length > 1
          ? 'MULTIPLE_ERP_PRODUCTION_DEPARTMENT_TARGETS'
          : 'ERP_PRODUCTION_DEPARTMENT_TARGET_MISSING',
      ]);
    }
    return holdCandidate(source, [
      'ACCOUNTING_ONLY_DEPARTMENT_DIMENSION',
      'NO_SAFE_ERP_TRANSACTIONAL_MASTER_TARGET',
    ]);
  }

  private departmentEvidence(
    source: SourceMappingRow,
    evidence: DepartmentOperationalEvidence[],
  ): DepartmentOperationalEvidence | undefined {
    return evidence.find(
      (item) => item.bookId === source.book_id && item.departmentId === source.chanjet_id,
    );
  }

  private departmentEvidenceLines(evidence: DepartmentOperationalEvidence): string[] {
    return [
      `operational documents ${evidence.evidenceCount}`,
      `finished-goods stock-in ${evidence.finishedGoodsStockInCount}`,
      `material stock-out ${evidence.materialStockOutCount}`,
      `other stock-out ${evidence.otherStockOutCount}`,
      `evidence window ${evidence.firstSeenAt} -> ${evidence.lastSeenAt}`,
    ];
  }

  private departmentMappingCandidate(
    source: SourceMappingRow,
    master: ExistingMaster,
    evidence: string[],
  ): ChanjetErpMasterReviewCandidate {
    return {
      ...holdCandidate(source, [], [
        ...evidence,
        'same account-book company boundary',
        'existing active ERP master only; no master or business fact created',
      ]),
      decision: 'MAP_EXISTING',
      targetTable: master.targetTable,
      targetCode: master.code,
      targetName: master.name,
      targetEntityType: master.targetEntityType || '',
    };
  }

  private reviewCashAccount(
    source: SourceMappingRow,
    masters: ExistingMaster[],
  ): ChanjetErpMasterReviewCandidate {
    const raw = rawRecord(source.raw_data);
    const currencyCode = String(raw.currencyCode || '').trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(currencyCode)) {
      return holdCandidate(source, ['CURRENCY_CODE_INVALID_OR_MISSING']);
    }
    const exact = findExactMaster(source, masters, {
      currencyCode,
      accountNo: String(raw.accountNo || ''),
    });
    if (exact.ambiguous) {
      return holdCandidate(source, ['MULTIPLE_ERP_CASH_ACCOUNT_CANDIDATES']);
    }
    if (exact.master) {
      return {
        ...holdCandidate(source, [], exact.evidence),
        decision: 'MAP_EXISTING',
        targetTable: exact.master.targetTable,
        targetCode: exact.master.code,
        targetName: exact.master.name,
        evidence: [
          ...exact.evidence,
          'same account-book company boundary',
          'same currency',
        ],
      };
    }
    const accountType = inferCashAccountType(source.chanjet_name, raw);
    if (!accountType) {
      return holdCandidate(source, [
        'CASH_ACCOUNT_TYPE_NOT_DETERMINISTIC',
        /银行转账/.test(source.chanjet_name)
          ? 'PAYMENT_METHOD_IS_NOT_A_CASH_ACCOUNT'
          : 'BANK_OR_WALLET_IDENTITY_EVIDENCE_INCOMPLETE',
      ]);
    }
    const code = `CJ-CA-${companyAlias(source.company_code)}-${safeCodePart(
      source.chanjet_code,
      source.chanjet_id.slice(-8),
    )}`.slice(0, 60);
    const bankName = accountType === 'BANK'
      ? String(raw.openingBank || '').trim().replace(/^--$/, '') || null
      : null;
    const rawAccountNo = accountType === 'BANK' ? String(raw.accountNo || '').trim() : '';
    const bankAccountNo = rawAccountNo && compactAccountNo(rawAccountNo) !== '0'
      ? rawAccountNo
      : null;
    return {
      ...holdCandidate(source, [], [
        'enabled one-to-one account-book company mapping',
        `source currency ${currencyCode}`,
        `deterministic account type ${accountType}`,
        'master identity only; opening/current balance forced to zero',
      ]),
      decision: 'CREATE_MASTER',
      targetTable: 'fin_cash_accounts',
      targetCode: code,
      targetName: source.chanjet_name.trim(),
      createPayload: {
        accountCode: code,
        accountName: source.chanjet_name.trim(),
        companyCode: source.company_code,
        companyName: source.company_name,
        currencyCode,
        accountType,
        openingBalance: 0,
        currentBalance: 0,
        bankName,
        bankAccountNo,
      },
    };
  }

  private reviewProject(
    source: SourceMappingRow,
    masters: ExistingMaster[],
  ): ChanjetErpMasterReviewCandidate {
    const exact = findExactMaster(source, masters);
    if (exact.ambiguous) return holdCandidate(source, ['MULTIPLE_ERP_PROJECT_CANDIDATES']);
    if (exact.master) {
      return {
        ...holdCandidate(source, [], [...exact.evidence, 'same account-book company boundary']),
        decision: 'MAP_EXISTING',
        targetTable: exact.master.targetTable,
        targetCode: exact.master.code,
        targetName: exact.master.name,
      };
    }
    const raw = rawRecord(source.raw_data);
    const bizType = raw.bizType && typeof raw.bizType === 'object'
      ? String((raw.bizType as Record<string, unknown>).name || '')
      : '';
    const status = raw.statusEnum && typeof raw.statusEnum === 'object'
      ? String((raw.statusEnum as Record<string, unknown>).value || '')
      : '';
    if (bizType !== '项目' || status !== 'A') {
      return holdCandidate(source, ['SOURCE_PROJECT_NOT_ACTIVE_OR_NOT_PROJECT_TYPE']);
    }
    const code = `CJ-PRJ-${companyAlias(source.company_code)}-${safeCodePart(
      source.chanjet_code,
      source.chanjet_id.slice(-8),
    )}`.slice(0, 80);
    return {
      ...holdCandidate(source, [], [
        'source business type is project',
        'source status is enabled',
        'enabled one-to-one account-book company mapping',
        'project master only; no budget or accounting facts imported',
      ]),
      decision: 'CREATE_MASTER',
      targetTable: 'biz_projects',
      targetCode: code,
      targetName: source.chanjet_name.trim(),
      createPayload: {
        projectCode: code,
        projectName: source.chanjet_name.trim(),
        projectType: 'OPERATION',
        companyCode: source.company_code,
        status: 'ACTIVE',
      },
    };
  }

  private reviewWarehouse(
    source: SourceMappingRow,
    masters: ExistingMaster[],
    genericWarehouseNamesByCompany: Map<string, number>,
  ): ChanjetErpMasterReviewCandidate {
    const gapClass = proposalGapClass(source.raw_data);
    if (gapClass !== 'WAREHOUSE_MASTER_CANDIDATE') {
      return holdCandidate(source, [
        gapClass || 'WAREHOUSE_DOMAIN_CLASSIFICATION_REQUIRED',
        'NON_WAREHOUSE_IDENTITY_MUST_NOT_CREATE_WMS_WAREHOUSE',
      ]);
    }
    const exact = findExactMaster(source, masters);
    if (exact.ambiguous) return holdCandidate(source, ['MULTIPLE_ERP_WAREHOUSE_CANDIDATES']);
    if (exact.master) {
      return {
        ...holdCandidate(source, [], [...exact.evidence, 'same account-book company boundary']),
        decision: 'MAP_EXISTING',
        targetTable: exact.master.targetTable,
        targetCode: exact.master.code,
        targetName: exact.master.name,
        targetEntityType: 'WAREHOUSE',
      };
    }
    const name = source.chanjet_name.trim();
    if (/鸡舍|育雏|车间/.test(name)) {
      return holdCandidate(source, ['NON_WAREHOUSE_OPERATIONAL_ENTITY']);
    }
    if (/^(总仓|总库)$/.test(name) && (genericWarehouseNamesByCompany.get(source.company_code) || 0) > 1) {
      return holdCandidate(source, [
        'MULTIPLE_GENERIC_WAREHOUSE_IDENTITIES_IN_SAME_COMPANY',
        'WAREHOUSE_PURPOSE_OR_LOCATION_REQUIRED',
      ]);
    }
    if (!/仓|库/.test(name)) {
      return holdCandidate(source, ['WAREHOUSE_SEMANTICS_NOT_PROVEN']);
    }
    const warehouseType = inferWarehouseType(name);
    const code = `CJ-WH-${companyAlias(source.company_code)}-${safeCodePart(
      source.chanjet_code,
      source.chanjet_id.slice(-8),
    )}`.slice(0, 50);
    return {
      ...holdCandidate(source, [], [
        'source classified as WAREHOUSE_MASTER_CANDIDATE',
        'source name has warehouse semantics',
        'enabled one-to-one account-book company mapping',
        `deterministic warehouse type ${warehouseType}`,
      ]),
      decision: 'CREATE_MASTER',
      targetTable: 'wms_warehouses',
      targetCode: code,
      targetName: name,
      targetEntityType: 'WAREHOUSE',
      createPayload: {
        warehouseCode: code,
        warehouseName: name,
        warehouseType,
        companyCode: source.company_code,
        status: 'ACTIVE',
      },
    };
  }

  private reviewProduct(
    source: SourceMappingRow,
    masters: ExistingMaster[],
    evidenceRows: ProductEvidence[],
  ): ChanjetErpMasterReviewCandidate {
    const gapClass = proposalGapClass(source.raw_data) || 'PRODUCT_DOMAIN_CLASSIFICATION_REQUIRED';
    const expectedEntityTypes = gapClass === 'PRODUCT_SKU_MODEL_REQUIRED'
      ? ['SKU']
      : gapClass === 'MATERIAL_MASTER_CANDIDATE'
        ? ['MATERIAL']
        : ['PRODUCT', 'SKU', 'MATERIAL'];
    const exactMatches = masters.filter((master) => (
      expectedEntityTypes.includes(master.targetEntityType || '')
      && normalized(master.name) === normalized(source.chanjet_name)
    ));
    if (exactMatches.length === 1) {
      const master = exactMatches[0];
      return {
        ...holdCandidate(source, [], [
          'exact normalized ERP master name',
          `source gap class ${gapClass} agrees with ERP entity ${master.targetEntityType}`,
          'global ERP product master; source account-book identity remains on mapping row',
        ]),
        decision: 'MAP_EXISTING',
        targetTable: master.targetTable,
        targetCode: master.code,
        targetName: master.name,
        targetEntityType: master.targetEntityType || '',
      };
    }
    if (exactMatches.length > 1) {
      return holdCandidate(source, ['MULTIPLE_EXACT_ERP_PRODUCT_TARGETS', gapClass]);
    }

    const evidence = evidenceRows.find((row) => (
      row.bookId === source.book_id
      && String(row.productCode) === String(source.chanjet_code)
    ));
    if (!evidence || evidence.evidenceCount < 3) {
      return holdCandidate(source, [gapClass, 'PRODUCT_RUNTIME_EVIDENCE_INSUFFICIENT']);
    }
    const baseUoms = uniqueCanonicalUoms(evidence.baseUoms);
    if (baseUoms.length !== 1) {
      return holdCandidate(source, [
        gapClass,
        baseUoms.length ? 'PRODUCT_BASE_UOM_CONFLICT' : 'PRODUCT_BASE_UOM_MISSING',
      ], [`runtime evidence rows ${evidence.evidenceCount}`]);
    }

    if (gapClass === 'PRODUCT_SKU_MODEL_REQUIRED') {
      const dimensions = eggDimensions(source.chanjet_name);
      if (!dimensions || baseUoms[0] !== '枚') {
        return holdCandidate(source, [
          gapClass,
          'EGG_SKU_DIMENSIONS_OR_BASE_UOM_NOT_DETERMINISTIC',
        ], [`runtime base UOM ${baseUoms[0]}`, `runtime evidence rows ${evidence.evidenceCount}`]);
      }
      const identity = normalized(source.chanjet_name);
      const skuCode = `CJ-EGG-${shortHash(identity)}`;
      return {
        ...holdCandidate(source, [], [
          `runtime evidence rows ${evidence.evidenceCount}`,
          'runtime base UOM consistently 枚',
          `deterministic grade ${dimensions.gradeCode}`,
          `deterministic egg attributes ${dimensions.specCode}`,
          'one ERP SKU per normalized Chanjet product identity; no inventory fact imported',
        ]),
        decision: 'CREATE_MASTER',
        targetTable: 'product_skus',
        targetCode: skuCode,
        targetName: source.chanjet_name.trim(),
        targetEntityType: 'SKU',
        createPayload: {
          skuCode,
          skuName: source.chanjet_name.trim(),
          productCode: 'EGG',
          productName: '鸡蛋',
          gradeCode: dimensions.gradeCode,
          specCode: dimensions.specCode,
          baseUom: '枚',
        },
      };
    }

    if (gapClass === 'MATERIAL_MASTER_CANDIDATE') {
      const baseUom = baseUoms[0];
      if (['斤', '吨'].includes(baseUom)) {
        return holdCandidate(source, [
          gapClass,
          'MASS_UNIT_CONVERSION_POLICY_REQUIRED_BEFORE_MASTER_CREATION',
        ], [`runtime base UOM ${baseUom}`, `runtime evidence rows ${evidence.evidenceCount}`]);
      }
      const materialCode = `CJ-MAT-${companyAlias(source.company_code)}-${safeCodePart(
        source.chanjet_code,
        shortHash(`${source.book_id}:${source.chanjet_name}`),
      )}`.slice(0, 64);
      const specs = [...new Set(evidence.specs.map((item) => String(item).trim()).filter(Boolean))];
      if (specs.length > 1) {
        return holdCandidate(source, [gapClass, 'MULTIPLE_SOURCE_PRODUCT_SPECIFICATIONS'], [
          `runtime evidence rows ${evidence.evidenceCount}`,
          `observed specifications ${specs.join(' | ')}`,
        ]);
      }
      const materialType = inferMaterialType(source.chanjet_name);
      if (materialType === 'OTHER') {
        return holdCandidate(source, [gapClass, 'MATERIAL_TYPE_NOT_DETERMINISTIC'], [
          `runtime evidence rows ${evidence.evidenceCount}`,
          `runtime base UOM ${baseUom}`,
        ]);
      }
      return {
        ...holdCandidate(source, [], [
          `runtime evidence rows ${evidence.evidenceCount}`,
          `runtime base UOM consistently ${baseUom}`,
          specs.length ? `single observed specification ${specs[0]}` : 'no conflicting specification observed',
          'source account-book product code retained in deterministic ERP material code',
          'master identity only; no quantity, cost or inventory fact imported',
          ...(materialType === 'VET_DRUG' ? ['兽药用途待确认，由物料主数据维护人分类'] : []),
        ]),
        decision: 'CREATE_MASTER',
        targetTable: 'mst_materials',
        targetCode: materialCode,
        targetName: source.chanjet_name.trim(),
        targetEntityType: 'MATERIAL',
        createPayload: {
          materialCode,
          materialName: source.chanjet_name.trim(),
          materialType,
          spec: specs[0] || '',
          unit: baseUom,
        },
      };
    }

    return holdCandidate(source, [
      gapClass,
      gapClass === 'LIVESTOCK_MASTER_REQUIRED'
        ? 'LIVESTOCK_MUST_MAP_TO_BREEDING_MASTER_NOT_PRODUCT_MASTER'
        : 'PRODUCT_SEMANTIC_OWNER_REQUIRES_EXPLICIT_POLICY',
    ], [
      `runtime evidence rows ${evidence.evidenceCount}`,
      `runtime base UOM ${baseUoms[0]}`,
    ]);
  }

  private async applyCandidate(
    runner: QueryRunner,
    candidate: ChanjetErpMasterReviewCandidate,
    actor: string,
  ): Promise<Record<string, unknown>> {
    const rows = await runner.query(
      `SELECT id::text, match_status, review_status
         FROM chanjet_master_mapping
        WHERE id = $1
        FOR UPDATE`,
      [candidate.mappingId],
    );
    if (!rows.length) throw new Error(`mapping ${candidate.mappingId} no longer exists`);
    if (rows[0].match_status !== 'SOURCE_ONLY' || rows[0].review_status !== 'APPROVED') {
      return {
        mappingId: candidate.mappingId,
        status: 'SKIPPED_ALREADY_RESOLVED',
        targetCode: candidate.targetCode,
      };
    }

    let status = 'MAPPED_EXISTING';
    if (candidate.decision === 'CREATE_MASTER') {
      const created = await this.createMaster(runner, candidate, actor);
      status = created ? 'CREATED' : 'MAPPED_EXISTING';
    }
    await this.assertTarget(runner, candidate);
    const reviewEvidence = {
      decision: candidate.decision,
      targetTable: candidate.targetTable,
      targetCode: candidate.targetCode,
      targetName: candidate.targetName,
      evidence: candidate.evidence,
      blockers: [],
      reviewedBy: actor,
      reviewedAt: new Date().toISOString(),
      writeChanjet: false,
      authoritySource: 'CHANJET',
      activeSyncDirection: 'CHANJET_TO_ERP',
      reverseWriteCapability: 'READY_BUT_LOCKED',
      financialBalanceImport: false,
      inventoryFactImport: false,
    };
    await runner.query(
      `UPDATE chanjet_master_mapping
          SET erp_code = $2,
              erp_name = $3,
              erp_entity_type = $4,
              match_status = 'MANUAL',
              confidence = 100,
              review_status = 'APPROVED',
              reviewed_by = $5,
              reviewed_at = NOW(),
              raw_data = COALESCE(raw_data, '{}'::jsonb)
                || jsonb_build_object('businessReview', $6::jsonb),
              updated_at = NOW()
        WHERE id = $1`,
      [
        candidate.mappingId,
        candidate.targetCode,
        candidate.targetName,
        candidate.targetEntityType,
        actor,
        JSON.stringify(reviewEvidence),
      ],
    );
    return {
      mappingId: candidate.mappingId,
      mappingType: candidate.mappingType,
      status,
      targetTable: candidate.targetTable,
      targetCode: candidate.targetCode,
      targetName: candidate.targetName,
    };
  }

  private async createMaster(
    runner: QueryRunner,
    candidate: ChanjetErpMasterReviewCandidate,
    actor: string,
  ): Promise<boolean> {
    const payload = candidate.createPayload || {};
    const remark = `好业财只读主档映射 ${candidate.bookId}:${candidate.chanjetCode}; system business review; no balance/fact import`;
    if (candidate.targetTable === 'fin_cash_accounts') {
      const rows = await runner.query(
        `INSERT INTO fin_cash_accounts
          (account_code, account_name, company_code, company_name, currency_code,
           account_type, opening_balance, current_balance, bank_name,
           bank_account_no, status, remark, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,0,0,$7,$8,'ACTIVE',$9,$10,$10)
         ON CONFLICT (account_code) DO NOTHING
         RETURNING account_code`,
        [
          payload.accountCode,
          payload.accountName,
          payload.companyCode,
          payload.companyName,
          payload.currencyCode,
          payload.accountType,
          payload.bankName,
          payload.bankAccountNo,
          remark,
          actor,
        ],
      );
      return rows.length === 1;
    }
    if (candidate.targetTable === 'biz_projects') {
      const rows = await runner.query(
        `INSERT INTO biz_projects
          (project_code, project_name, project_type, company_code, status,
           sort_order, remark, created_by)
         VALUES ($1,$2,$3,$4,'ACTIVE',0,$5,$6)
         ON CONFLICT (project_code) WHERE deleted_at IS NULL DO NOTHING
         RETURNING project_code`,
        [
          payload.projectCode,
          payload.projectName,
          payload.projectType,
          payload.companyCode,
          remark,
          actor,
        ],
      );
      return rows.length === 1;
    }
    if (candidate.targetTable === 'wms_warehouses') {
      const rows = await runner.query(
        `INSERT INTO wms_warehouses
          (warehouse_code, warehouse_name, warehouse_name_zh, type,
           status, company_code, remark)
         VALUES ($1,$2,$2,$3,'ACTIVE',$4,$5)
         ON CONFLICT (warehouse_code) DO NOTHING
         RETURNING warehouse_code`,
        [
          payload.warehouseCode,
          payload.warehouseName,
          payload.warehouseType,
          payload.companyCode,
          remark,
        ],
      );
      return rows.length === 1;
    }
    if (candidate.targetTable === 'product_skus') {
      return SkuWriter.createApproved(runner, {
        product_code: payload.productCode,
        grade_code: payload.gradeCode,
        spec_code: payload.specCode,
        remark,
      }, String(payload.skuCode ?? ''), String(payload.skuName ?? ''), actor);
    }
    if (candidate.targetTable === 'mst_materials') {
      const matches = await lockMaterialName(runner, String(payload.materialName ?? ''));
      if (matches.some((material: { material_code: string }) => material.material_code !== payload.materialCode)) {
        throw new ConflictException('好业财候选存在同名 ERP 物料，请审核原单、规格和单位后办理映射');
      }
      const [activeType] = await runner.query(
        "SELECT 1 FROM sys_dict WHERE dict_type='PRC_MATERIAL_TYPE' AND dict_code=$1 AND status='ACTIVE' LIMIT 1",
        [payload.materialType],
      );
      if (!activeType) throw new BadRequestException('好业财候选的 ERP 物料类型未启用');
      const rows = await runner.query(
        `INSERT INTO mst_materials
          (material_code, material_name, material_type, spec, unit,
           default_currency, status, remark)
         VALUES ($1,$2,$3,$4,$5,'LAK','ACTIVE',$6)
         ON CONFLICT (material_code) DO NOTHING
         RETURNING material_code`,
        [
          payload.materialCode,
          payload.materialName,
          payload.materialType,
          payload.spec,
          payload.unit,
          payload.materialType === 'VET_DRUG'
            ? [remark, '兽药用途待补充，由物料主数据维护人分类后方可用于免疫或治疗登记。'].filter(Boolean).join('；')
            : remark,
        ],
      );
      return rows.length === 1;
    }
    if (candidate.targetTable === 'brd_houses') {
      const rows = await runner.query(
        `INSERT INTO brd_houses
          (house_code, house_name, farm_code, farm_name, house_type,
           capacity, current_birds, status, project_code, updated_at)
         VALUES ($1,$2,$3,$4,$5,0,0,'ACTIVE',$6,NOW())
         ON CONFLICT (house_code) DO NOTHING
         RETURNING house_code`,
        [
          payload.houseCode,
          payload.houseName,
          payload.farmCode,
          payload.farmName,
          payload.houseType,
          payload.projectCode,
        ],
      );
      return rows.length === 1;
    }
    throw new Error(`target table ${candidate.targetTable} is not approved for automatic creation`);
  }

  private async assertTarget(
    runner: QueryRunner,
    candidate: ChanjetErpMasterReviewCandidate,
  ): Promise<void> {
    const contracts: Record<string, string> = {
      fin_cash_accounts:
        `SELECT account_code AS code, account_name AS name, company_code AS company
           FROM fin_cash_accounts WHERE account_code = $1`,
      biz_projects:
        `SELECT project_code AS code, project_name AS name, company_code AS company
           FROM biz_projects WHERE project_code = $1 AND deleted_at IS NULL`,
      wms_warehouses:
        `SELECT warehouse_code AS code,
                COALESCE(warehouse_name_zh, warehouse_name) AS name,
                company_code AS company
           FROM wms_warehouses WHERE warehouse_code = $1`,
      sys_organizations:
        `SELECT organization.org_code AS code,
                organization.org_name AS name,
                COALESCE(
                  NULLIF(organization.company_code, ''),
                  NULLIF(parent.company_code, ''),
                  CASE WHEN parent.org_type = 'COMPANY' THEN parent.org_code END,
                  NULLIF(company.org_code, ''),
                  ''
                ) AS company
           FROM sys_organizations organization
           LEFT JOIN sys_organizations parent
             ON parent.org_code = organization.parent_code
           LEFT JOIN sys_organizations company
             ON company.org_code = parent.parent_code
            AND company.org_type = 'COMPANY'
          WHERE organization.org_code = $1
            AND organization.status = 'ACTIVE'`,
      mst_stores:
        `SELECT store_code AS code, store_name AS name, company_code AS company
           FROM mst_stores
          WHERE store_code = $1 AND status = 'ACTIVE'`,
      brd_houses:
        `SELECT h.house_code AS code, h.house_name AS name, f.company_code AS company
           FROM brd_houses h
           JOIN brd_farms f
             ON f.farm_code = h.farm_code
            AND f.status = 'ACTIVE'
          WHERE h.house_code = $1 AND h.status = 'ACTIVE'`,
      mst_products:
        `SELECT product_code AS code,
                COALESCE(NULLIF(product_name_zh, ''), product_name) AS name,
                '' AS company
           FROM mst_products
          WHERE product_code = $1 AND status = 'ACTIVE'`,
      product_skus:
        `SELECT sku_code AS code, COALESCE(NULLIF(sku_name, ''), product_name) AS name,
                '' AS company
           FROM product_skus
          WHERE sku_code = $1 AND status = 'ACTIVE'`,
      mst_materials:
        `SELECT material_code AS code, material_name AS name, '' AS company
           FROM mst_materials
          WHERE material_code = $1 AND status = 'ACTIVE'`,
    };
    const sql = contracts[candidate.targetTable];
    if (!sql) throw new Error(`unsupported target table ${candidate.targetTable}`);
    if (candidate.targetTable === 'product_skus') await SkuPolicy.requireUsable(runner.manager, candidate.targetCode);
    const rows = await runner.query(sql, [candidate.targetCode]);
    if (
      rows.length !== 1
      || (!['mst_products', 'product_skus', 'mst_materials'].includes(candidate.targetTable)
        && rows[0].company !== candidate.companyCode)
      || normalized(rows[0].name) !== normalized(candidate.targetName)
    ) {
      throw new Error(
        `target verification failed for ${candidate.targetTable}:${candidate.targetCode}`,
      );
    }
  }

  private async writeAudit(
    runner: QueryRunner,
    actor: string,
    plan: ChanjetErpMasterBusinessReviewPlan,
    result: { created: number; mappedExisting: number; skipped: number },
  ): Promise<void> {
    await runner.query(
      `INSERT INTO sys_operation_logs
        (username, module_code, action_code, biz_type, biz_no,
         after_data, result_status)
       VALUES ($1,'MENU_SETTINGS_CHANJET',$2,
               'CHANJET',$3,$4::jsonb,'SUCCESS')`,
      [
        actor,
        CHANJET_ERP_MASTER_REVIEW_ACTION,
        plan.reviewHash.slice(0, 80),
        JSON.stringify({
          reviewHash: plan.reviewHash,
          summary: plan.summary,
          result,
          writeChanjet: false,
          authoritySource: 'CHANJET',
          activeSyncDirection: 'CHANJET_TO_ERP',
          reverseWriteCapability: 'READY_BUT_LOCKED',
          financialBalanceImport: false,
          inventoryFactImport: false,
        }),
      ],
    );
  }
}
