"use client";

import { useLanguage } from "@/contexts/LanguageContext";

export function SaleOwnerCell({ row }: { row: {
  company_code?: unknown; reviewed_company_code?: unknown; ownership_status?: unknown;
} }) {
  const { t } = useLanguage();
  if (row.ownership_status === "APPLIED" && row.reviewed_company_code) {
    return <span>{String(row.reviewed_company_code)} · {t("warehouse.owner_applied", "已纠正")}</span>;
  }
  if (row.ownership_status === "STALE") return <span>{t("warehouse.owner_stale", "依据失效")}</span>;
  if (row.ownership_status === "REVOKED") return <span>{t("warehouse.owner_revoked", "已撤销")}</span>;
  if (row.ownership_status === "HOLD") return <span>{t("warehouse.owner_hold", "归属待核")}</span>;
  return <span>{row.company_code && row.company_code !== "ALL" ? String(row.company_code) : "—"}</span>;
}
