# 饲料台账与饲料物料 · 最终 MVP 设计（已审定）

2026-12-02 审查通过。实施顺序及验收安排见[分阶段实施方案](./feed-ledger-material-implementation-plan-20261202.md)。

**建议分两次交付。第一步让场长从物料档案查到刚维护的饲料，用现有按场账只读核对。第二步补齐采购编码、仓库逐行过账与切换控制后，才启用正式现场记账。** 单场可以先验证；只要还有农场依赖无场归属的旧账，两个系统就不能同时作为正式账源。本轮交付设计供审定。

审查基于从远端刷新的 `origin/main` 提交 `f141ffb83`，使用该提交的独立源码副本验证。该版流水线构建了 API 和 Web，但跳过生产部署；上一版 `7df90894c` 有成功的全量部署记录，两版之间仅变动维护脚本和工作流。截图和测试能定位页面分支，现场具体物料、角色授权和开关值仍需凭原单核定。[主分支源码][main] · [本版工作流][build] · [上一版部署][deploy]

## 两张截图分别说明什么

| 所在页面 | 查询与数据键 | 对现场的解释 |
|---|---|---|
| 截图中的「每日饲料台账」 | PC 请求 `GET /api/farm/feed/ledger?date=…`。该日有旧记录就原样返回；该日无记录且允许模板时，才遍历后端固定七项，按名称从**前一日**取余额和日用量。旧表唯一键为日期＋名称。 | “按农场核对新版饲料账”按钮、固定行序、玉米 15000、豆粕 6000、预混料 450 等默认值均吻合。昨天新增的自定义行也不会自动进入次日七项模板。凭截图无法区分当天已有七条保存记录还是刚生成模板。旧账的“0天”是手工余额除以日用量后取整，不能据此判断仓库无货。[旧页][oldpage] · [模板和读取][old] · [预警计算][alert] |
| 点击「按农场核对新版饲料账」 | 选择授权公司/农场和日期后，`GET /api/farm/feed/scoped/day` 从 `mst_materials` 查 `material_type='FEED_RAW'`、`status='ACTIVE'`、`unit` 非 NULL 且非空串的物料。再并入授权范围的当日已过账发放、该场当日或前一日已填过的编码＋单位。 | 新物料可以在收货前显示。历史事实可以在停用、改类或改单位后留在对应日期；只有与当前启用主档类型和单位匹配的行可继续填报。目录是共享主档，农场和仓库授权限制的是业务事实。纯空格单位在现有目录条件下也可能通过，应纳入校验。[新版查询与保存][scoped] · [新版界面][scopedui] |
| 「主数据中心 → 产品档案」 | 产品中心读 `mst_products`，编码打开产品详情。历史脚本单独写入了 `FEED_CORN` 至 `FEED_RICE_BRAN` 七种产品；另一份脚本向物料表写入 `MAT-FEED-CORN` 等饲料原料，例如玉米的单位是 `kg`。 | 同名商品可能有产品码、物料码和旧账中文名三种标识。产品列表“新增／编辑”分别看 `MENU_MD_PRODUCT:C/E` 等有效权限，SKU 关联入口也有单独权限。截图只显示部分列，不能据此认定该账号的实际授权。管理饲料应查**原单物料码**，无须给场长追加产品维护权。[产品页][product] · [操作权限][perm] · [产品种子][pseed] · [物料种子][mseed] |

疫苗和用药能随用途变化，是因为两条临床业务读取兽药目录的有效用途。物料表单的「兽药用途分类」只在类型为兽药时出现；饲料对应的是「物料类型 → 饲料原料」，字典码 `PRC_MATERIAL_TYPE/FEED_RAW`。生产现场口头都叫“用途”，对应的字段和读表方式不同。[物料表单][mat] · [类型字典][dict] · [疫苗目录][vet] · [用药校验][med]

## 从建档到下游使用

