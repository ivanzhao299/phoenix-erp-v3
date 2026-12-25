"use client";
import { SaleOwnerCell } from "@/components/SaleOwnerCell";
import { useState, useCallback, useEffect, useMemo, useRef } from "react";
import { usePathname } from "next/navigation";
import { flockBusinessToday } from '@/components/flock-lifecycle-form';
import { crudApi } from "@/lib/api-client";
import { DataTable, type Column } from "@/components/data-table/DataTable";
import { RightDrawer } from "@/components/ui/RightDrawer";
import { CrudForm, type FormField } from "@/components/ui/CrudForm";
import PageHeader from "@/components/PageHeader";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { useLanguage } from "@/contexts/LanguageContext";
import { useAuth } from "@/contexts/AuthContext";
import { Plus } from "lucide-react";
import BatchDocumentEditor, { newBatchLine, type BatchHeader, type BatchLine } from "@/components/warehouse/BatchDocumentEditor";
import apiRequest from "@/lib/api-client";
import {
  OUTBOUND_DESTINATIONS,
  STANDALONE_OUTBOUND_TYPES,
  constrainOutboundBatchLine,
  validateOutboundBatch,
  resetOutboundDestination,
  ISSUE_OUTBOUND_TYPES,
  canCreateOutboundType,
  isStandaloneOutboundType,
  validateOutboundDestination,
  validateOutboundItem,
  validateOutboundQuantity,
} from "@/lib/warehouse-outbound";
import { formatMasterData } from "@/lib/business-display";
import { masterNameWithCode } from "@/lib/localized-master-data";
import { invalidateBatchLookups } from "@/lib/request-cache";
import { omitEmptyIdentityFields } from "@/lib/selector-pick";
// g200e 模板 token(2026-06-20)
import {
  primaryActionButton, actionPill, toolbarFilterPill, moneyCell, inlineAlert,
} from "@/components/design-system/cockpit-styles";

type ActionTone = "default" | "success" | "warning" | "danger" | "info" | "brand";

// ✅ V3 表: wms_outbound（实表列：outbound_no/type/item/qty/status/picker/ref_no/
//    order_no/operator/destination_type/destination_house_code/remark
//    + G17 补：warehouse_code/batch_no/attachment_url/date/destination_customer_code/
//      site_code/company_code）
const TABLE = "wms_outbound";

const getStoreCode = () => {
  try { return JSON.parse(sessionStorage.getItem("phoenix_user") || "{}").storeCode || ""; }
  catch { return ""; }
};

// 出库类型（与 sys_dict.INV_OUTBOUND_TYPE 对齐，G17 seed）
const OUT_TYPES = [
  "",
  "SALE",
  "TRANSFER",
  "PRODUCTION_USE",
  "FEED_DISTRIBUTION",
  "MEDICINE_DISTRIBUTION",
  "LOGISTICS_USE",
  "SPARE_PART_USE",
  "OFFICE_USE",
  "MAINTENANCE_USE",
  "SCRAP",
  "RETURN",
] as const;

const ISSUE_TYPES = new Set<string>(ISSUE_OUTBOUND_TYPES);

type Row = Record<string, unknown>;

