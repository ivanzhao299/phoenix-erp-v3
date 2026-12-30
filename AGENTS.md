# Phoenix ERP V3 — AGENTS.md

> 本文件在每次进入此项目时由 Codex 自动加载。
> 内容只放"不读源码就不知道"的事——架构约定、SOP、命名规则、踩坑总结。
> 实现细节让代码自己说话。

---

## 项目一句话

蛋鸡养殖全链路 ERP：养殖 / 包装 / 仓储 / 订单 / POS / 财务 / 质检 / BI，跨境多公司多仓库。

## 原凤凰 ERP V3 唯一产品主线（所有阶段、所有代理的硬性约束）

1. **保留原产品。** 以原生产凤凰 ERP V3 的功能、界面与交互、业务规则、权限和历史数据兼容性为基准。在复核后的原 ERP V3 主线代码上增量整改，优先复用已有设计、页面、组件、服务、接口和数据模型。禁止另起一套系统、平行维护第二套业务流程或库存台账，禁止用精简版、演示版或 R2 独立实现替代原站。
2. **先对照再修改。** 主会话及所有协作代理在开始或接续任务时，先核对目标工作树、本文件和已批准范围。对照原有入口和实际代码，明确哪些功能保留、哪些实现复用、哪些缺口需要补齐。阶段范围只限定本次整改和验收重点，不授权裁剪范围外的原有功能。
3. **重大变化须事先确认。** 凡拟取消、隐藏或替换原有功能，改变既有业务流程或关键交互，破坏接口或数据兼容性，或进行重大架构调整，必须先向用户说明原因、影响、替代方案及回退办法，获得明确确认后方可实施。已有明确批准的变更按批准范围执行，常规开发授权不代替专项确认。
4. **原功能无退化是验收条件。** 每个阶段都要对照基准复核受影响的原有入口、角色权限、业务闭环及历史数据读写，保留回归证据，列明已批准的差异和未验证项。发现未经批准的偏离，立即停止相关改动，在授权范围内纠正并复验。无法安全纠正时保留现场并报告，不得以新增功能测试通过代替原有功能回归。

## SDLC 多会话工作流

- 唯一工作流规范见 [DevSecOps 工作流](docs/ops/DEVSECOPS_WORKFLOW.md)，角色入口见 [命令中心](PROJECT_COMMAND_CENTER.md)，工作包及交接见 [模板](docs/ops/templates/devsecops/README.md)。本文件的产品与安全规则继续适用。
- 正式多会话交付由主协调负责编排、用户决定收悉与独立只读验收。设计、文档及代码实施、测试、治理命令与证据报告编制交获准执行代理。独立技术核验与实施人分离，侧边会话只读复审全过程，用户决定授权和业务签收。轻量只读问答无需建立任务。
- 开始或恢复时核对工作树、基线、当前候选、用户决定与交接接收记录。只在获批范围内推进，出现版本冲突、职责冲突或授权缺失时暂停相关动作。失败与中断保留原件和现场。
- 复用现有 maintenance 任务 ID、私有归档与锁。资源状态、交付验收和授权分别记录。手动核查、Hook 提示与实际运行证据各自记录。清理和发布须分别获得相应授权。
- 子智能体禁止读取、回显或提交密钥、令牌、私钥及完整连接串。执行者仅在契约内执行获准操作。只读审查者不得执行测试、构建、格式化或治理写入。子智能体可在任务内接收派发、交接和回执。子智能体不得执行删除、重置、破坏性覆盖、部署、推送、对外发消息或其他外部写入。受限制的外部操作和实际回收由符合对应权限且获准的独立执行会话承担。正常文件编辑按已批准工作包执行。

## 技术栈速查

| 层 | 技术 |
|---|------|
| 前端 | Next.js 16 + React 19 + Vanilla CSS + TypeScript |
| 后端 | NestJS 10 + TypeORM + PostgreSQL 18 |
| 包管理 | pnpm workspaces（monorepo） |
| 端口 | Web 3000 / API 3100 |
| 部署 | Docker Compose；显式 push 后触发 CI/CD（当前未安装 post-commit 自动推送钩子） |

## 工程结构