| 环节 | 已实现的关系 | 影响和待修点 |
|---|---|---|
| 建档与更正 | 主数据中心维护原物料编码、类型、规格、单位、状态；PC/移动采购快建复用物料运行时。好业财审核建档可按名称推断类型，批准后创建 ERP 物料。 | 非兽药的采购快建对启用同名物料可复用首条，规格、单位或类型不同的饲料有误选风险。好业财的名称推断属于候选信息，应核对原单、规格、单位。WMS 某些物料解析允许缺单位时回退“件”，新版目录却排除空单位，可能出现收货有批次、登记无候选。[采购快建][quick] · [好业财推断与审核][cj] · [入库身份解析][unit] |
| 收货入库 | 采购收货单确认在同一事务内调用 WMS，写入批次、正向流水、归属仓和采购单价；标准 WMS 入库也有物料身份。库存选择器区分 MATERIAL 和 SKU。 | 仓库收货和鸡舍领料是两笔不同业务。现场账不汇总当天所有入库；旧页“新建入库”只是跳到 WMS。产品存在并不能证明物料码下有可用批次。核验看原单、编码、单位、批次、库存状态和实际仓。[采购收货][receive] · [批次与成本][cost] · [统一品目][lookup] |
| 仓库发放到鸡舍 | 政策定义为 `FEED_DISTRIBUTION`、MATERIAL、FEED_RAW、去向 HOUSE。确认扣减库存并写 `FEED_ISSUE` 负流水。新版按**出库业务日期**、公司、鸡舍所属农场、授权仓及完成状态聚合，可展开单号、鸡舍、ERP 批次和数量。 | 电脑新建走批量入口。前端物料校验能区分 MATERIAL 与 SKU，未细分饲料类别；批量创建/确认解析明细身份，却缺少与单张接口等价的逐行饲料类型校验。普通物料指定批次及历史单位也应逐行与原单匹配。超出授权仓只显示部分发放，无仓查看权限显示待核。当前未认定现场已有错扣。[前端提交][batchui] · [策略][policy] · [批量明细][batch] · [确认明细][confirm] · [库存流水][issue] |
| 农场现场耗用与盘点 | 新版只保存 `farm_feed_days/items` 的实际耗用、现场盘余、备注，按公司＋农场＋日期＋物料码＋单位记录并检查版本。同场同日并发保存有冲突保护。昨日盘余只取前一日实盘；漏盘时为空。 | 仓库发放可追到鸡舍；现场实耗是场日汇总，无该笔实耗到鸡舍、鸡群和批次的分摊。保存现场账不应再扣一次仓库库存。当前表保存最新值与版本，缺少逐次修改前后值；归档引用清单尚未纳入现场饲料明细。[现场记录][write] · [存储结构][schema] · [主档引用][refs] |
| 生产日报、经营分析与成本 | 生产 BI 汇总日报 `brd_daily_logs.feed_consumed`。采购收货行带来的批次成本与场日实耗是不同粒度；新版现场账没有金额或计价字段。 | 搜索新版表及接口的业务调用，未见将场日耗用自动写入生产日报或核算到各鸡群。采购「饲料耗料对账」用批次创建日期汇总当前 `inv_batches.qty`，其中包含其他品类，出库还会改变该数量；设备一侧汇总每日最大值。查询失败可退成空数组。另一个「饲料采购分析」页面用通用分页收货列表汇总，到货明细、单位和饲料分类均需复核。这两项不能作为本次账实相符的验收依据。[日报事实][facts] · [生产 BI][bi] · [采购对账][recon] · [采购分析][analytics] · [收货列表][rlist] |

旧账只按日期和名称更新，同一天多场共用一条同名记录；鸡舍候选的权限过滤不能给旧金额或数量补上场归属。空配置为 LEGACY，指定一组公司/农场为 PILOT，星号为 ACTIVE。LEGACY、PILOT 默认先展示旧账，按钮均可打开新版；LEGACY 新版只读，PILOT 仅指定场允许新版写入，仍要有养殖编辑权限。ACTIVE 才全局关闭旧写，并限制非全局用户查旧账。PC 与移动共用切换组件，没有从截图读取生产配置。[切换与接口守卫][mode] · [前端分支][roll] · [移动入口][mobile]

## 行业对照

Codex《良好动物饲养规范》4.3 要求保存生产、分发和使用记录，以便向前查来源、向后查接收方；场内配料还涉及原料接收日期和所配饲料批次。WOAH 第 6.4 章同样强调可及时取得记录并追到前一来源、下一接收方。这些是追溯目标，具体主档用哪张表是 ERP 的设计选择。[Codex CXC 54-2004，4.3][codex] · [场内配料记录][mix] · [WOAH 6.4.4 第14项][woah]

**符合的部分**是新版以稳定物料编码、单位、仓库单和批次追到接收鸡舍，并分开记录仓库发放与现场实耗。**有证据的缺口**是旧账缺场和编码，新版发放按批、实耗按场日；仅凭台账不能从供应商某批饲料确认实际喂到哪些鸡群。若场内有原料混配，还需要原料批次到配合料批次的转换记录，再接鸡舍/鸡群与日期。要认定召回能力，须用一张实际收货单做一次正向和反向追溯；本报告不作属地法规合规认证。

## 独立复查后修正的设计决定

