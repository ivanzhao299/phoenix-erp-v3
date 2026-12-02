# 饲料台账与饲料物料 · 最终完整版 MVP 分阶段实施设计（供审查）

2026-12-02。依据[已审定的 MVP 设计](./feed-ledger-material-mvp-review-20261202.md)。本次终审再次核对远端 main，实施基线为 [f141ffb83](https://github.com/ivanzhao299/phoenix-erp-v3/commit/f141ffb83ecdff398ed758a8e565265138f6c90c)。本文供审查阶段范围、开发依赖和验收条件。现场启用日期 D 须由各旧账使用场共同交接后签认。

**第一项业务交付**是场长打开 PC 或手机，按原物料编码查到刚改为饲料的新品，即使库存为零。**最后一项业务交付**是所有旧账使用场站在同一个签认日 D 交接，收货、发放、实耗和次日盘余能用原单逐笔核对。第一项可以先交付给现场，整个项目不必等到正式切换才见效。

## 排期与依赖

**数据口径。** 当前目录来自物料档案 `mst_materials`，合格行为启用的饲料原料 `FEED_RAW`，且基本单位经去空白检查有值。旧账先读 `farm_feed_ledger` 当日已存行，无行时可生成七种固定模板；产品中心的 `FEED_*` 在另一张产品表。阶段 1 让场长用原物料码查目录，产品档案无需参与建档或授权。仓库发到鸡舍的数量来自已过账 WMS 单和流水，场内实际耗用、收班盘余由场长单独登记。[旧账与模板][template] · [按场事实与目录][scoped] · [设计中的产品与物料映射](./feed-ledger-material-mvp-review-20261202.md)

| 阶段 | 负责人及交付 | 开始条件 | 签收后开放的能力 |
|---|---|---|---|
| 0　基线和交接 | 主协调、QA、业务负责人建测试样例和现场交接清单 | 最新 main 与审定设计已对齐 | 开发可并行；现场开关保持现状 |
| 1　目录和入口（包 A） | 养殖 API、Web/移动、场长交付按场只读目录 | 0；现场发布前需确认旧账承接岗位和原试点回执 | **第一次交付：PC/手机可查新品，继续从 WMS 查原单** |
| 1R　旧报表处置 | 分析、采购 API 负责人停止不可靠输出 | 0，可与 1 并行 | 旧页面及接口明确告知口径待修 |
| 2　物料和采购（包 B） | 主数据、采购、外部档案审核负责人打通原物料码 | 0，可与 1 并行；采购和外部建档复用同一主档规则 | 采购申请保存、转单、收货后可追同一码 |
| 3　库存精度和发放（包 B） | 数据库、WMS、仓储前端、仓管交付逐行过账 | 盘库与扩表可先行；新收发链放行前须完成 2 | 饲料按真实批次、单位及公司发到鸡舍；仍不开放新版现场写账 |
| 4　现场账与切换控制（包 C） | 养殖 API、数据库、Web/移动、运维交付两条写路径的统一控制 | 接口和控制表可与 2、3 并行开发；联测以 1、2、3 为前置 | 隔离环境演练正式写、暂停、恢复；生产保持核对状态 |
| 5　联合验收和正式交接 | QA、所有旧账场站负责人、仓管、运维签认同一 D | 1、1R、2、3、4 已验收，旧实例退场，首日实盘安排和原凭据齐备 | **第二次交付：D 起写新版，D+1 核对昨日盘余** |

以下 PR 是建议的评审粒度。每个 PR 从届时最新的 origin/main 建分支，在描述里附基准 SHA、前置 PR、受影响入口、测试及回退条件。审定设计与本计划目前位于共享工作区，正式建实施分支时一并带入；不要把落后的本地 main 或无关工作区修改纳入实施。表中次序表达上线依赖，互不修改同一服务的工单可并行。

## 阶段 0 · 建立可重复核验的基线

- **主协调与 QA**记录 origin/main、涉及的迁移与接口版本；在隔离 PostgreSQL 18 重建实际迁移链。准备两公司、同公司两场、跨公司鸡舍、两个仓及完整/部分/无仓范围的账号。另备仅能查看的手机账号和已获授权的历史经办账号。
- **场长与主数据维护人**选取一笔可授权核验的原物料码、单位、规格和业务日，区分产品码与物料码。准备零库存新品、同名异码、未核旧批次、D−1 未盘及已盘两个样例。生产样例在原权限内留存，自动化使用合成数据。
- **仓管与运维**盘点现有 LEGACY/PILOT/ACTIVE 状态、各场旧写岗位和替班、历史已存场日、待确认单、原单号及回执；标出部署版本、API 实例和旧客户端。只从已获授权的运维证据确认现场状态。旧账没有场键，无法证实归属的行单列；不得按名称推算期初。
- **出口**为版本清单、权限矩阵、盘点表、可重复的测试场景。开发可用合成数据开始；原试点正在写或普通场长尚无历史经办承接人时，阶段 1 的现场切换暂缓。[旧写入口][feedctl] · [旧账与新账结构][schema]

## 阶段 1 · 让场长找到刚维护的物料

**A1 上线时就生效的范围规则。** 现有查询按鸡舍今日所属场归集历史发放，并按账号仓列表是否为空标注仓覆盖。对无全局仓权者，用所选公司有据可查的仓与账号获权仓取交集，再查数量和明细；交集为空返回 NONE 和空数量。能看乙场却只持有甲公司仓权的账号不能看到“乙场发放 0”。仓授权覆盖与发放归属可信度分开返回；已有旧流水仅在原单或有日期的历史资料能证明发放当时归属时计入该场。证据不足的历史区间显示“发放待核”，禁止展示为零、指定鸡舍给新的场或向无权用户披露其他场的凭据。B4/B5 的新快照未就绪时也执行此规则。验收同一鸡舍转场前后分查两场、不同公司仓权和零库存新品三个样例。[现行归集与覆盖][scoped]

**PR A1，养殖 API。** 在 FarmFeedController 和 readFeedDay 对齐目录与资格判定。当前候选为 ACTIVE、FEED_RAW、非空白基本单位；按物料码＋原单位保留当日发放、当日及前日的现场历史行。把“主档是否合格”“该农场/日期是否开放登记”“当前账号能否写”分别判定。旧客户端所需字段保持兼容，可增补只读原因及历史入口资格。保持养殖组织范围与 WMS 授权仓范围独立，NONE 返回待核，AUTHORIZED 的 0 只指授权仓。[按场查询与写入][scoped] · [菜单与开关][feedctl]

**PR A2，PC 和移动。** 修改共用切换组件、按场表单、桌面及手机壳和每日工作卡片。默认按场查码/名称，单场自动选择，多场由人选择；带日期入口正确落到业务日。保留获权岗位的旧账入口。区分空目录、零发放、部分仓、无仓、无场、加载失败；刷新、换日、换场、切页先处理草稿。旧 API 返回 rollout 404 时显示无法确认、可重试，更新现有 404 兼容测试的预期。[入口组件][rollout] · [表单与草稿][dayui] · [现有浏览器用例][browser]

**发布和签收。** A1、A2 可分别评审，读接口先以兼容形式就绪。在同一现场交接窗口先完成服务端流量隔离及守卫核验，再将兼容客户端切为默认按场。服务端收窄旧 GET ledger、GET ledger-range、POST ledger，并强制新 POST 只读。在 C 上线前，原环境变量中的 PILOT/ACTIVE 也不能单独授权新写；已有试点先交接，不能静默封账。历史访问须同时满足已有全局范围、核定的历史经办资格和菜单 V/E，不能只靠隐藏按钮或授予场长全局权。核验老客户端直接请求、手机只读及普通场长换场。场长从原码查到零库存新品，仓管能说明该日有无已确认发放，即可签收 A。若 UI 发布失败，保留服务端权限和只读约束，恢复兼容入口，安排历史经办人承接。

**历史经办授权落点。** A1 交付可撤销、可审计的服务端授权。优先复用独立可配置的菜单权限，以 V/E 分别控制旧账查询与过渡期登记；若现有权限只有宽泛的养殖权限，则增加专用历史权限项并接入现有 RBAC。总条件为养殖菜单相应动作、有效全局范围和具名经办人获授的历史动作，按实际鉴权规则验证管理员通配权限与经办名单的交集。生效前登记经办与替班、验证撤权和权限缓存失效。冻结后历史单日与区间只返回真实存档，未保存日返回空，模板只供获权人旧账录入时使用。[既有守卫][feedctl] · [模板分支][template]

**PR R，可独立发布。** 先查旧路由调用方和对外接口契约。饲料采购分析页停止请求并展示待修原因；旧耗料对账接口保留既有鉴权，返回稳定、非成功统计的“暂不可用”结果，不再执行无范围 SQL。前端验证没有虚假的零值、总重量或“平衡”；接口测试验证无聚合查询、无业务数据返回以及原权限守卫有效。页面回退须保留服务端停算；合同/外部调用方交接单列。完整统计、成本与配方追溯留在后续项目。[采购分析][analysisfeed] · [旧对账计算][recon]

## 阶段 2 · 从建档到收货使用同一个物料码

**收货验收范围。** B2 和 B5 共同覆盖采购收货确认调用的 `inboundFromReceipt`、标准仓储入库和历史兼容确认。按持久申请／订单／收货行核定原码、已核单位和采购约定，不用名称推断缺码行是饲料。未能证明身份的历史料行在正式步骤退回核对。有一行无法入账时，预期过账的整张饲料收货单保留待处理状态，核收货行、已收累计、批次、正流水同成同败。测试一单多行、分批收货、重复确认，以及另一并发事务同时改主档或单位。B4 验证精度前，阶段 2 可验建档和单据传码；涉及新增小数库存的发布须等 B4 生效。[采购确认][receipt] · [收货到 WMS][inpost] · [仓储入库接口][inroutes]

| 工单与落点 | 开发动作 | 合并证据 |
|---|---|---|
| B1 主档、快建及归档 | 在运行时和 PC 快建统一校验启用的 PRC_MATERIAL_TYPE。饲料可先补资料，基本单位未核实时阻止正式饲料过账与填报。快建在所有建档入口在同一规范化名称锁下、用本次事务串行查重，仅复用唯一且类型、规格、单位一致的启用物料；保留现有名称查重规则。改类/单位、冻结时锁原档，检查正库存、未完申请／订单／收货／出库和场日引用；保留 OTHER→FEED_RAW 的原码纠正。归档对 farm_feed_day_items 用 archiveOnly 计数，该表无 created_at，采用仅计数策略，不向范围外账号展示其他场明细。严格审计与写入同事务。[运行时][runtime] · [PC 快建][quick] · [引用锁定][refsvc] | 并发快建只生成一个码；同名冲突交人工；正库存/在途未处置时阻止换单位、移出饲料类或冻结；OTHER 原码纠正前后核对原单，旧类型批次须有核认凭据；仅有场日引用也挡归档；审计失败不留下半成品 |
| B2 手机申请、PC 复核、订单和收货 | 手机选择器回传 code/name/spec/unit 并替换默认“件”。换选、清空、改成自由文本须清理旧编码；申请 DTO 和草稿保存 itemCode。手机现有记录列表主要用于查看：为获权可编辑草稿复用既有详情/PATCH，重开或从已选明细复制时保留身份；提交已保存草稿沿用同一申请 ID。PC、服务端校验、审批后转 PO、收货确认均以原码核验；缺码旧单允许查看和留草稿，由经办人在正式采购/收货前核定，不能按同名自动配对。[手机提交][mobilepr] · [申请接口][prapi] · [转单][orders] · [收货][receipt] | 手机选中→保存→重开→提交→PO→收货→批次逐行对码和单位；重复确认只入库一次；采购人员不会因此新增主数据或产品权限 |
| B3 好业财审核建档 | 在 B1 规则之上核对来源名称、编码、规格和单位，沿用现有审核再创建 ERP 物料。区分源单位、候选归一显示和原库存基本单位，不把“袋”和“kg”静默换算；不回写外部系统或生成库存。[审核服务][chanjet] | 源候选、人工审核、落档与依据可追；同名冲突、单位不明进入待核；老物料码及历史批次可回查 |

B2、B3 在 B1 接口和匹配规则稳定后可并行。采购正式收货对饲料不得走空单位回退“件”。B1 负责人定义物料码、类型、规格与基本单位的共用判定；B2 与 B5 在各自已有事务内调用，涉及写入的库存／采购／场日入口和主档更改都锁同一物料，防止“查无在途”与首笔建单竞态。有错码或错单位时保留原草稿与已过账原单；回退界面也不得重新开放有歧义的自动复用。

## 阶段 3 · 先保住小数，再开放逐行发放

**PR B4，兼容迁移。** 从阶段 0 的完整迁移库取得出入库头、明细 qty/actual_qty、批次 qty/qty_available、流水 qty_change 和采购数量列的真实类型、精度范围与约束。冻结基线的出库明细两列为整数，头表扩精度不能作为明细已修复的证据。仅对不足的列按原范围扩至可存三位小数；原有更宽/numeric 列不降精度。先核查可复用列，再为发放明细补可空的物料身份与基本单位快照、为发放单补目标场归属快照。幂等采用已存规范化业务内容或等价指纹。旧行不猜码、不回填。TypeORM TS 增量迁移含 down()；存在新小数或有效快照时拒绝有损逆迁移。[冻结结构][baseline] · [既有迁移][precision] · [SKU 包装快照][qtysnap]

**PR B5，WMS 服务。** 复用现有 FEED_DISTRIBUTION 策略与库存流水写入器。单张和批量创建逐行解析真实 MATERIAL/FEED_RAW；一张单如含多种基本单位，表头 qty 不作为实物总量，按物料和原单位分组呈现。数量传递、存储、累计和对账使用十进制精度或校验过的整数最小计量单位，不用浮点近似判平。确认在同一事务按一致顺序锁原单、相关归属及批次。仓和鸡舍必须分别获权且同公司，创建快照与确认时所属场不一致则退回。指定批次和自动选批统一检查原码、基本单位、仓、公司、可用状态、隔离、效期和余额；多批按效期优先。发放结果每段可追回执，历史场属不明显示待核。相同单号先验证访问权再比内容，同内容重试返回原回执，内容变更返回 409；重复确认不重复扣。混合错误行整单回滚并标出行号。锁定的旧待办缺快照时，按唯一可验证的原单身份核认，否则保留待核。[出库策略][policy] · [批量创建及确认][wmsbatch] · [扣批流水][ledgerwriter]

**PR B5 的事务与入口验收。**

| 必须覆盖的入口 | 服务端交付与可验结果 |
|---|---|
| 批量、单张确认及通用 CRUD 兼容入口 | 锁定持久单头并查有无明细。在同一事务管理器的公共确认逻辑中，有明细逐行确认，无明细才核原单表头。通用 CRUD 将完成和编辑转发到 WMS；对饲料“编辑并完成”的组合请求采用整笔原子校验或直接拒绝，避免前半笔已改。两行不同物料的单据分别经过各入口，实扣和 actual_qty 始终逐行一致。[兼容入口][crudput] · [单张路径][singleconfirm] · [批量路径][wmsbatch] |
| 已提交但回执丢失 | 客户端固定同一次操作的单号，按实际持久单据鉴权后查询或重放创建；现有 orders/:order_no 查销售订单，须复用有原仓权限的准确查询或补按 outbound_no 的只读回执。比对首次提交的不可变规范化内容（仓/公司、日期、去向、每行码/单位/十进制数量/批次及重复行），单头当前状态另列。并发首次创建由非空单号唯一约束仲裁并重读，相同返回原回执，不同返回冲突。PENDING、DONE 和已取消的回执都执行原仓、单据类型和相应范围鉴权；超范围不给出原单内容。测试重放前后权限变化、并发首次创建及确认后重试。[现有单号处理][createagain] · [查询来源][orderread] · [历史唯一索引][orderno] |
| 鸡舍转场、批次更改 | 去向查询显式传本次事务的 manager。创建和确认均核仓、公司、鸡舍、启用场属。确认时锁并复核；成功后按保存的场属快照读新历史。无快照的旧发放须有证据证明当时场属才可归场；疑点交原授权岗位核对，不能因今日鸡舍归属将旧流水显示到另一场。指定批次与自动选批以实际确认时的新加坡业务日校验效期，另按单据业务日归集台账。测试建单后转场、停用、当日到期边界和回填旧日期。[原去向查询][destscope] · [现行发放归集][scoped] |

**PR B6，仓储界面及旧草稿。** 出库选项按饲料过滤；服务端保护全部就绪后开放新 UI。有明细的饲料草稿首版只读，禁用只改表头的编辑。对待重开原单提供有权限的受控取消或复用经核实满足同等约束的操作：锁原单、核原仓与状态、保存原因和经办人，原单保留为终态。替代单关联原号，原单仍能确认时不得重开。PC 的现有“删除”按钮使用通用 CRUD，饲料单须在服务端阻止物理删除，在页面改为对应的受控操作。取消与确认竞态只允许一方成功，已完成单留原回执，旧无明细单按原单核实。其他业务类型按原契约回归。[前端批量提交][wmsweb] · [通用删除路径][cruddelete] · [现有单张更新][wmsput]

**签收。** 在完整迁移库用两行 0.375 kg 和 1.625 kg 对比草稿重读、逐批扣减、负向流水和场日发放，结果分别精确保留，合计 2.000 kg。分别覆盖单张、批量、编辑后确认与受限草稿重开；另测历史待办缺码、原批次旧类型、跨公司鸡舍、错误基本单位、kg/公斤/袋、已过期指定批次、冻结、余额不足、混入非饲料、0/负数/超过三位小数及大数量。验证同号同内容、同号异内容、超时重试和并发确认，批次和流水只动一次。检验其他 SKU、包装换算、兽药和普通领用原有契约。升级窗口排空不具新保护的旧写实例，或暂时拦住受影响的饲料写请求；暂停 WMS 新发放只限受影响业务。回退保留扩展 schema 与原回执，不能把已有小数压回整数。[完整迁移库回归入口][wmspg]

## 阶段 4 · 正式现场账的服务端控制

1. **PR C1：存储与签认。** 数据库负责人创建兼容的 TypeORM TS 迁移，保存全系统唯一控制记录、状态、D、版本、操作主体、凭据及追加式状态审计；不在迁移 up() 中写业务数据。受控运维步骤幂等预置控制行，已存在时核对、不得覆盖 D。控制操作仅由现有获授权运维渠道按业务签认凭据执行，不随养殖编辑权限开放。服务端或受控命令在锁内校验操作身份、期望版本、状态转换、签认凭据和原因。D 一经签认即固定；同一操作凭据与同一内容重试返回原回执，版本过时、凭据复用但内容不同或再次改 D 返回冲突。缺行/异常/版本不一致时拒绝业务写。验证已有业务审计结构能在事务中保存主体、业务键、前后值、原因和版本；若不能，补最小结构。已签认记录不能有损 down。
2. **PR C2：旧写、新写、状态变更都通过同一个数据库控制点。** 在旧 saveLedger、新 writeFeedDay 和签认/暂停/恢复的事务内先锁同一预置行，再锁场日、物料和明细。按 Asia/Singapore 重新判定业务日。仅在未签 D、未封账且原旧流程已开放时，历史经办人可登记已发生的旧账业务。收班冻结后两口全关；签认后旧账始终关闭，D 到达并核准开班后只可写授权启用场的 D 至今天；再次暂停时两口全关。环境变量永远不能放宽持久边界。保留场日版本锁，更正、状态变化与审计同成同败；测试审计失败、死锁/重试及锁等待对无关场的影响。[旧事务][oldsave] · [场日版本与事务][scoped]
3. **PR C3：读回执、冲突、首日。** 读取接口按所选场和日期返回服务端实际可写性及原因。PC/手机保留草稿、区分 0 和未填，遇到 409 或回执不确定先复读版本及差异，再由操作者决定重提。不得因切换状态直接清空草稿；换账号须清理。首日缺 D−1 实盘时 opening 保持空值，并展示签认的首日盘点凭据或指引。只发改动行，用“物料码＋原单位”作行键，保留服务端一次最多 300 行边界，超限在提交前提示并保留草稿，不静默拆单覆盖版本。仅有完整仓覆盖、相同单位、相邻实盘且已核实其他变动时显示待核差异。更正保留原因并提示复核次日，不能改写次日实耗。[现场表单][dayui]

C1 可与 B4 协调迁移时间戳后独立开发。C2 与 A1 共用控制器，由养殖 API 负责人按 A1→C2 顺序落代码；C3 复用 A2 入口。先保持未签 D，待 B 与 C 的真库、并发、混合版本验收全部完成，再走阶段 5。

**控制行的锁与状态。** 日常写在数据库事务内以共享行锁（`FOR SHARE`）读控制行，签认、暂停、恢复取排他行锁（`FOR UPDATE`）。拿到锁后用数据库当前时钟换算 Asia/Singapore 业务日，再验状态与身份，随后锁相应业务记录。签认凭据列明已交接的公司／场，供服务端逐场判定；组织授权或环境变量单独扩大不能自动加场。新增启用场须有版本化的补充签认，既定 D 保持。场日写以公司、农场、日期的版本区分并发；不同农场可并行。控制操作必须等已受理事务结束再返回回执。隔离库以两条独立连接验证等待排空、锁等待跨午夜、不同场并行、同场同版本仅一笔成功。

| 服务端状态与操作 | 旧账常规写 | 新账常规写 |
|---|---|---|
| 交接前，控制记录未签 D | 仅已交接授权的历史经办人，限已发生业务；过渡方案不得重开已封旧写的原 ACTIVE 现场 | 只读 |
| D−1 收班封账及在途排空 | 关，等待已受理事务结束，清点最后成功回执并重查拟定 D 起有无旧行 | 关 |
| 已签 D，交接冻结中，或日历已到 D 但尚未解除冻结 | 关 | 关；即使开班延误，D 保持原值 |
| D 起，已经核准开班且解除冻结 | 关，含对 D 前的常规补录 | 仅启用、获权、已交接农场，D ≤ 业务日 ≤ 当天 |
| 签认后暂停、控制缺行或异常 | 关 | 关；状态可核时仍可按权限查询 |

签认操作的前置条件为收班已冻结、无在途旧事务、拟定 D 尚在未来。开班操作另验数据库业务日已到 D；D 前的恢复请求不能重开任一写口。签认路径先排空旧写再复查 D 起的记录；控制行持续保留冻结，直至 D 开班核准。未签 D 时只能凭记录取消本次交接、按原有边界恢复；已签 D 后恢复不能改变 D 或回开旧账。冻结范围只涵盖两条现场 POST；WMS 的故障单独处置。若多个场最后实际填报日期不同，D 按共同收班的最后旧账业务日加一确定，较早停填场由负责人确认空档或留存原始记录。

## 阶段 5 · 上线当日、次日与恢复

**下游签收由场长、仓管和分析／质控共同完成。** 取一笔收货沿“原物料码 → 收货行 → ERP 批次 → 发放单及分批流水 → 接收鸡舍”正查，再从鸡舍回查该单、批次和收货凭据。另核场日保存前后仓库余量相同、生产日报 `brd_daily_logs.feed_consumed` 与以它汇总的 BI 保持原口径，不随现场登记重复累计。现场实耗目前只能证明公司／场／日／物料／单位总量；成本、供应商原批号全覆盖、自配料批次和实际喂到的鸡群均需额外事实，不能作为本次签收承诺。[日报取数][dailyfact] · [经营分析汇总][dailybi]

| 时点 | 谁执行什么 | 放行或停止依据 |
|---|---|---|
| 签认 D 前 | 运维核对兼容迁移回执、控制行和**全部** API 实例版本；QA 用普通场长、只读手机、授权仓管、旧账经办人验证真实 UI 和直调 API。业务负责人核实所有旧账使用场最后登记日，清点已有试点行、未来旧行、在途请求和已发放原单。 | D 必须是所有旧账使用场最后旧账日的次日。任何场仍需旧写、旧实例未退场、原试点记录或归属有争议，维持按场只读；不签 D。 |
| D−1 收班至 D 开班 | 运维冻结现场旧、新写入口；排空在途事务，复核最后旧回执和拟定 D 起的异常旧行。业务负责人签认后，运维在新加坡时间 D 日 00:00 前将 D 和凭据写入共享控制记录。场长与仓管在当班首笔收发、实耗前按码和单位签首日实盘清单，注明 D−1 是否实测。D 已到、清单及实例证据齐全，方解除交接冻结。 | 已冻结后迟到的旧请求不得成功。任一在途事务未结清、发现 D 起仍有旧写，或未签而错过午夜，则保持冻结核对；未签的日期可另议，已签的 D 保持。保留收班、签认和开班三份带时间回执。 |
| D 当班 | 验收样例取仓及现场期初均 0。采购收 100 kg、仓库向该场两批合计发 20 kg、场内实耗 12 kg、实盘 8 kg。QA 核对“仓库余 80、发放 20、现场耗用 12、实盘 8”；日账保存后仓库不再变动。实际生产用真实发生的原单核对，不为验收制造收发。 | 有一笔误扣/重扣、跨场串账、越权可见、D 起仍可旧写，立即暂停受影响写口并保全回执；正常 WMS 是否继续按故障范围判断。 |
| D+1 | 场长确认昨日实盘是 8 kg，或在缺盘场景清楚显示待核；业务负责人核对已授权仓覆盖、日账更正审计和历史查阅方式。 | 以 D 和 D+1 两日回执签收；部分仓不输出全场平账结论。 |
| 暂停、恢复与代码回退 | 暂停现场记账保留 D、WMS 单及现场原始记录。恢复时先读旧回执再按实际业务日补录。若必须回滚 API，先在入口冻结两条现场写路径，验证所有可接流量的实例均遵守 D 后再解除。 | 清空配置、重启或回退客户端均不得把旧写重新打开。保留迁移和业务记录，记录暂停/恢复原因及签认人。 |

## 验证与交付证据

**发布依赖也要验收。** A1/A2 现场交接前按实例清册核验旧 GET 两条、旧 POST 和新版 POST。在全部流量已指向具备约束的实例前，通过入口隔离不兼容实例／路由；仍在使用的 PILOT/ACTIVE 先签原回执与承接办法。旧客户端、缓存页面、缺少 rollout 路由不能自动开放旧账。阶段 A 回退和自动镜像回滚同样受此限制。B4/C1 由受控发布链先扩 schema，凭候选迁移执行记录、列精度和全部服务实例版本签收；仅合并 PR 或构建成功均不足以开写。上线前在隔离环境演练自动回滚，若候选上一个可回退版本尚不遵守 D，发布窗口先独立冻结现场入口，直到切回已核证版本。[部署与自动回退][deployrollback] · [迁移与镜像切换][deployfirst]

**跨模块自动化由 QA 牵头，采购、WMS、养殖共同交付。** 在现有 regression 工作流“完整迁移 PostgreSQL 18”步骤之后增设必跑的饲料链路测试。从同一迁移模板复制专属测试库，经真实 Nest HTTP、菜单与范围守卫，分角色完成申请、审批转 PO、分批收货、批次发放、现场保存和次日读取。测试用 API 操作，用数据库逐行核对单据、批次、流水及场日版本。至少一次走 PC 或手机真实表单与同一套隔离服务，另一个端验证查码、只读和冲突。候选 SHA 上要求指定用例实际执行且零跳过；缺测试库、缺用例、未执行该工作流均不能签收。阶段 5 的双实例跨午夜测试可用可控业务时钟或确定性数据库测试边界，线上时钟始终以数据库为准。[完整迁移工作流][wmsci] · [轻量场日测试][feedci] · [界面模拟用例][browser]

以下是实施阶段的执行入口。三名独立复核人分别审查仓储事务、现场切换与权限、审定设计到阶段验收的对应关系。主协调复查通用 CRUD、生产部署顺序和真实操作入口，并在修订后复核签认状态表。本轮已校核方案和源码引用，业务实现、候选版本测试及现场交接留待实施。每个实施 PR 记录实际执行的命令、SHA、数据库版本、通过/失败/跳过项及其原因。

| 检查 | 执行入口 | 证据要求 |
|---|---|---|
| 类型、lint、迁移治理 | 根目录执行 `pnpm typecheck`；涉及 API 执行 `pnpm lint:api`，涉及 Web 执行 `pnpm lint:web:changed` 和 `pnpm lint:web:ratchet`。迁移执行 `bash scripts/check-ts-migration-down.sh`、`bash scripts/check-ts-migration-no-data-dml.sh`、`node scripts/check-constraint-drift.js`，涉及实体按 CI 核对漂移。 | 附基线与候选结果；完整迁移前后核对列精度、约束、旧 API 在扩展 schema 上的兼容性及禁止有损降级；不更新 baseline 掩盖新增错误。 |
| 主档、采购、WMS 单测 | 在 apps/api 执行 `pnpm exec jest --runInBand --runTestsByPath` 加对应 spec：master-data-runtime.service、master-data-references.service、lookup.controller、chanjet-erp-master-business-review.service、orders.service、receipts.service、wms-outbound-policy、wms.service。 | 按 B1–B6 场景补有针对性的断言。仅策略函数通过不能证明页面的批量确认安全。 |
| 场日控制器与真实数据库 | 在 apps/api 执行 `pnpm exec jest --runInBand --runTestsByPath src/modules/farm/farm-feed.controller.spec.ts src/modules/farm/farm-feed.service.spec.ts`。专用场日 PG 用例由 production-remediation-acceptance 建立 localhost fixture 和 owner，再执行 scoped-feed-ledger.pg.spec.ts；完整迁移库存库见 regression 工作流。 | 新增两独立连接/实例同时签认与写入，以及暂停、恢复、重试、D 边界用例；普通场长和仅有旧账经办资格者均无法执行切换指令，有 HTTP 入口时验 403。验证范围可见性和事务守恒。场日轻量 fixture 无法证明实际 WMS 列精度；必须另跑完整迁移 PG。缺 fixture 而跳过不能记为通过。[场日 CI][feedci] · [库存 CI][wmsci] |
| PC、手机、接口与真链路 | 在 apps/web 执行 `pnpm exec vitest run src/lib/feed-ledger.test.ts src/__tests__/breeding-feed-layout.test.ts src/lib/warehouse-outbound.test.ts`。扩展现有 Playwright 的桌面/手机用例，再以隔离 API 和 PG 跑一次“采购→收货→批次→发到鸡舍→按场实耗→次日盘余”。 | 路由 mock 只证明界面表现；需分别提交真 API 权限、库存流水和截图证据。scope 核查至少一组跨公司、同公司跨场、部分仓、无仓和旧全局账。 |

签收记录建议采用同一行字段：**阶段/版本、场与业务日、操作者岗位、物料码和单位、PR/PO/收货/出库单号与批次、授权仓覆盖、前后数量/版本、结论和例外负责人**。阶段 1 看新品可见；阶段 3 看库存和流水一致；阶段 5 看单一写入口与两天盘余。生产账号、现场物料、变更窗口和 D 由对应业务负责人按原凭据填写。

[feedctl]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/farm/farm-feed.controller.ts#L58
[template]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/farm/farm-feed.service.ts#L37
[crudput]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/generic-crud/generic-crud.controller.ts#L797
[cruddelete]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/generic-crud/generic-crud.controller.ts#L838
[singleconfirm]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/wms/wms.service.ts#L2150
[createagain]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/wms/wms.service.ts#L1580
[orderread]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/wms/wms.service.ts#L1458
[orderno]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/migrations/20260607_g17_outbound_dict_seed.sql#L42
[destscope]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/wms/wms.service.ts#L471
[inpost]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/wms/wms.service.ts#L1313
[inroutes]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/wms/inbound.controller.ts#L30
[deployrollback]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/.github/workflows/deploy.yml#L975
[deployfirst]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/.github/workflows/deploy.yml#L1271
[dailyfact]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/farm/production-report-facts.ts#L28
[dailybi]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/analytics/services/production-analytics.service.ts#L31
[schema]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/database/migrations/1795565300000-ScopedFarmFeedLedger.ts#L6
[scoped]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/farm/scoped-feed-ledger.ts#L40
[rollout]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/web/src/components/breeding/FeedLedgerRollout.tsx#L24
[dayui]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/web/src/components/breeding/ScopedFeedLedger.tsx#L70
[browser]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/web/e2e/production-operator-feedback.spec.ts#L59
[analysisfeed]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/web/src/app/%28admin%29/analytics/feed/page.tsx#L108
[recon]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/procurement/procurement.service.ts#L392
[runtime]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/master-data/master-data-runtime.service.ts#L875
[quick]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/product-master/controllers/lookup.controller.ts#L386
[refsvc]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/master-data/master-data-references.service.ts#L157
[mobilepr]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/web/src/app/%28mobile%29/mobile/prc-request/page.tsx#L480
[prapi]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/procurement-v2/controllers/requests.controller.ts#L53
[orders]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/procurement-v2/services/orders.service.ts#L479
[receipt]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/procurement-v2/services/receipts.service.ts#L506
[chanjet]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/chanjet/chanjet-erp-master-business-review.service.ts#L1358
[baseline]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/migrations/v3_schema_complete.sql#L448
[precision]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/database/migrations/1785200000000-AddWmsIssueOutboundGovernance.ts#L59
[qtysnap]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/database/migrations/1794268800000-PackageQuantitySnapshots.ts#L5
[policy]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/wms/wms-outbound-policy.ts#L84
[wmsbatch]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/wms/wms.service.ts#L1560
[ledgerwriter]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/wms/wms.service.ts#L2402
[wmsweb]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/web/src/app/%28admin%29/warehouse/outbound/page.tsx#L324
[wmsput]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/wms/wms.service.ts#L1978
[wmspg]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/wms/inventory-workflows.pg.spec.ts#L32
[oldsave]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/farm/farm-feed.service.ts#L78
[feedci]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/.github/workflows/production-remediation-acceptance.yml#L105
[wmsci]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/.github/workflows/regression.yml#L200