```
phoenix-erp/
├── apps/api/        # NestJS 后端（modules/{finance-v2, procurement-v2, sales-v2, wms, ...}）
├── apps/web/        # Next.js 前端（app/(admin)/, app/(mobile)/, app/(terminal)/）
├── migrations/      # 顶级旧裸 SQL（46 条，G34 冻结，.allowlist 锁定）
│                    # ⚠️ 新需求别加这里，也别加 apps/api/migrations/
├── apps/api/migrations/                  # 169 条 baseline 裸 SQL，g195-P5 冻结
├── apps/api/src/database/migrations/     # ✅ 新 schema/数据迁移落脚点（TypeORM TS）
├── docs/            # 各阶段治理报告（gN-x-...md），每个阶段一份
├── scripts/         # 运维 / UAT / dict 检查
└── pnpm-workspace.yaml
```

---

## 常用命令

```bash
# 类型检查（最常用的"验证")
cd apps/web && ./node_modules/.bin/tsc --noEmit
cd apps/api && ./node_modules/.bin/tsc --noEmit

# 开发
pnpm dev               # 同时起 API + Web
pnpm dev:api           # 只起 API（3100）
pnpm dev:web           # 只起 Web（3000）

# 构建
pnpm build

# Lint
pnpm lint

# Web 单元测试
cd apps/web && ./node_modules/.bin/vitest run

# 根级开发基线（workspace 包名必须准确）
pnpm lint:api
pnpm lint:web
pnpm lint
pnpm typecheck:api
pnpm typecheck:web
pnpm typecheck
pnpm test:api
pnpm test:web
pnpm test:unit
pnpm verify       # lint + typecheck + unit test + build；不含 UAT / 全量 regression
```

### Workspace 与环境检查

- 根 workspace 包名：`phoenix-erp`、`phoenix-erp-v3-nest`（API）、`web`（Next.js）。根脚本必须使用包名过滤器，不要使用不存在的 `--filter api`。
- API 验证：`pnpm typecheck:api`、`pnpm lint:api`、`pnpm test:api`；Web 验证：`pnpm typecheck:web`、`pnpm lint:web`、`pnpm test:web`。
- 新 schema migration 只能放在 `apps/api/src/database/migrations/`；顶层 `migrations/` 与 `apps/api/migrations/` 是冻结的历史 SQL 基线。
- 生产环境禁止在 API 启动或本地开发流程中执行 migration；生产 migration 只能由受控部署流程执行。禁止连接生产数据库、禁止把生产迁移加入 `verify`。
- 开发前检查 `.env` 来源、`DB_*`、`JWT_SECRET`、API 3100/Web 3000 端口和 `API_TARGET`。不得把生产凭据写入本地文件或提交到仓库。
- `origin` 是当前发布仓库，常规开发分支和 PR 以 `origin/main` 为基线；`upstream` 仅用于明确的只读对照或经授权的同步，不得未经要求直接推送。
- 当前 CI 与 Dockerfile 使用 Node 20/pnpm 9 基线；根 `engines` 的 Node `>=18` 是较宽的兼容声明，未有统一真相源前不要自行升级生产 Node 或批量改版本声明。
- Web lint 长期目标是 `pnpm lint:web` 全仓 zero-error；历史 debt 治理期间，`pnpm lint:web:ratchet` 禁止全局债务增长，`pnpm lint:web:changed` 禁止修改文件相对 baseline 增长债务，新 Web 文件不得包含 lint errors。
- 清理 Web lint debt 后才可显式运行 `pnpm lint:web:baseline:update`，必须 review baseline diff；不得通过降低 rule severity、suppression 或忽略目录绕过 ratchet。
- 除非获得明确授权，不得将 lint debt regression 接受进 baseline；需要接受时必须显式使用 `--accept-regression` 并 review 输出。

---

## 治理阶段约定（G 系列）

项目正处于"主数据驱动治理"的阶段化推进期。每个阶段：

| 阶段 | 主题 | 状态 |
|------|------|------|
| G2 | 数据字典治理（sys_dict） | ✅ |
| G3-A | 主数据运行时（`/api/master-data/runtime/:type/active`） | ✅ |
| G3-B | 主数据工作流 | ✅ |
| G4-A | 财务单据主数据化 | ✅ `v3-g4a-finance-runtime` |
| G4-B | 采购单据主数据化 + 物料 SKU 化 | ✅ `v3-g4b-procurement-runtime` |
| G4-C | 销售单据主数据化 | ✅ `v3-g4c-sales-runtime` |
| G4-D | 库存治理（仓库/库区/货位/状态/WarehouseScope/inv_batches 唯一台账） | ✅ `v3-g4d-inventory-governance` |
| G4-E | 生产 & 包装治理 | ✅ 2026-06-04（commit `05a5084c`，无专用 tag） |
| G5x / G76–G201 | 运行时收口、生产审计与工程治理 | ✅ 持续演进（详见 `docs/`） |