| 首轮方案中的问题 | 独立复查及主分支证据 | 最终决定 |
|---|---|---|
| 认为试点农场约定“只填一次”即可防双录 | 新版 POST 能按公司/农场限写，旧版 POST 没有场键；试点期间旧接口仍能写同日同名记录。开关无起始日，清空后回到旧模式。 | 只读试点与正式切换分开。正式切换用服务端统一业务日期和持久记录，暂停也保留截止边界。 |
| 只管快建，没有沿手机申请追到订单 | 手机快建调 runtime 接口，已有物料被选中后只回传名称；申请 DTO 丢失编码，转订单又沿用申请行的 itemCode。PC 采购快建还有另一条入口和权限。[移动选择与快建][mpick] · [手机提交][mdto] · [申请转订单][po] | 在手机保留原码，带入申请、订单、收货；已有缺码记录进入核对流程。 |
| “限制成饲料类”没有覆盖真实确认入口 | PC 新建和确认走批量接口，编辑却走单张 PUT。批量明细持久化 product_code 等字段，选批确认未完整对比编码、单位；确认阶段缺少源仓和目标鸡舍同公司断言。指定批次与自动选批的效期过滤不同。[编辑与提交][editui] · [选批][confirm] · [自动选批][pool] · [扣批条件][deduct] | 创建、编辑、确认均检查真实明细；锁定批次后复核身份、单位、公司、可用量和效期。按批次事实留痕。 |
| 未检查小数能否从草稿传到库存 | 冻结基线和历史 schema 快照的 wms_outbound_items.qty、actual_qty 均为 INTEGER，头表治理迁移改了头表精度。用基线原始明细 DDL 在隔离 PostgreSQL 18 验证，输入 0.375 和 1.625，实际存为 0 和 2。此结果仅证明该基线建表形态的风险。[历史结构][qtybase] · [头表精度][qtyhead] | 用实际迁移链重建查列类型，按需升级。以真实多行小数往返作为写账上线条件。 |
| 把两张采购报表都笼统列为后续优化 | “饲料采购分析”能识别响应的 items，但发 limit，服务端按 pageSize 分页、默认 20；页面按旧字段算重量/供应商，实际返回 camelCase 收货单头，缺饲料行。旧耗料对账的鸡舍过滤只作用于设备侧，库存侧无公司/仓范围过滤；SQL 出错可返回空数组继续判平衡。[分析页面][analytics] · [收货分页][rlist] · [旧接口][reconapi] · [旧计算][recon] | 有范围或数据质量疑点的旧输出先停止给出业务结论；重建统计另案。现场日账上线不能以这两个数签收。 |

## 第一阶段：找得到新品，沿原单找得到库存

**现场路径。** 在 PC「生产管理 → 饲料台账」、手机饲料入口以及「每日工作」卡片统一提供“按场查饲料”和“旧版手工账”。完成接口及权限交接核验后，默认打开按场物料列表；仍获准登记旧账的岗位有明确的原入口。日工作卡片去掉固定三种料和“现场实耗按鸡舍分配”的描述。查询使用已有 scoped/farms、scoped/day 和 rollout，不创建新目录。一个授权场自动选中，多个场由操作人选择；尊重移动端只读范围。新版服务不可用时显示失败/可重试，旧界面不得冒充当前目录。[共用切换组件][roll] · [手机入口][mobile] · [工作卡片][dailycard]

**第一阶段就要落在服务端的门禁。** 新上线的只读核对方式必须拒绝 scoped/day POST；正式切换机制未上线时固定只读，上线后无已生效的持久签认 D 仍拒绝。已有 PILOT/ACTIVE 实例须先盘点原回执并与场方签认写入交接；不能在旧试点仍可写时把该实例标为“只读上线”。旧 GET ledger、ledger-range 及旧 POST 一并核对现有菜单和后端范围；无可靠场键时，仅允许已有全局范围且具相应历史经办授权的人员按 V/E 办理。场长只核对明确归本场的历史清单。发布前安排原来依赖旧写岗位的承接人；承接未就绪则推迟该现场的入口变更，不能以放宽集团范围代替交接。

**一行的含义。** 当前可用候选按物料编码取 ACTIVE、FEED_RAW 且 trim 后单位非空；查询、canWrite 与保存采用同一判定。保留当日已过账和当日/前一日已登记的编码＋原单位，即使主档变更也可回看。有历史事实且主档失效的行只读，并说明原因。名称来自现行主档，旧表保存的原名保留；系统没有新账历史名称快照的时期只承诺追到原码、原单位和原单。现场可以按编码或名称定位，零库存不影响候选资格。[候选与聚合][scoped]

**反馈与权限。** 无授权农场、请求失败、当前无合格饲料、该物料无本日已过账发放和无仓查看范围分别提示。仓库发放显示 ALL／AUTHORIZED／NONE，部分仓的 0 解释为“已授权仓未查到”，NONE 显示“待核”。农场盘余和耗用按养殖范围授权；发放明细另取有权限的 WMS 菜单范围，保留当前选择口径，不能用普通养殖权限补出仓权。维护原档需 MENU_MD_MATERIAL:E，收货、发放跳转复用各自入口和菜单权限。未保存内容遇刷新、切账、换场、换日须保留或由用户确认舍弃；换账号清理草稿。模式或版本变更时保留本地草稿、刷新服务器范围和版本，展示冲突行，明确确认后再保存。[场与仓权限][mode] · [表单状态][draft]