export default function OutboundPage() {
  const { t, lang } = useLanguage();
  const pathname = usePathname();
  const issueOnly = pathname === "/warehouse/issues";
  const { user, canCreate, canEdit, canDelete, hasPermission } = useAuth();
  const currentOperator = masterNameWithCode(String(user?.name || ""), String(user?.username || ""));
  const canCreateInout = canCreate("MENU_WMS_INOUT");
  const canEditInout = canEdit("MENU_WMS_INOUT");
  const canDeleteInout = canDelete("MENU_WMS_INOUT");
  const canCreateIssue = canCreate("MENU_WMS_ISSUE");
  const canEditIssue = canEdit("MENU_WMS_ISSUE");
  const canDeleteIssue = canDelete("MENU_WMS_ISSUE");
  const canViewIssue = hasPermission("MENU_WMS_ISSUE", "V");
  const outboundPermissions = useMemo(() => ({ inout: Boolean(canCreateInout), issue: Boolean(canCreateIssue), issueOnly }), [canCreateInout, canCreateIssue, issueOnly]);
  const allowedBatchTypes = useMemo(() => STANDALONE_OUTBOUND_TYPES.filter(type => canCreateOutboundType(type, outboundPermissions)), [outboundPermissions]);
  const batchPolicy = useMemo(() => ({
    typeValues: allowedBatchTypes,
    destinationValues: (header: BatchHeader) => OUTBOUND_DESTINATIONS[String(header.type)] ?? [],
    transformHeader: resetOutboundDestination,
    transformLine: constrainOutboundBatchLine<BatchLine>,
    validate: (header: BatchHeader, items: BatchLine[]) => validateOutboundBatch(header, items, outboundPermissions),
    showDestinationName: true,
  }), [allowedBatchTypes, outboundPermissions]);
  const canCreateAny = canCreateInout || canCreateIssue;
  const canEditAny = canEditInout || canEditIssue;
  const [expiryError, setExpiryError] = useState("");
  const feedRequestNo = useRef('');
  const [canInspectReceipt, setCanInspectReceipt] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [cancelReason, setCancelReason] = useState('');
  const [drawerOpen,   setDrawerOpen]   = useState(false);
  const [editing,      setEditing]      = useState<Row | null>(null);
  const [saving,       setSaving]       = useState(false);
  const [refreshKey,   setRefreshKey]   = useState(0);
  const [confirmOpen,  setConfirmOpen]  = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<Row | null>(null);
  const [typeFilter,   setTypeFilter]   = useState(issueOnly ? "PRODUCTION_USE" : "");
  const [confirmingNo, setConfirmingNo] = useState("");
  const [batchHeader, setBatchHeader] = useState<BatchHeader>({ date: flockBusinessToday(), type: "SALE", warehouse_code: "", destination_type: "CUSTOMER" });
  const [batchItems, setBatchItems] = useState<BatchLine[]>([newBatchLine()]);

  // 当前用户的 site/farm 推导 — 用于 Selector 过滤
  const userStore = useMemo(() => getStoreCode(), []);
  const isSite = userStore.startsWith("SITE-");
  const siteCode = isSite ? userStore : undefined;

  // g200e:tone 替换 cls,接 actionPill(tone)
  const TYPE_LABEL: Record<string, { label: string; tone: ActionTone }> = {
    SALE:                   { label: t("ui.销售出库",     "销售出库"), tone: "info"    },
    TRANSFER:               { label: t("ui.调拨出库",     "调拨出库"), tone: "brand"   },
    PRODUCTION_USE:         { label: t("ui.生产领用",     "生产领用"), tone: "success" },
    FEED_DISTRIBUTION:      { label: t("ui.饲料发放",     "饲料发放"), tone: "success" },
    MEDICINE_DISTRIBUTION:  { label: t("ui.兽药发放",     "兽药发放"), tone: "success" },
    LOGISTICS_USE:          { label: t("ui.后勤领用",     "后勤领用"), tone: "brand"   },
    SPARE_PART_USE:         { label: t("ui.配件领用",     "配件领用"), tone: "brand"   },
    OFFICE_USE:             { label: t("ui.办公领用",     "办公领用"), tone: "info"    },
    MAINTENANCE_USE:        { label: t("ui.维修领用",     "维修领用"), tone: "warning" },
    SCRAP:                  { label: t("ui.报废出库",     "报废出库"), tone: "danger"  },
    RETURN:                 { label: t("ui.退货出库",     "退货出库"), tone: "warning" },
  };

  const STATUS_BADGE: Record<string, { tone: ActionTone; label: string }> = {
    PENDING:   { tone: "warning", label: t("status.pending",   "待出库") },
    PICKING:   { tone: "info",    label: t("status.picking",   "拣货中") },
    DONE:      { tone: "success", label: t("status.done",      "已出库") },
    CANCELLED: { tone: "default", label: t("status.cancelled", "已取消") },
  };

  // G17：FIELDS 与 wms_outbound 真实列对齐
  //   warehouse_code: 出库源仓库（SiteCode 过滤）
  //   type:           出库类型（sys_dict INV_OUTBOUND_TYPE）
  //   destination_type:  去向类型（sys_dict INV_OUTBOUND_DEST_TYPE）
  //   destination_house_code:    去向鸡舍（当 dest_type=HOUSE）
  //   destination_customer_code: 去向客户（当 dest_type=CUSTOMER）
  //   item:    物料（SKU code）
  //   batch_no: 批次（可选，关联 inv_batches）
  const FIELDS: FormField[] = [
    { key: "outbound_no",    label: t("ui.出库单号", "出库单号"), type: "text",   placeholder: t("ui.留空自动生成WO", "留空自动生成 WO-XXXXXX") },
    { key: "date",           label: t("ui.出库日期", "出库日期"), type: "date",   required: true },
    { key: "type",           label: t("ui.出库类型", "出库类型"), type: "dict", dictType: "INV_OUTBOUND_TYPE", required: true,
      // 普通页面可创建所有允许独立出库的类型；领用类型仍受 MENU_WMS_ISSUE
      // 控制，调拨/盘亏等专用事务类型不会进入独立出库表单。
      allowedValues: OUT_TYPES
        .filter(type => canCreateOutboundType(type, {
          inout: Boolean(canCreateInout),
          issue: Boolean(canCreateIssue),
          issueOnly,
        })),
      validate: value => isStandaloneOutboundType(value)
        ? undefined
        : t("ui.该类型必须通过专用业务流程", "该类型必须通过专用业务流程") },
    { key: "warehouse_code", label: t("ui.出库仓库", "出库仓库"), type: "warehouse", required: true,
      ...(siteCode ? { filterBy: { siteCode } } : {}) },
    { key: "item",           label: t("ui.库存物料/SKU", "库存物料/SKU"), type: "inventory-item", required: true,
      validate: validateOutboundItem,
      onPickKeys: {
        item_name: "itemName",
        item_type: "itemType",
        material_type: "materialType",
        material_code: "materialCode",
        sku_code: "skuCode",
        product_code: "productCode",
        unit: "unit",
      } },
    { key: "item_name",      label: t("ui.物料名称", "物料名称"), type: "readonly" },
    { key: "unit",           label: t("ui.计量单位", "计量单位"), type: "readonly" },
    { key: "batch_no",       label: t("ui.库存批次", "库存批次(可选，不选则按物料先进先出)"), type: "batch",
      onPickKeys: {
        item: "inventory_item_code",
        warehouse_code: "warehouse_code",
      } },
    { key: "qty",            label: t("ui.出库数量", "出库数量"), type: "number", required: true,
      validate: validateOutboundQuantity },
    { key: "destination_type",          label: t("ui.去向类型", "去向类型"), type: "dict", dictType: "INV_OUTBOUND_DEST_TYPE", required: true,
      allowedValuesByField: { field: "type", values: OUTBOUND_DESTINATIONS },
      validate: (value, values) => validateOutboundDestination(values.type, value) },
    { key: "destination_house_code",    label: t("ui.领用鸡舍", "领用鸡舍"), type: "house",
      required: true,
      visibleWhen: { field: "destination_type", values: ["HOUSE"] },
      ...(siteCode ? { filterBy: { siteCode } } : {}) },
    { key: "destination_customer_code", label: t("ui.收货客户", "收货客户"), type: "customer",
      required: true,
      visibleWhen: { field: "destination_type", values: ["CUSTOMER"] } },
    { key: "destination_warehouse_code", label: t("ui.调入仓库", "调入仓库"), type: "warehouse",
      required: true,
      visibleWhen: { field: "destination_type", values: ["WAREHOUSE"] } },
    { key: "destination_store_code", label: t("ui.收货门店", "收货门店"), type: "store",
      required: true,
      visibleWhen: { field: "destination_type", values: ["STORE"] } },
    { key: "department_code", label: t("ui.领用部门", "领用部门"), type: "department",
      required: true,
      visibleWhen: { field: "destination_type", values: ["DEPARTMENT"] },
      filterBy: { companyField: "company_code" } },
    { key: "project_code", label: t("ui.领用项目", "领用项目"), type: "project",
      required: true,
      visibleWhen: { field: "destination_type", values: ["PROJECT"] } },
    { key: "receiver_username", label: t("ui.领用人", "领用人"), type: "user",
      required: true,
      visibleWhen: { field: "destination_type", values: ["EMPLOYEE"] } },
    { key: "destination_code", label: t("ui.供应商", "供应商"), type: "supplier",
      required: true, visibleWhen: { field: "destination_type", values: ["SUPPLIER"] } },
    { key: "destination_code", label: t("ui.其他去向", "其他去向"), type: "text",
      required: true,
      visibleWhen: { field: "destination_type", values: ["OTHER"] } },
    { key: "company_code", label: t("ui.归属公司", "归属公司"), type: "company" },
    { key: "purpose_code", label: t("ui.用途/工单", "用途/工单"), type: "text",
      placeholder: t("ui.填写用途工单设备或维修事项", "填写用途、工单、设备或维修事项") },
    { key: "picker",         label: t("ui.拣货员",   "拣货员"),   type: "user" },
    { key: "operator",       label: t("ui.操作员",   "操作员"), type: "readonly", defaultValue: currentOperator },
    { key: "ref_no",         label: t("ui.关联单据", "关联单据(可选)"), type: "text" },
    { key: "order_no",       label: t("ui.关联订单", "关联订单(可选)"), type: "text" },
    { key: "remark",         label: t("common.remark", "备注"), type: "textarea" },
    { key: "attachment_url", label: t("ui.出库附件", "出库附件"), type: "attachment" },
  ];

  const refresh     = useCallback(() => setRefreshKey(k => k + 1), []);
  const canCreateType = useCallback((type: unknown) => {
    return ISSUE_TYPES.has(String(type || "")) ? canCreateIssue : canCreateInout;
  }, [canCreateInout, canCreateIssue]);
  const canEditType = useCallback((type: unknown) => {
    return ISSUE_TYPES.has(String(type || "")) ? canEditIssue : canEditInout;
  }, [canEditInout, canEditIssue]);
  const canDeleteType = useCallback((type: unknown) => {
    return ISSUE_TYPES.has(String(type || "")) ? canDeleteIssue : canDeleteInout;
  }, [canDeleteInout, canDeleteIssue]);
  const canCreateCurrent = issueOnly ? canCreateIssue : canCreateAny;
  const openNewWithType = useCallback((requestedType?: string) => {
    if (!canCreateCurrent || !allowedBatchTypes.length) return;
    const type = requestedType ? allowedBatchTypes.find(value => value === requestedType) : allowedBatchTypes[0];
    if (!type) return;
    setEditing(null);
    feedRequestNo.current = '';
    setCanInspectReceipt(false);
    setSubmitError('');
    setBatchHeader({ date: flockBusinessToday(), type, warehouse_code: siteCode ?? "", destination_type: OUTBOUND_DESTINATIONS[type]?.[0] ?? "" });
    setBatchItems([newBatchLine()]);
    setDrawerOpen(true);
  }, [canCreateCurrent, allowedBatchTypes, siteCode, setBatchHeader, setBatchItems, setSubmitError, setCanInspectReceipt]);
  const openNew = useCallback(() => openNewWithType(), [openNewWithType]);
  useEffect(() => {
    const url = new URL(location.href);
    const type = url.searchParams.get('type');
    if (url.searchParams.get('action') !== 'create' || type !== 'FEED_DISTRIBUTION'
      || !canCreateCurrent || !allowedBatchTypes.includes(type)) return;
    const timer = setTimeout(() => {
      url.searchParams.delete('action');
      url.searchParams.delete('type');
      history.replaceState(history.state, '', url);
      openNewWithType(type);
    }, 0);
    return () => clearTimeout(timer);
  }, [allowedBatchTypes, canCreateCurrent, openNewWithType]);
  useEffect(() => {
    const url = new URL(location.href);
    const expiryBatch = url.searchParams.get('expiryBatch');
    const warehouse = url.searchParams.get('warehouse');
    if (!expiryBatch || !warehouse || !canCreateInout || !allowedBatchTypes.length) return;
    const controller = new AbortController();
    const params = new URLSearchParams({ batch_no: expiryBatch, warehouse_code: warehouse, expiry: 'UPCOMING' });
    apiRequest<{ data: { rows: Row[] } }>('/inventory/batches/query?' + params, { signal: controller.signal })
      .then(result => {
        const row = result.data.rows[0];
        if (controller.signal.aborted) return;
        const type = allowedBatchTypes.find(value => value === 'SCRAP');
        const sku = row?.sku_code;
        const material = row?.material_code;
        if (!type || !row || Number(row.qty_available) <= 0 || (!sku && !material) || row.pending_outbound) {
          setExpiryError(row?.pending_outbound
            ? t('ui.临期已有待出库单', '已有待处理出库单')
            : t('ui.临期批次无法创建出库单', '此批次当前无法创建出库单，请回临期预警刷新库存。'));
          return;
        }
        setExpiryError("");
        setEditing(null);
        setBatchHeader({ date: flockBusinessToday(), type, warehouse_code: row.warehouse_code, warehouse_name: row.warehouse_name,
          expiry_batch_no: row.batch_no, destination_type: OUTBOUND_DESTINATIONS[type]?.[0] ?? '' });
        setBatchItems([{ ...newBatchLine(), batch_no: row.batch_no, item: sku ?? material,
          item_name: row.sku_name ?? row.material_name, item_type: sku ? 'SKU' : 'MATERIAL',
          sku_code: sku ?? undefined, material_code: material ?? undefined, material_type: row.material_type,
          quantityBasis: sku ? 'BASE' : undefined, unit: row.unit, qty: '' }]);
        setDrawerOpen(true);
        url.searchParams.delete('expiryBatch');
        url.searchParams.delete('warehouse');
        history.replaceState(history.state, '', url);
      }).catch(() => {
        if (!controller.signal.aborted) setExpiryError(t('ui.临期批次加载失败', '临期批次加载失败，请回临期预警重试。'));
      });
    return () => controller.abort();
  }, [allowedBatchTypes, canCreateInout, t]);

  const openEdit    = useCallback((row: Row) => { if (!canEditType(row.type) || row.status === "DONE") return; setEditing(row.quantity_snapshot ? { ...row, qty: (row.quantity_snapshot as { baseQty: number }).baseQty } : row); setDrawerOpen(true); }, [canEditType]);
  const closeDrawer = useCallback(() => setDrawerOpen(false), []);

  const handleSave = useCallback(async (values: Row) => {
    setSaving(true);
    try {
      // G17：outbound_no 后端 UNIQUE 约束护底；前端兜底生成；site_code 自动注入
      if (!canCreateType(values.type) && !editing) return;
      if (!canEditType(values.type) && editing) return;
      const payload = omitEmptyIdentityFields({
        ...values,
        outbound_no: values.outbound_no || ("WO-" + Date.now().toString().slice(-8)),
        status:      values.status || "PENDING",
        date:        values.date   || flockBusinessToday(),
        ...(siteCode ? { site_code: siteCode } : {}),
      });
      const outboundNo = encodeURIComponent(String(payload.outbound_no));
      await apiRequest(
        editing
          ? `/outbound/standalone/${outboundNo}`
          : "/outbound/standalone",
        {
          method: editing ? "PUT" : "POST",
          body: JSON.stringify({ ...payload, quantityBasis: values.sku_code || editing?.quantity_snapshot ? "BASE" : undefined }),
        },
      );
      setDrawerOpen(false); refresh();
    } finally { setSaving(false); }
  }, [canCreateType, canEditType, editing, refresh, siteCode]);

  const handleBatchSave = useCallback(async () => {
    if (batchPolicy.validate(batchHeader, batchItems)) return;
    setSaving(true);
    try {
      const stamp = Date.now().toString().slice(-8);
      const feed = batchHeader.type === 'FEED_DISTRIBUTION';
      if (feed && !feedRequestNo.current) feedRequestNo.current = String(batchHeader.outbound_no || 'WO-FEED-' + crypto.randomUUID());
      const outboundNo = feed ? feedRequestNo.current : String(batchHeader.outbound_no || `WO-${stamp}`);
      setSubmitError('');
      const items = batchItems.map(({ _key, ...item }) => {
        // _key belongs to the editable table only.
        void _key;
        return omitEmptyIdentityFields({ ...item, item: item.item || item.product_code || item.sku_code || item.material_code });
      });
      await apiRequest("/outbound/batch", { method: "POST", body: JSON.stringify({ documents: [{ ...batchHeader, outbound_no: outboundNo, status: "PENDING", operator: currentOperator, ...(siteCode ? { site_code: siteCode } : {}), items }] }) });
      feedRequestNo.current = '';
      setCanInspectReceipt(false);
      setDrawerOpen(false); refresh();
    } catch (error) {
      setCanInspectReceipt(Boolean(feedRequestNo.current));
      setSubmitError((error instanceof Error ? error.message : '提交失败') +
        (feedRequestNo.current ? '。请先在出库列表按单号核对或使用同一单号重试：' + feedRequestNo.current : ''));
    } finally { setSaving(false); }
  }, [batchHeader, batchItems, batchPolicy, currentOperator, refresh, siteCode, setSubmitError, setCanInspectReceipt]);

  const inspectFeedReceipt = async () => {
    if (!feedRequestNo.current) return;
    try {
      const result = await apiRequest<{ data: { outbound_no: string; status: string } }>(
        '/outbound/feed/' + encodeURIComponent(feedRequestNo.current) + '/receipt',
      );
      setSubmitError(t("ui.feedOutboundReceiptStatus", "原单 {number} 的状态为 {status}").replace('{number}', result.data.outbound_no).replace('{status}', STATUS_BADGE[result.data.status]?.label ?? result.data.status));
      refresh();
    } catch (error) {
      setSubmitError('回执暂不可核对。请保留同一单号 ' + feedRequestNo.current + '。' + (error instanceof Error ? error.message : ''));
    }
  };

  const handleDelete = (row: Row) => {
    if (!canDeleteType(row.type)) return;
    setDeleteTarget(row);
    setCancelReason('');
    setConfirmOpen(true);
  };
  const confirmDelete = async () => {
    if (!deleteTarget?.id) return;
    if (deleteTarget.type === 'FEED_DISTRIBUTION') {
      await apiRequest('/outbound/feed/' + encodeURIComponent(String(deleteTarget.outbound_no)) + '/cancel', {
        method: 'POST', body: JSON.stringify({ reason: cancelReason }),
      });
    } else {
      await crudApi.delete(TABLE, deleteTarget.id as number);
    }
    setConfirmOpen(false); refresh();
  };

  const confirmOutbound = useCallback(async (row: Row) => {
    const outboundNo = String(row.outbound_no || "").trim();
    if (!outboundNo || confirmingNo) return;
    if (!window.confirm(t("ui.确认出库将扣减库存并写入台账是否继续", "确认出库将扣减库存并写入台账，是否继续？"))) return;
    setConfirmingNo(outboundNo);
    try {
      await apiRequest("/outbound/batch/confirm", {
        method: "POST",
        body: JSON.stringify({ documents: [{ outbound_no: outboundNo }] }),
      });
      invalidateBatchLookups();
      refresh();
    } finally {
      setConfirmingNo("");
    }
  }, [confirmingNo, refresh, t]);

  const COLUMNS: Column<Row>[] = [
    { key: "outbound_no",     title: t("ui.出库单号", "出库单号"), width: 160 },
    { key: "reviewed_company_code", title: t("warehouse.report_owner", "报表归属"), width: 170,
      render: (_, row) => <SaleOwnerCell row={row} /> },
    { key: "date",            title: t("ui.出库日期", "出库日期"), width: 110 },
    { key: "type",            title: t("ui.出库类型", "出库类型"), width: 110,
      render: v => {
        const cfg = TYPE_LABEL[String(v)];
        return cfg ? <span style={actionPill(cfg.tone)}>{cfg.label}</span> : <span>{String(v ?? "—")}</span>;
      }},
    { key: "warehouse_code", title: t("ui.出库仓库", "出库仓库"), width: 170,
      render: (v, row) => formatMasterData(row, "warehouse_name", v, lang) },
    { key: "item", title: t("ui.物料", "物料"), width: 190,
      render: (v, row) => formatMasterData(row, "item_name", v, lang) },
    { key: "qty",             title: t("ui.数量",     "数量"),     width: 80, align: "right",
      render: (v,row) => <span style={moneyCell("default", "md")}>{String(row.quantity_snapshot ? (row.quantity_snapshot as {baseQty:number}).baseQty : v ?? 0)} {String(row.unit || "单位未记录")}</span> },
    { key: "destination_display_code", title: t("ui.去向", "去向"), width: 190,
      render: (v, row) => formatMasterData(row, "destination_name", v, lang) },
    { key: "operator", title: t("ui.操作员", "操作员"), width: 140,
      render: (v, row) => masterNameWithCode(String(row.operator_name || ""), String(v || "")) || "—" },
    { key: "status",          title: t("common.status", "状态"), width: 90, align: "center",
      render: v => {
        const cfg = STATUS_BADGE[String(v)] ?? { tone: "default" as ActionTone, label: String(v ?? "—") };
        return <span style={actionPill(cfg.tone)}>{cfg.label}</span>;
      }},
    { key: "_actions",        title: t("common.operation", "操作"), width: 140, align: "center",
      render: (_, row) => (
        <div style={{ display: "flex", gap: 6, justifyContent: "center" }}>
          {canEditType(row.type) && ["PENDING", "PICKING"].includes(String(row.status)) && (
            <button type="button" style={actionPill("success")} disabled={confirmingNo === String(row.outbound_no)}
              onClick={() => confirmOutbound(row)}>
              {confirmingNo === String(row.outbound_no) ? t("common.processing", "处理中") : t("ui.确认出库", "确认出库")}
            </button>
          )}
          {canEditType(row.type) && row.type !== "FEED_DISTRIBUTION" && String(row.status) !== "DONE" && <button type="button" style={actionPill("default")} onClick={() => openEdit(row)}>{t("common.edit", "编辑")}</button>}
          {canDeleteType(row.type) && String(row.status) === "PENDING" && (
            <button type="button" style={actionPill("danger")} onClick={() => handleDelete(row)}>{row.type === "FEED_DISTRIBUTION" ? t("ui.feedCancelIssue", "取消发放") : t("common.delete", "删除")}</button>
          )}
        </div>
      )
    },
  ];

  return (
    <div>
      <PageHeader
        title={t("ui.出库与领用管理", "出库与领用管理")}
        subtitle={t("ui.统一管理销售出库调拨和内部领用", "统一管理销售出库、调拨、生产领用、后勤领用、配件领用与报废退货")}
        breadcrumb={[t("ui.仓储管理", "仓储管理"), t("ui.出库与领用管理", "出库与领用管理")]}
        actions={canCreateCurrent ? (
          <button type="button" style={primaryActionButton} onClick={openNew}>
            <Plus size={14} />{t("ui.新建出库领用单", "新建出库/领用单")}
          </button>
        ) : undefined}
      />

      {expiryError && <p role="alert" style={inlineAlert('warning')}>{expiryError}</p>}

      {/* g200e:tab pill → toolbarFilterPill token */}
      <div style={{ display: "flex", gap: 6, marginBottom: 16, flexWrap: "wrap" }}>
        {OUT_TYPES.filter(tp => {
          if (!tp) return !issueOnly;
          if (issueOnly) return ISSUE_TYPES.has(tp);
          return ISSUE_TYPES.has(tp) ? canViewIssue : hasPermission("MENU_WMS_INOUT", "V");
        }).map(tp => (
          <button key={tp} type="button" onClick={() => setTypeFilter(tp)} style={toolbarFilterPill(typeFilter === tp)}>
            {tp === "" ? t("ui.全部", "全部") : (TYPE_LABEL[tp]?.label ?? tp)}
          </button>
        ))}
      </div>

      <DataTable
        table={TABLE}
        columns={COLUMNS}
        params={typeFilter ? { type: typeFilter } : undefined}
        onNew={canCreateCurrent ? openNew : undefined}
        onEdit={canEditAny ? openEdit : undefined}
        onDelete={(canDeleteInout || canDeleteIssue) ? handleDelete : undefined}
        showActions={false}
        refreshKey={refreshKey}
        emptyText={t("common.no_data", "暂无出库记录")}
        pageSize={30}
      />

      <RightDrawer open={drawerOpen} width={editing ? 520 : "min(1100px, calc(100vw - 32px))"} title={editing ? t("ui.编辑出库单", "编辑出库单") : t("ui.批量新建出库单", "批量新建出库单")} onClose={closeDrawer}>
        {editing ? <CrudForm transformValues={resetOutboundDestination} fields={FIELDS} batchRefreshKey={refreshKey} initialValues={{ ...(editing ?? {}), operator: currentOperator }} onSubmit={handleSave} onCancel={closeDrawer} loading={saving} /> : <BatchDocumentEditor kind="outbound" policy={batchPolicy} header={batchHeader} setHeader={setBatchHeader} items={batchItems} setItems={setBatchItems} onSubmit={handleBatchSave} onCancel={closeDrawer} loading={saving} />}
      </RightDrawer>

      {submitError && <p role="alert">{submitError}
        {canInspectReceipt && <button type="button" onClick={() => { void inspectFeedReceipt(); }}>{t("ui.feedCheckOutboundReceipt", "查询原单回执")}</button>}
      </p>}
      {confirmOpen && deleteTarget?.type === 'FEED_DISTRIBUTION' ? <div role="dialog" aria-label={t("ui.feedCancelOutbound", "取消饲料发放")}>
        <label>{t("ui.feedCancelReason", "取消原因")}<input value={cancelReason} maxLength={500} onChange={event => setCancelReason(event.target.value)} /></label>
        <button type="button" onClick={() => setConfirmOpen(false)}>返回</button>
        <button type="button" disabled={!cancelReason.trim()} onClick={() => { void confirmDelete().catch(error => setSubmitError(String(error.message))); }}>确认取消</button>
      </div> :
      <ConfirmDialog open={confirmOpen} title={t("ui.确认删除", "确认删除")} message={t("ui.删除后不可恢复确认继续", "删除后不可恢复，确认继续？")}
        onConfirm={confirmDelete} onCancel={() => setConfirmOpen(false)} /> }
    </div>
  );
}