G4-x 阶段的标准产出物为：**一份 `docs/g4x-*.md` 报告 + 一份 TS 迁移 `apps/api/src/database/migrations/<ts>-G4x*Seed.ts`（仅在引入 schema / dict 变更时，含 `down()`，g195 起）+ 经授权的一次 commit + 一个 tag**。历史阶段可能缺少专用 tag，以 git log 与报告为准；后续治理阶段按各自报告及当前授权定义交付物。

### G4-x 阶段标准 SOP（用户每次会复用这套流程）

1. **审计**：列出 8 类单据裸字段，按 A 主数据 / B 字典 / C 自动带出 / D 附件 / E 备注 分类
2. **改造**：P0 字段替换为 Selector / DictSelect / AttachmentUploader
3. **新增字典**：若引入新 dict_type，跑 `cd apps/api && pnpm migration:create src/database/migrations/G4xDictSeed` 写 TS 迁移（含 `up()/down()`，幂等 ON CONFLICT/NOT EXISTS）
4. **输出报告**：`docs/g4x-*.md`，固定章节：审计 → 主数据映射 → 字典映射 → DataScope 覆盖率 → 字段统计 → 8 题答 → 改动清单
5. **验证**：本阶段适用时，API tsc、Web tsc 均须达到 0 errors，并执行真 scope-audit（见下文"踩坑"）。按批准范围记录实际结果和未执行项。
6. **提交 + 打 tag**：获得相应授权后，commit message 用 `feat: g4x <主题>`；tag 用 `v3-g4x-<主题>`。

---

## 核心组件（请优先复用）

### 主数据选择器：`apps/web/src/components/shared-selectors/MasterDataSelectors.tsx`

| Selector | 数据源 | 备注 |
|----------|--------|------|
| `CompanySelector` | `/api/org/organizations?type=COMPANY` | DataScope 自动过滤 |
| `CustomerSelector` | `/api/master-data/runtime/customer/active` | 仅 ACTIVE |
| `SupplierSelector` | `/api/master-data/runtime/supplier/active` | 仅 ACTIVE |
| `ProjectSelector` | `/api/master-data/runtime/project/active` | 仅 ACTIVE |
| `ShareholderSelector` | `/api/shareholders` | — |
| `CashAccountSelector` | `/api/v2/finance/cash/accounts` | 支持 `valueField: 'code' \| 'id'` + `currencyCode` 过滤 |
| `UserSelector` | `/api/users` | 仅 ACTIVE，valueField='username' 默认 |
| `WarehouseSelector` | `/api/crud/wms_warehouses` | 支持 `companyCode` 过滤 |
| `ZoneSelector` | `/api/crud/wms_zones` | 支持 `warehouseCode` 过滤 |
| `LocationSelector` | `/api/crud/wms_locations` | 支持 `warehouseCode` + `zoneCode` 过滤 |
| `SkuSelector` | `/api/product-master/skus?status=ACTIVE` | `onPick` raw 含 sku_code/product_code/grade_code/spec_code/sku_name |
| `ChannelSelector` | `/api/v2/sales/channels` | — |
| `StoreSelector` | `/api/crud/mst_stores` | 支持 `companyCode` 过滤 |
| `DriverSelector` | `/api/v2/sales/delivery/drivers` | 支持 `companyCode` 过滤 |
| `VehicleSelector` | `/api/v2/sales/delivery/vehicles` | 支持 `companyCode` 过滤 |

### 字典：`DictSelect` (`shared-selectors/DictSelect.tsx`)

从 sys_dict 按 dict_type 加载，仅 ACTIVE：
```tsx
<DictSelect dictType="SYS_CURRENCY" value={x} onChange={setX} allowEmpty={false} />
```

### 附件：`AttachmentUploader` (`design-system/forms/`)

凭证 / 合同 / 资质 / 照片字段**禁用 URL 文本框**，统一上传到 `/api/upload/contract`。

### CrudForm（库存类单据复用）：`components/ui/CrudForm.tsx`

G4-D 后支持 11 种 FieldType：text / number / select / date / datetime / textarea / readonly / upload / **company / customer / supplier / project / warehouse / zone / location / sku / user / dict / attachment**。