**现场核验单。** 用现场原单上的物料编码、规格、单位、场、仓和业务日查资料。目录缺行时核主档；有行无数量时查出库原单、目标鸡舍、完成状态、授权仓和流水。若原批次为产品或 SKU 身份，交仓库与主数据人员核对原单，保留其历史身份；修正应有业务凭证，重复入库会虚增库存。用同一账号留存“原码、当前场、日期、候选结果、出库回执”即可验收第一阶段，零库存样例不用开单。

## 第二阶段：采购身份、收发和现场账的写入契约

### 1. 建档、分类与采购

- **当前物料码贯穿采购。** 主档、PC 采购快建、手机 runtime 快建和好业财审核落地分别接入校验。新建或修改类型时校验启用的 PRC_MATERIAL_TYPE；采购可以先登记待完善资料，只有核实基本单位后才开放饲料收货过账、发放和现场填报。对既有入库单明确提示去原主档补单位，保持原草稿；不得把缺失单位自动记为“件”。好业财保留审核流程，名称推断形成候选，审核人复核规格和单位。[类型校验][dictguard] · [采购快建][quick] · [好业财单位与推断][uom] · [WMS 单位回退][unit]
- **同名不自动合并。** 快建只复用唯一、启用且类型/规格/单位一致的候选；有歧义时提示原码并转主数据核对。同名产品不能替代物料。现有运行时查重以名称为主，DB 保证编码唯一；不放开同名建档规则。确属不同规格可沿现规则采用可区分的业务名称。并发快建须在事务中按规范化名称串行查重、落档和审计，不能只做前端防连点。[主档查重][dedup]
- **手机申请带码。** 选项传 code/name/spec/unit，申请草稿、重开、复制及提交均保留 itemCode；后端按原码验证身份、名称快照和单位，遇主档改名或规格冲突提示重新核对。申请转 PO、PO 行到收货逐行保留 itemCode。历史缺码申请可查询、可保存待核；进入正式饲料采购或库存过账前须由经办人选定唯一物料，保留更正凭证。非饲料的存量采购流程沿原契约。[手机提交][mdto] · [申请行保存][prline] · [转订单][po] · [收货确认][receive]
- **改类与改单位分开处理。** 允许将原料从 OTHER 纠正为 FEED_RAW 并保留原编码。当前库内批次若留有旧类型，按原单、码、单位和已批准的分类更正核认；未核认批次暂不可发。改库存基本单位、移出饲料类型、冻结前要检查正余额批次和在途单据；有未处理库存或在途单时禁止直接改单位或改出类别，给出原单处置路径。仅有已完结历史时经核准可更正，历史事实保留原单位。前后值、依据、操作者和更改在同一事务中保存。归档引用对 farm_feed_day_items 增加 archiveOnly 计数映射，沿用锁定机制；该表没有 created_at，不能照搬普通样例查询。受限用户只见适当提示。[主档变更][matchange] · [引用检查][refcheck]

### 2. WMS 发放与库存

**规则仅用于饲料发放及其批次。** 接受的单据为 FEED_DISTRIBUTION，目录身份为 MATERIAL、当前类型为 FEED_RAW，数量为正，单位为已核准的库存基本单位。目标为启用的鸡舍和农场；服务器由仓确定公司、由鸡舍确定农场和公司，两端须同公司且各在操作者对应权限内。跨公司调拨应先按原业务流程完成。有权看两个公司不能代替单据归属检查。创建时保存确定的公司、农场和鸡舍，确认时锁定并复核；若鸡舍已停用或归属变化，退回核对。新过账历史按确认时归属查，旧流水无归属快照且鸡舍发生调整的列为待核，不能随今日归属重分历史。[鸡舍范围查询][house] · [现行联表][scoped]

