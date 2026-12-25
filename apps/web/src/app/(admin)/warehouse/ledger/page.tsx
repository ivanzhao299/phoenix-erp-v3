"use client";
import { SaleOwnerCell } from "@/components/SaleOwnerCell";
import { useState } from "react";
import { firstSite } from '@/lib/first-site';
import PageHeader from "@/components/PageHeader";
import { DataTable, type Column } from "@/components/data-table/DataTable";
import { useLanguage } from "@/contexts/LanguageContext";
// g200e 模板 token(2026-06-20)
import { moneyCell, actionPill } from "@/components/design-system/cockpit-styles";
import {
  formatWarehouseLedgerChangeType,
  formatWarehouseLedgerNote,
  getWarehouseLedgerChangeTone,
} from "@/lib/warehouse-ledger-change-type";
import { formatMasterData } from "@/lib/business-display";
import { masterNameWithCode } from "@/lib/localized-master-data";

const singaporeTransactionTime = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Singapore",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

// B6: inv_ledger 真实列 — batch_no / change_type / qty_change / operator / store_code / ref_no / note / created_at
interface InvLedger {
  company_code?: string;
  reviewed_company_code?: string;
  ownership_status?: string;
  id: number;
  batch_no:    string;
  change_type: string;
  qty_change:  number;
  operator:    string;
  store_code:  string;
  ref_no:      string;
  note:        string;
  created_at:  string;
  operator_name?: string;
  store_name?: string;
  store_name_en?: string;
  store_name_lo?: string;
}

export default function LedgerPage() {
  const { t, lang } = useLanguage();

  const [params,setParams]=useState<Record<string,string>>({});
  const COLS: Column<InvLedger>[] = [
    { key: "created_at", title: `${t("ui.事务时间", "事务时间")} (UTC+8)`, width: 175,
      render: value => {
        const occurredAt = typeof value === "string" ? new Date(value) : null;
        if (!occurredAt || Number.isNaN(occurredAt.getTime())) return "—";
        return <time dateTime={occurredAt.toISOString()}>{singaporeTransactionTime.format(occurredAt)}</time>;
      } },
    { key: "batch_no",    title: t("ui.批次号", "批次号"),   width: 200 },
    { key: "change_type", title: t("ui.事务类型", "事务类型"), width: 130,
      render: v => <span title={String(v ?? "")} style={actionPill(getWarehouseLedgerChangeTone(v))}>{String(v)==='TEMP_PRODUCTION_REVERSAL' ? t('warehouse.change_type.temp_production_reversal','误入库冲销') : formatWarehouseLedgerChangeType(v, t)}</span> },
    { key: "qty_change",  title: t("ui.数量变动", "数量变动"), width: 100, align: "right",
      render: v => <span style={moneyCell(Number(v) >= 0 ? "success" : "danger", "md")}>{Number(v) >= 0 ? `+${v}` : String(v)}</span> },
    { key: "ref_no",      title: t("ui.关联单据", "关联单据"), width: 160 },
    { key: "reviewed_company_code", title: t("warehouse.report_owner", "报表归属"), width: 170,
      render: (_, row) => <SaleOwnerCell row={row} /> },
    { key: "operator", title: t("ui.操作员", "操作员"), width: 140,
      render: (v, row) => masterNameWithCode(row.operator_name, String(v || "")) || "—" },
    { key: "store_code", title: t("ui.门店", "门店"), width: 170,
      render: (v, row) => formatMasterData(row, "store_name", v, lang) },
    { key: "note",        title: t("common.remark", "备注"),     width: 220,
      render: (v, row) => formatWarehouseLedgerNote(v, row.change_type, t) },
  ];

  return (
    <div>
      <PageHeader title={t("ui.库存台账", "库存台账")} subtitle={firstSite ? t("firstSite.ledgerScope","按权限查看仓库全部进出流水。请按正式台账的批次号核对单行，冲销单独显示。") : t("ui.实时库存进出流水台账", "实时库存进出流水台账（只读）")} />
      {firstSite && <form style={{display:'flex',flexWrap:'wrap',gap:12,marginBottom:16}} onSubmit={e=>{
        e.preventDefault();
        const form=new FormData(e.currentTarget);
        const query:Record<string,string>={};
        for(const field of ['batch_no','ref_no']){
          const value=String(form.get(field)??'').trim();
          if(value)query[field]=value;
        }
        setParams(query);
      }} onReset={()=>setParams({})}>
        <label>{t('ui.批次号','批次号')} <input name="batch_no" /></label>
        <label>{t('ui.关联单据','关联单据')} <input name="ref_no" /></label>
        <button type="submit">{t('common.search','查询')}</button>
        <button type="reset">{t('common.reset','重置')}</button>
      </form>}
      <DataTable<InvLedger> strictRead={firstSite} params={{ ...params, withTotal: true }} table="inv_ledger" columns={COLS} pageSize={50} emptyText={t("ui.暂无台账记录", "暂无台账记录")} />
    </div>
  );
}