新页面如果是 wms_* 这类标准 CRUD，直接配 FIELDS 数组即可：
```ts
{ key: "warehouse_code", label: "仓库", type: "warehouse", required: true }
{ key: "zone_code", label: "库区", type: "zone",
  filterBy: { warehouseField: "warehouse_code" } }
{ key: "item", label: "品目", type: "sku",
  onPickKeys: { item_name: "sku_name", spec_code: "spec_code", grade_code: "grade_code" } }
{ key: "reason", label: "原因", type: "dict", dictType: "INV_LOSS_REASON" }
{ key: "attachment_url", label: "附件", type: "attachment" }
```

---

## 已就位的核心约定（必须遵守）

### 0. entity 字段必须与 DB 列对齐（g197 铁律,2026-06-18 起）

**项目混合模式现状**：service 有 1385 raw SQL 调用 + 424 ORM API 调用,**两种模式共存**。

**Why**：entity ↔ DB 漂移是隐形地雷:
- service 里任何 ORM API(`repo.find` / `repo.save` / `repo.findOne` / `createQueryBuilder` 等)命中 entity 声明但 DB 没建的字段 → **生产 500 报错 "column does not exist"**
- 漂移最重 4 张表(sys_user/sal_customers/fin_cash_accounts/prc_purchase_orders)现状是 entity 装饰式(走 raw SQL),但其它表(shareholder/org/notification 等)真用 ORM API
- 详见 [docs/g197-real-drift-investigation.md](docs/g197-real-drift-investigation.md)

**How**：
1. **新增 entity 字段前**:`\d <table>` 验证 DB 实存列(`/Applications/Postgres.app/Contents/Versions/latest/bin/psql -U mac -d phoenix_erp -c "\d <table>"`)
2. **新增 ORM API 调用前**:确认目标 entity 字段在 DB 实存(否则用 raw query)
3. **不允许写"装饰式 entity"**(entity 声明但 DB 没建的字段)
4. **不允许新增"未来字段"**(等真要加再写迁移)

**CI 门禁**(g197-I):`scripts/check-entity-drift-baseline.sh` 检查 entity↔DB 漂移总行数不超过 baseline,新 PR 让漂移增长 → 红灯。当前 baseline 见 `.github/entity-drift-baseline.txt`。

**g197 装饰器对账战果**:DROP INDEX 192→18(-90%) / @Unique 命中 11/11 / @Check 命中 7/8 / FK 装饰器命中 4/14(typeorm 0.3 refresh bug)。

### 0.5 唯一约束含 nullable 列必填占位(g198 铁律,2026-06-19 起)

**Why**:PG `NULL ≠ NULL` 规则让 `@Unique([..., nullableCol, ...])` 对 NULL 行完全失效,
ON CONFLICT 永不匹配,每次 upsert 都插入新副本。2026-06-19 chanjet_ar_snapshot
就因 `dept_code/assistant_customer_code/subject_id` 三列 nullable,生产残留 32 行 × 2 副本
(用户截图 64 行)。详见 [docs/g198-null-unique-residue-audit.md](docs/g198-null-unique-residue-audit.md)。

**How**:
- 多列 `@Unique([...])` 的所有约束列**必须 NOT NULL**(配 `default: ''` 占位)
- 单列 `@Column({ unique: true })` 同理,除非业务真允许多 NULL(如手工 AP 无 PO 的 `po_id`),
  这种例外必须在 entity 注释里写明理由,并加进 `.github/null-in-unique-allowlist.txt` 白名单
- 写入路径(service)**禁向唯一约束列写 NULL**,用 `''` 或业务占位值
- 替代方案:用 partial unique index `WHERE col IS NOT NULL`(允许"该列为 NULL 时不参与去重")

**CI 门禁**(g198-P1):`scripts/check-nullable-in-unique.js` 扫所有 *.entity.ts,
唯一约束含 nullable 列且不在白名单 → 红灯。本地跑 `node scripts/check-nullable-in-unique.js`。

### 0.6 好业财对接铁律(g199 铁律,2026-06-19 起)

**好业财只读单向 + `fin_ar_invoices` 永禁接好业财数据**。

**Why**:
- 好业财应收接口(`/accounting/gl/statistics/receive`)只到客户级汇总(同客户 SUM 各科目期末),没有发票号/到期日/账龄等单据级字段
- 若把好业财数据塞进 `fin_ar_invoices`(发票级表)→ 信息全丢,催收/账龄/状态机全废
- 关键发现:好业财字段 `subjectName` 实为客户名(非科目名),`subjectId` 是行 ID — UI 列名"结算往来单位"印证