| 写入点 | 实施规则 |
|---|---|
| 单张及批量创建 | 从服务器主档解析**每一行**的稳定物料码、类型和基本单位，保存行快照。选择器按饲料政策过滤；服务器独立复核。超精度、非饲料或错误批次返回具体行号，整单回滚。批量有多种单位时，头表 qty 不得作为跨单位发放指标。 |
| 草稿修改 | 有明细的饲料单按明细读取、修改并在同一事务重算表头；实施第一版可将其限制为只读并提供重开正确草稿流程。不得让单张 PUT 只改表头、确认仍按旧行扣料。无明细历史单只在身份可证明时走已有单张路径。[PC 编辑][editui] · [表头更新][updateorder] |
| 确认、指定批次与自动选批 | 将当前使用独立 EntityManager 的去向查询移入本次库存事务；在同一事务管理器内锁定原单、核实源仓与目标归属，并按统一顺序锁相关主档和批次，避免核验后归属被并发修改。核对原单物料码、MATERIAL 身份、单位、归属公司、源仓、有效期、可用状态、隔离/适用冻结与余额。指定批次与自动选批执行同一准入规则；有到期日按效期优先、同效期按入库顺序。无效期可按既有业务规则处理，已过期的实物不可因回填单据日期而放行。老批次缺类型或与主档历史分类不符时，只有凭原码、原单、原单位和核认记录证明身份才可用；不能凭名称或将袋直接换算成 kg。 |
| 过账结果 | 确认成功才扣 inv_batches、写负向 inv_ledger、更新原单完成状态。每段留业务日期、公司、仓、农场、鸡舍、原单、物料、批次、数量和单位；复用 WMS 写流水服务。当天草稿不进入新版发放。用户保存现场实耗不会触发第二次库存动作。 |
| 幂等与旧单 | 单号在客户端首次提交前分配，超时重试沿用。相同单号先核原单授权，再比对规范化业务内容（公司、仓、去向、日期、明细身份、数量、单位、批次）；相同内容返回原回执，冲突返回 409。确认 DONE 返回原结果，编辑、取消和重复确认分别守状态机。历史待办缺行快照时，源单凭证可证明才准补核，有歧义保留原单待更正。已经完成的单据只读，不用新版规则改历史库存。[现有创建重试][orderretry] · [批量确认][confirm] |

**数量和单位不能在存储环节丢失。** 实施时先在隔离 PostgreSQL 从实际部署基线重建，检查出库头、明细 qty/actual_qty、批次 qty/qty_available、流水 qty_change 以及采购对应数量列的类型、范围和约束。对饲料通路中不支持三位小数的列，用 TypeORM TS 迁移扩精度并保留原范围；已有更宽列不降精度。新写入从单据、批次到流水按同一基本单位核对，不以 JS 浮点近似判平。既有 SKU 整数/包装换算仍走其原策略；原料行的身份快照与 SKU 包装数量快照分开。有小数或新业务记录时 down 必须拒绝有损降级。[冻结基线][qtybase] · [SKU 数量快照][qtysnap]

### 3. 现场账、报表及追溯

沿用 scoped/day 的公司、农场、业务日和 version，以及 items 的 materialCode、unit、consumed、counted、note。仅提交改动行；null 表示未填，0 表示实测为零。写入时复查农场在范围内且启用，锁主档、按场日校验版本；冲突返回 409 和当前版本，前端保留草稿供逐行复核。历史更正应保留前后值、经办人、时间、原因与版本；复用可事务写入的业务审计能力，不能只保留最后一次操作人。旧名改动不改变已保存数量。现场日报不含仓库成本。[写入契约][write] · [界面回执][draft]

发放是仓库到鸡舍，耗用及盘余是农场现场计量。仅在仓储覆盖完整、物料和单位一致、相邻日期实测且无未计退料/损耗/移交时，才展示“昨日实盘＋本日到舍－本日实耗－今日实盘”的待核差异；缺数、部分仓和断日显示原因，绝不替补 0。生产日报的鸡舍实耗独立进入 BI；本期只标明口径，不按鸡舍发放量自动分摊或回写实际耗用和成本。[日报事实][facts] · [生产 BI][bi]

**旧报表的处置。** 在修复前，饲料采购分析页显示数据来源待修，停止展示未经验证的重量/供应商 KPI。旧耗料对账保留路由与既有身份守卫，返回明确的“口径待修／暂不可用”，停止向调用者返回无范围聚合；上线前查清其他调用方并告知接口行为。下一阶段分别以授权的 CONFIRMED 收货**行**统计采购，以 WMS 已过账发放、库存期间变动、日报/计量证据分项对账。分单位汇总，有受控换算才报 kg；SQL 失败返回错误。验收包含非饲料采购、超过一页、跨月、跨公司/仓、缺数及空月份。[采购分析][analytics] · [旧接口][reconapi] · [收货列表][rlist]

**行业边界。** 本期目标是从采购原码、收货单和 ERP 批次追到接收鸡舍。按批实际饲喂、供应商原批号覆盖、原料混配后的产出批次和受影响鸡群，需要原始使用/生产记录另行建设；仅凭按场日耗用无法签收召回能力。在主分支 apps/api/src/modules、apps/web/src/app 检索 feed_formula、feed_mix、饲料配方、配料单等线索，未定位到可直接完成这一转换的事务链。若现场自配料或要求供应商批号召回，保留既有现场记录并单独验收正反向追踪。[Codex 场内配料记录][mix] · [WOAH 饲料追溯][woah]

