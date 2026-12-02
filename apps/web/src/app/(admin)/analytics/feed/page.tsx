"use client";

import PageHeader from "@/components/PageHeader";
import { useLanguage } from "@/contexts/LanguageContext";

export default function FeedAnalyticsPage() {
  const { t } = useLanguage();

  return (
    <div>
      <PageHeader title={t("analytics.feed_title", "饲料采购分析")} />
      <p role="status" className="rounded-xl border border-border bg-bg-card p-4 text-sm text-text-muted">
        {t("analytics.feed_source_unavailable", "饲料采购分析暂不可用，收货明细、饲料分类和计量单位待核。")}
      </p>
    </div>
  );
}