**How**:
- 好业财 → ERP 单向只读:`chanjet_ar_snapshot`(只读快照)→ 财务总监审核 → `fin_ar_ledger`(总账)
- **`fin_ar_invoices` 与 `chanjet_ar_snapshot` 永不连接**;`fin_ar_invoices` 以 ERP 自有业务流(销售开单)为权威源
- 审核入账走 `chanjet-ar-sync.service.ts:importToArLedger`,upsert `(farm_code=companyCode, counterparty_name, period_date)`,`source='CHANJET_VERIFIED_<YYYYMMDD>'` 追溯
- 三方对账走 `/finance2/ar-reconciliation`,业务发票 ↔ ERP 总账 ↔ 好业财并排,差异飘红
- 月末关账走 SOP:[docs/g199-month-end-close-sop.md](docs/g199-month-end-close-sop.md)
- 定时勾稽:`ar-reconciliation.service.ts:cronMonthlyReconciliation` 每月 1 号 03:00 跑上月对账,差异 → 站内通知所有 `MENU_FIN2_AR_LEDGER:V` 用户

**操作权限**:
- 同步好业财(`POST /api/chanjet/sync-ar`):`MENU_FIN2_AR:E`
- 审核入账(`POST /api/chanjet/ar-ledger-import`):`MENU_FIN2_AR_LEDGER:E`(财务总监独占)
- 三方对账(`GET /api/v2/finance/ar-reconciliation`):`MENU_FIN2_AR_LEDGER:V`

### 0.7 约束语义必须三对齐(g201 铁律,2026-08-21 起)

**迁移链末态约束 / 冻结基线意图 / 代码写值必须一致**。

**Why**：代码允许或写入的新值若未同步 schema，会在生产触发 500；重建表若漏掉历史 CHECK，会让防脏值护栏静默消失。

**How**：
- 改 `NOT NULL` / `DEFAULT` / `CHECK` 语义时，同时核对冻结 SQL 基线、`apps/api/src/database/migrations/` TS 迁移末态和 TS 写入路径/DTO/entity。
- 本地运行 `node scripts/check-constraint-drift.js`；R1/R2/R3/R4 均为硬错误，R4 校验 entity nullable 与迁移末态一致。
- 有意移除或静态误报才可登记 `.github/constraint-drift-allowlist.txt`，格式 `规则|表.列|原因`，原因不能为空；真实 bug 禁止用 allowlist 掩盖。
- 解析器是纯静态正则扫描；动态拼接 SQL、通用 CRUD、复杂 DO/EXECUTE 与无法解析的跨文件枚举需人工复核。

### 1. 主数据只用 ACTIVE
**Why**：业务方禁用旧主数据后，相关单据不能再选到它。
**How**：所有 Selector 都已经在 loader 里加了 `status='ACTIVE'` 过滤；不要绕过去直接调 `/crud/*` 拿全量。

### 2. 编码禁手填，名称自动带出
**Why**：手填导致数据漂移、对账失败。
**How**：选了 code 后，对应的 name 字段设为 `readOnly` + `background: var(--bg-muted)` + `cursor: not-allowed`。

### 3. 字典禁硬编码 `<select>`
**Why**：枚举增加/翻译/排序变化时要满库改 select。
**How**：枚举走 sys_dict + DictSelect。新增 dict_type 必须配 TS 迁移 `apps/api/src/database/migrations/<ts>-*DictSeed.ts`（含 `up()/down()`，幂等 ON CONFLICT/NOT EXISTS）。

### 4. 凭证 / 合同 / 资质 / 照片禁 URL 文本框
**Why**：用户复制 URL 不靠谱、不可控权限、易过期。
**How**：用 AttachmentUploader（API 端是 `/api/upload/contract`）。如果数据库字段是单 string，存 `urls[urls.length-1]`；如果是 string[]，存原数组。

### 5. 主数据下沉至主数据中心
**Why**：业务单据页（销售/采购）不应直接建主数据。
**How**：禁建 = "新建 XXX" 按钮替换为指向 `/master-data/<type>` 的 `<a>` 链接 + 横幅说明"销售/采购视图（只读）"。保留浏览、状态切换、扩展信息编辑。

### 6. 库存台账唯一性
**Why**：旁路写 inv_batches/inv_ledger 会导致账实分离。
**How**：所有库存动作必须经 `apps/api/src/modules/wms/wms.service.ts` 或 `terminal/packaging.service.ts` 的统一接口。健康端点 `phoenix_inv_batches_total{status}` 监控状态分布。