## 正式切换、期初与暂停

**业务日期 D 是全体旧账使用场站最后一个旧账日的次日。** 以 Asia/Singapore 的业务日计算生效日和可登记的今天；过期准入以实际确认时的业务日为准。试点场可以先在生产只读核对、在隔离环境演练写入。如果某场仍须在 D 以后写旧表，推迟正式切换，其他场可继续查到新物料。若现场已启用 PILOT 或 ACTIVE，先清点实际已登记的场日与原单；保存、签认并衔接已有记录，禁止重新初始化开关或清除试点数据。

| 状态 | 旧账 | 按场账 |
|---|---|---|
| 尚未签认 D，只读核对 | 按核定现行流程办理；无场归属的数据只能由获准处理该历史账的岗位访问。先核实普通场长实际依赖，安排交接，避免把未分场数据发给各场。 | 查询候选和授权 WMS 流水。现场已开启的试点写入先盘点处理，不静默回退。新试点以只读核对为准。 |
| 已签认、尚未到 D | 继续旧账登记，服务端只收 D 前已发生的业务日期；禁止预填 D 及以后。 | 只读核对，不能提前记入 D。 |
| 已签认，D 起正式写入 | 服务端封闭常规旧写（含直接请求和历史补录）。旧资料在原授权范围只读，场长需要历史时由获权人员提供确认归本场的清单。 | 仅允许授权启用农场在 D 起登记已发生的业务；D 前历史保留只读。试点既有记录按原版本核对接续。常规端不接受未来实耗。 |
| 暂停与恢复 | 保留 D 和已签认历史，不因实例重启、清空环境变量或回滚页面恢复旧写。 | 暂停现场 POST，允许查询；保留 WMS 收发和原始现场记录。恢复后先查已提交回执，按原日期补录暂停期间事实，再验当日和次日盘余。 |

**服务端实现。** 正式启用前通过受控运维操作持久保存整套系统共享的切换记录（状态、D、版本、签认人/时间、原凭据引用），以不可改写的记录和审计保留每次状态变化。状态转换与旧、新两个 POST 在各自事务内锁同一条控制记录；多个 API 实例均读取该记录。先预置唯一控制记录再放行接单，防止首次建行和两个写接口并发时各读出不同状态；以事务内重新判定结果为准，客户端展示的阶段不能授权写入。环境变量可兼容旧部署或限制功能，不能覆盖已签认边界；新格式异常、相关数据表不全或控制状态不能确认则拒绝写并返回可诊断错误。切换前盘点所有场、D 前试点行、D 起已存在的旧行、在途写和实例版本；存疑先不生效。上线顺序为兼容迁移、支持同一写入控制的全部 API、Web/手机、核对、最后签认。有旧二进制未退场不得开放写。已切换后的代码回退先冻结两个现场写入口，直至兼容 D 的版本恢复；业务记录不做数据库降级删除。

**首日实例。** D 开班前按公司/场、物料码、基本单位实际盘点，签名清单附日期和原始凭据。现有 opening 只能读 D−1 已有实盘；没有该笔记录时，D 日页面显示“无昨日盘余，以首日实盘清单核对”，不伪造 D−1 实耗。D 日正常登记实际耗用、收班实盘，D+1 直接取 D 日 counted。已签认 D 的实盘更正要保存依据、前后值和当事日期，并提示复核 D+1 期初展示和差异；已保存的次日实耗不被自动重算。过往旧名的公斤、现行 kg 以及按袋收货只在原单和规格确认后对照，不自动迁移或换算。漏盘不会用更早余额填平。

## 数据与开发落点

| 交付包 | 最小持久化与接口变动 | 兼容要求 |
|---|---|---|
| A · 当前目录/入口 | 使用既有读取接口、范围和物料表。在 rollout/farms/day 可增加向后兼容的模式、只读原因、行状态；已存在的名称/码/单位/仓覆盖直接复用。 | 不开写、不迁移旧账，PC/移动、菜单、首页卡片和带日期的深链指向相同口径；缺表或读取失败明确提示。 |
| B · 主档与收发 | 复用申请行 itemCode、物料审计、WMS 扣批及流水。为新饲料发放明细保存服务端类型/物料码/基本单位身份，为新发放单保存业务发生时的目标场归属；在实施库逐项确认可复用字段，缺少才做可空增量列，新饲料单强制完整。另扩必要数量列。 | 保留旧 product_code、多态 SKU 路径及已过账历史。旧批次归属待核名单有原单、原批次、旧/新类型、量纲和负责人；缺证时阻断对应发放，其他正常业务继续。 |
| C · 正式现场记账 | 复用 farm_feed_days/items 及乐观锁。增加上节的持久切换记录，并接入事务审计；实施前确认审计表能保存主体、业务键、前后值、原因和版本。缺少等价能力时补最小结构。 | 不新建第二套物料或库存台账。所有新 schema 走 apps/api/src/database/migrations 的 TypeORM TS，带可验证 down()；历史业务数据只盘点，不在迁移里自动回填或改码。 |

A 可以独立发布并解决截图问题。B、C 是启用正式现场写账前的条件。历史批量清洗、产品与物料跨域映射、场内配方生产、自动预警、成本分摊及完整报表重建另案评审。

## 交付验收

| 责任人 | 必测场景 | 通过条件 |
|---|---|---|
| 场长＋主数据维护人 | 原编码 OTHER→FEED_RAW；仅产品同名；主档冻结、空白单位、零库存、历史改名或改单位；PC/手机各查一次 | 合格新品刷新可见，旧账已存行不变；当前候选、历史只读、待维护三者能辨认。 |
| 采购经办＋仓管 | PC/手机选择、保存并重开申请、PR 转 PO、采购收货；快建重名冲突、外部来源单位、同一收货重复确认 | 原码、单位和收货单可追到库存批次；同名不同规格不被首条覆盖；草稿无库存，确认只入一次。 |
| 仓管＋测试 | 单张、批量、编辑后确认，自动选批与指定批次；混入非饲料、错码、错仓/公司/舍、旧批次、过期、冻结、跨单位、缺码待办 | 合格两批按段入账；错误行整单无库存变化、无负向流水、无 DONE。历史已完成单可查。跨仓可见与可扣权限分别检验。 |
| 财务/仓管＋测试 | 0.375、1.625、0、负数、超过三位小数，大数量，kg/公斤/袋；同号同内容与不同内容、超时重试、并发确认 | 合法小数从草稿、确认、实扣、流水、当天发放到显示完全一致；不兼容量纲拒绝，库存和流水只变一次。 |
| 场长＋测试 | 场内期初 0，仓库收 100 kg，发 20 kg 到该场，吃料 12 kg，实盘 8 kg；另测部分仓、无仓、断日、跨场、并发及会话切换 | 仓库剩余 80 kg（仓期初为 0），本场发放 20 kg，实耗 12 kg，次日盘余 8 kg。保存现场账不再扣库；无权或信息不全时不报“平账”。 |
| 运维＋业务负责人 | 无 D、D 前后、普通账号直接调用旧/新 POST、多实例与旧客户端、暂停、清配置、重启、恢复及现场已有试点行 | 同一事实只能有一个正式录入入口；旧历史不外泄，D 及回执可复核。D 日起任一旧写仍成功即停止开放。 |
| 分析/质控负责人 | 旧对账、采购分析导航和日报口径；抽一笔收货，追到发放批次、鸡舍、场日 | 不输出无权限或口径错误的采购/耗用量。能指出追溯在哪一步到达鸡舍、在哪一步只能证明场日合计。 |

**签收材料**由原物料编码和原单、WMS 批次及流水、授权仓覆盖、农场实盘与次日回执、切换日期记录组成。本轮设计没有代填现场物料码、试点农场或 D，这三项须以现场凭据签认。

## 核验记录

四个独立只读审查分别覆盖主档/采购、WMS、切换/权限、下游报表，主协调按最新 origin/main 的实际入口和 SQL 裁决。本轮在该提交的隔离源码副本重跑已有基线，API 饲料控制器/服务、出库策略、采购收货共 31 项通过；Web 饲料页面、台账及出库表单共 18 项通过。另在一次性 PostgreSQL 18 验证了冻结基线整数明细的舍入。上述结果不等同于修复后端到端验收。

上一轮在相同提交完成 API/Web 类型检查及专用 PostgreSQL 场日账验证，复现旧表七行、新品改类后零库存进入新版，并验证授权仓、多批、版本冲突和事务回滚。现场账号权限、实际列精度、运行期开关、原物料、待办和物理盘点尚未核证。本轮仅更新此设计文件，业务代码、生产数据、部署和配置均待审定后按授权实施。[已有 PostgreSQL 用例][pg]