### 7. 库存状态唯一来源
**Why**：每个模块自定义状态字段会导致定义漂移。
**How**：`inv_batches.status` 必须来自 `INV_STOCK_STATUS` 字典（5 态：AVAILABLE/RESERVED/QUARANTINE/DAMAGED/FROZEN）。

### 8. DataScope 三层
- `allowedCompanyCodes` ← sys_user_orgs 展开
- `allowedProjectCodes` ← sys_user_projects 追加
- `allowedWarehouseCodes` ← sys_user_orgs.warehouse_code ∪ sys_user_warehouse_scopes 额外授权
- ROLE_ADMIN / GROUP → isGlobal=true

实现在 `apps/api/src/modules/org/services/data-scope.service.ts`，写入 CLS `dataScope`，业务 service 读 CLS 做 `WHERE x IN (...)`。

---

## 踩过的坑（必须记得）

### 系统 `grep` 是 ugrep（macOS）
- 拒绝 `\s`、拒绝 `.{0,60}` 跨段复杂正则
- 静默返回 stderr 错误但 exit code 0 → **空 stdout 会被误判为"PASS"**
- 真 scope-audit 写法：用 `<input[^>]*field` 单字段窄正则 + 计数；或用 `onChange.*e\.target\.value` 抓"裸 input 写主数据字段"特征

### post-commit hook 已停自动推（2026-06-10 起）
- 当前 `.git/hooks/post-commit` 未安装；`git commit` 完只在本地落盘，不会自动 push
- 推 main = 大节点，需用户拍板才 `git push origin main`
- 若未来恢复自动推，必须显式安装并审查新的 `post-commit` hook

### 新迁移走 TypeORM TS（g195 起）—— 裸 SQL 双目录都已冻结
- ✅ **新 schema/数据迁移**：`apps/api/src/database/migrations/<ts>-PascalCase.ts`
  - 创建：`cd apps/api && pnpm migration:create src/database/migrations/AddXxx`
  - schema 变更：`pnpm migration:generate src/database/migrations/AddXxx`（entity diff 自动生成）
  - 必须实现 `down()`（CI 门禁 #2 启发判定：含 await/queryRunner/.query/dropX/addX 等业务关键词）
  - 部署链自动跑（g195-P3 / P3+）：
    - CI：`scripts/db-migrate.sh` 末尾 → `./node_modules/.bin/typeorm migration:run`
    - 生产：`deploy.yml` 在 `docker compose up -d --wait api` 后 `docker compose exec -T api ...`
- ❌ **顶级 `migrations/`**：46 条历史，G34 冻结，`.allowlist` 锁定
- ❌ **`apps/api/migrations/`**：169 条 baseline，g195-P5 冻结，`.allowlist` 锁定；已被 P2 桥接进 TypeORM `migrations` 表（视为"全已执行"）
- CI 门禁：违反 allowlist / 缺 down() / **up() 含业务数据 DML** → 红灯
  - g197-H 铁律:TS 迁移 up() **禁含 INSERT/UPDATE/DELETE/TRUNCATE/MERGE**(白名单:sys_dict / typeorm_metadata 等工具表)
  - **数据修复迁移豁免**(g198,2026-06-19):若是 NOT NULL 改造前置的"清 NULL + 去重"等合法治理 DML,在文件头 30 行内加 `@allow-data-dml: <reason>` 标记整文件豁免。例:
    ```ts
    /**
     * @allow-data-dml: 清 dept_code NULL→'' 占位 + 去重(NOT NULL 前置必需)
     */
    ```
  - 业务数据 seed 仍走 `scripts/` 运维脚本,不走迁移链
- 蓝图：`docs/migration-tooling-roadmap.md`；规范：`apps/api/src/database/migrations/README.md`

### 中文 docx 文件经常无关变动
- `docs/金凤凰ERP-生产初始化导入确认表-M5.docx` 会显示 modified 但不应入 commit
- staging 时只 `git add` 当阶段相关文件，**不要** `git add -A`

### 主数据 vs 工作流状态别混
- 任务要求"统一 5 态"是 **inv_batches.status**（批次库存状态）
- 不是 wms_inbound/outbound 等的 **workflow status**（PENDING/COMPLETED/CANCELLED）
- 两者**独立**

---

## Commit / Tag 命名规范