[oldpage]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/web/src/app/%28admin%29/breeding/feed/page.tsx#L91
[old]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/farm/farm-feed.service.ts#L10
[alert]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/farm/farm-feed.service.ts#L255
[scoped]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/farm/scoped-feed-ledger.ts#L40
[scopedui]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/web/src/components/breeding/ScopedFeedLedger.tsx#L158
[product]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/web/src/app/%28admin%29/master-data/products/page.tsx#L26
[perm]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/web/src/components/master-data/MasterDataRuntimePanel.tsx#L197
[pseed]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/migrations/20260605_glp1a2_meng_sai_master_data.sql#L77
[mseed]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/migrations/20260613_g91_materials_seed.sql#L13
[mat]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/web/src/app/%28admin%29/master-data/materials/page.tsx#L20
[dict]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/migrations/20260612_g86_materials_master.sql#L33
[vet]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/farm/immune.service.ts#L199
[med]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/farm/medication-record.service.ts#L245
[quick]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/product-master/controllers/lookup.controller.ts#L383
[cj]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/chanjet/chanjet-erp-master-business-review.service.ts#L1358
[unit]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/wms/wms.service.ts#L2125
[receive]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/procurement-v2/services/receipts.service.ts#L506
[cost]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/wms/wms.service.ts#L1352
[lookup]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/product-master/controllers/lookup.controller.ts#L301
[batchui]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/web/src/app/%28admin%29/warehouse/outbound/page.tsx#L324
[policy]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/wms/wms-outbound-policy.ts#L84
[batch]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/wms/wms.service.ts#L1626
[confirm]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/wms/wms.service.ts#L1682
[issue]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/wms/wms.service.ts#L2402
[write]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/farm/scoped-feed-ledger.ts#L102
[schema]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/database/migrations/1795565300000-ScopedFarmFeedLedger.ts#L21
[refs]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/master-data/master-data-references.service.ts#L79
[facts]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/farm/production-report-facts.ts#L28
[bi]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/analytics/services/production-analytics.service.ts#L28
[recon]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/procurement/procurement.service.ts#L412
[analytics]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/web/src/app/%28admin%29/analytics/feed/page.tsx#L108
[rlist]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/procurement-v2/services/receipts.service.ts#L195
[mode]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/farm/farm-feed.controller.ts#L9
[roll]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/web/src/components/breeding/FeedLedgerRollout.tsx#L54
[mobile]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/web/src/app/%28mobile%29/mobile/feed/page.tsx#L564
[pg]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/farm/scoped-feed-ledger.pg.spec.ts#L9
[main]: https://github.com/ivanzhao299/phoenix-erp-v3/tree/f141ffb83ecdff398ed758a8e565265138f6c90c
[build]: https://github.com/ivanzhao299/phoenix-erp-v3/actions/runs/46830378960
[deploy]: https://github.com/ivanzhao299/phoenix-erp-v3/actions/runs/46808718748
[codex]: https://www.fao.org/fao-who-codexalimentarius/sh-proxy/ar/?lnk=1&url=https%253A%252F%252Fworkspace.fao.org%252Fsites%252Fcodex%252FStandards%252FCXC%2B54-2004%252FCXC_054e.pdf#page=3
[mix]: https://www.fao.org/fao-who-codexalimentarius/sh-proxy/ar/?lnk=1&url=https%253A%252F%252Fworkspace.fao.org%252Fsites%252Fcodex%252FStandards%252FCXC%2B54-2004%252FCXC_054e.pdf#page=8
[woah]: https://www.woah.org/fileadmin/Home/eng/Health_standards/tahc/current/en_chapitre_control_feed_hazard.htm
[mpick]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/web/src/app/%28mobile%29/mobile/prc-request/page.tsx#L185
[mdto]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/web/src/app/%28mobile%29/mobile/prc-request/page.tsx#L480
[po]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/procurement-v2/services/orders.service.ts#L479
[editui]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/web/src/app/%28admin%29/warehouse/outbound/page.tsx#L311
[pool]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/wms/wms.service.ts#L2263
[deduct]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/wms/wms.service.ts#L2392
[qtybase]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/migrations/v3_schema_complete.sql#L448
[qtyhead]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/database/migrations/1785200000000-AddWmsIssueOutboundGovernance.ts#L59
[reconapi]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/procurement/procurement.controller.ts#L110
[dailycard]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/web/src/app/%28admin%29/daily-work/page.tsx#L49
[draft]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/web/src/components/breeding/ScopedFeedLedger.tsx#L70
[dictguard]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/master-data/master-data-runtime.service.ts#L462
[uom]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/chanjet/chanjet-erp-master-business-review.service.ts#L156
[dedup]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/master-data/master-data-runtime.service.ts#L417
[prline]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/procurement-v2/services/requests.service.ts#L130
[matchange]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/master-data/master-data-runtime.service.ts#L875
[refcheck]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/master-data/master-data-references.service.ts#L157
[house]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/wms/wms.service.ts#L483
[updateorder]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/wms/wms.service.ts#L1992
[orderretry]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/modules/wms/wms.service.ts#L1580
[qtysnap]: https://github.com/ivanzhao299/phoenix-erp-v3/blob/f141ffb83ecdff398ed758a8e565265138f6c90c/apps/api/src/database/migrations/1794268800000-PackageQuantitySnapshots.ts#L5