```
# Commit
feat: g4x <主题>
fix: <短句>
docs: <短句>
perf: <短句>

# Tag（阶段性产出物固定打 tag）
v3-<phase>-<topic>           # 如 v3-g4d-inventory-governance
v3-<feature>-YYYYMMDD        # 如 v3-ui-ux-phase1-design-system-20260530
```

Commit message 末尾自动加：
```
Co-Authored-By: Codex Opus 4.7 (1M context) <noreply@anthropic.com>
```

---

## 用户偏好（少打扰、直奔结果）

- 不要过度分析、不要复述任务、不要写"接下来我将..."的开场
- 适用验证必须真做，业务治理阶段按批准范围执行 API tsc、Web tsc 和 scope-audit，记录未执行项，避免空答 PASS
- 遇到 ugrep 之类的工具限制要明说，不要装作没事
- 在已批准的 G 阶段范围内连续推进审计、改造、字典、报告和验证，commit 与 tag 按各自授权执行
- 报告必须**回答用户列出的所有问题**（每个 G 阶段都有 7~8 题）

# 历史授权范围与当前边界（2026-06-04 · /Users/mac/phoenix-erp/**）

以下常规开发授权记录适用于当时指定的 macOS 项目范围。当前 WSL 工作树和任务按最新用户明确授权及安全红线执行。提交、打 tag、验证和业务变更均须在当轮授权范围内：
- 自由读 / 写 / 编辑文件
- 自由 git add / commit / tag（push 必须显式执行）
- 自由跑 pnpm / tsc / lint / curl localhost / docker compose
- 自由建迁移文件 / 改 service / 改前端
- 自由跑 G 阶段全闭环（审计→改造→字典→报告→验证→commit→tag）

**仍需先确认才能做的红线**：
1. **不可逆破坏性操作**：`rm -rf` / `git reset --hard` / `git push --force` /
   `git checkout --` / `git branch -D` / `git tag -d` / `git rebase -i` /
   `git commit --amend` 等
2. **操作项目外**：历史授权以 `/Users/mac/phoenix-erp/` 为项目边界。当前任务以已核定工作树及专项记录范围为边界，范围外的文件操作须先获用户明确确认。
3. **生产数据库写入**：实际在生产 DB 跑 DDL（创建迁移文件 OK，运行迁移需确认）
4. **改写已发布历史**：删除已 push 的 tag / amend 已推送的 commit
5. **外发**：ssh / scp / 调用第三方写 API / 上传非临时文件

历史权限源为 `.Codex/settings.local.json`（当时的 allow / deny 列表）。当前 WSL 执行依据本轮用户授权和当前运行环境权限。

---

## 凤凰 ERP 开发环境和任务收尾

对本仓库的本地开发、构建、测试任务执行以下要求。主协调负责只读裁定与验收，获准治理执行代理负责实际清理。只读分析、审查、计划、进度回复不触发删除。保留既有权限红线，本节不新增删除授权。需要确认的操作，先列出范围和风险，获准后再执行。不得扩大到其他项目、共享环境、生产或部署资源。

### 开始任务

- 先用 `git rev-parse --show-toplevel`、`git worktree list --porcelain` 和 `git status --porcelain=v1 -uall` 确认仓库、工作树和已有修改。只记录必要的路径、状态和大小，不读取或输出密钥、令牌、连接串或私密配置内容。
- 为任务分配唯一标识，优先复用合适的现有环境。仅在需要隔离时创建独立工作树或临时环境。尽量将新产物写入任务专用目录，避免复制整个项目、依赖和旧构建结果。
- 在已有的本地任务记录或已获准使用的私有目录中，按任务记录新建的资源、完整路径、用途、初始是否存在、服务标识、预计失效时间和证据位置。不要把运行清单提交到 Git。未登记或无法证明归属的历史资源仅列为候选。

### 完成、失败和中断

1. 先完成验证。保留对应提交或工作树状态、验证命令、测试结论、必要截图、脱敏日志和复现步骤。证据应放在待清理目录和待移除工作树之外，确认能打开且足以复核。不得将原始敏感日志复制到报告。
2. 只有任务已完成、无需继续预览或复验时，才收回本任务独占的资源。只关闭能通过任务记录和当前启动身份双重核实的临时进程或容器，不按端口或进程名批量终止。先确认容器可写层没有唯一数据，不删除数据卷。待验收、失败、中断或归属不明确时保留复现现场，注明原因和下次检查条件。
3. 先列出候选并核对路径与大小。仅在已有授权下清理本任务新建、可重建、无人使用的独占构建目录，例如 `.next/cache`、已停用临时副本的 `.next` 和 `node_modules`。确认依赖有锁文件、可重新获取，且无手工补丁。保留主开发环境依赖、共享包存储、交付版本和正在使用的构建。禁止按同名目录全盘删除。
4. 删除前逐项验证实际路径仍在任务专用范围内，检查路径各级、符号链接、联接和挂载边界。不得跟随链接清理目标。排除受版本控制的文件、用户文件、未提交改动、未跟踪源码、手工修改、嵌套仓库、共享资源和验收证据。遇到并发写入、权限不足、检查失败或用途不明时跳过该项。
5. 一律保护数据库、数据卷、迁移文件、备份、虚拟机镜像及其依赖链、环境配置、密钥和交付物。不得整删 `tmp`、`.tmp`、`.worktrees` 或 `~/.codex`。禁止 `git clean -fdx`、`git reset --hard`、强制移除工作树、全局 Docker 清理，以及自动关闭 WSL 或压缩虚拟磁盘。

### 工作树和过期环境

- **合并后收尾**：确认任务已合并后，主协调按任务 ID 只读复核本任务新建的工作树和树内外的 `tmp/`、`.tmp/` 产物，安排获准执行代理先将必要证据归档到树外，再执行下方任务检查和清理预演。合并不代表验收或删除授权。验收通过、已获相应授权且满足下列条件后，由获准执行代理按各自范围回收临时产物和普通工作树。未回收项须在交接或结项记录中列明路径、占用、保留原因及下次复核条件，条件满足时复查。
- 仅处理明确标记可回收的任务专用资源。任务结束时复查本任务的临时测试环境，过期只触发复核。核对任务是否结束、是否仍有持有者或活跃服务、是否仍需验收或复现。无明确释放记录的历史环境只报告。
- 从保留的工作树检查目标。确认目标与任务记录、Git 工作树清单一致。执行 `git -C "<目标路径>" status --porcelain=v1 -uall --ignored=matching`，单独核查被忽略目录中是否有本地配置、数据库、证据等。确认提交已包含在指定保留分支中，可用 `git merge-base --is-ancestor <目标HEAD> <保留分支>` 验证，退出码须为 0。无法核实、存在独有提交、锁定、子模块、其他会话占用、用户改动或未归档的本地文件时保留。
- 仅对已确认无用、满足以上条件的普通 Git 工作树，切换到保留的工作树后执行 `git worktree remove -- "<目标路径>"`。不使用强制参数，不删除分支，不移除当前工作树、主工作树或由 Codex 桌面应用管理的工作树。失败即保留并报告。

### 结束前核验

复查 Git 状态、工作树清单、证据可读性及剩余服务。对照清理前后的文件状态，确认无意外变化。复查 `df` 和目录占用，区分 Linux 内部释放量和 Windows 实际可用空间。没有可靠测量时标注估算或未测。重复执行应跳过已不存在的资源。

在最终答复中简要列出已清理内容、释放量、保留项及原因、证据位置、已执行和未执行的检查。无法安全清理时明确说明阻塞项，不声称已清理。

### 第二阶段工具入口

- 开发任务由获准治理执行代理在仓库根先运行 `pnpm -s maintenance:task list` 查重和复用，再用 `pnpm -s maintenance:task start --task-id <唯一ID>`。只读问答不用建任务。按 [生命周期](docs/development-environment/task-lifecycle.md) 登记服务、端口、目录及证据。只有 `allocate` 创建的专用目录可进入工具回收流程。
- 将脱敏验证证据与治理报告分别存入启动返回的 `archiveDir` 并登记。结束时运行 `pnpm -s maintenance:task check --task-id <ID>` 和 `pnpm -s maintenance:cleanup --task-id <ID> --dry-run`。真实验收、验证和授权分别确认，禁止把本轮结束视为任务完成。Stop Hook 只提示。
- 日常用 `pnpm -s maintenance:report --quick`，按需用 `pnpm -s maintenance:worktrees --deep --retain origin/main` 或 `pnpm -s maintenance:audit --deep`。大报告放主工作树私有目录，禁止提交。拒绝、锁冲突或部分执行时保留现场，查 [故障处理](docs/development-environment/troubleshooting.md)，不得放宽校验。
- 收尾按“任务及验证结果 / 证据位置 / 已回收项和 Linux 实测量 / Windows 实测或未知 / 保留项、风险与复核条件 / 未执行项”汇报。命令、授权和巡检详见 [治理手册](docs/development-environment/governance.md)。
