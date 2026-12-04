'use client';

import { useEffect, useState } from 'react';
import PageHeader from '@/components/PageHeader';
import { useLanguage } from '@/contexts/LanguageContext';
import request from '@/lib/api-client';
import styles from './report.module.css';

type Translate = (key: string, fallback: string) => string;
const reportRows = (t: Translate) =>
  [
    ['opening', t('warehouse.eggDaily.opening', '期初库存')],
    ['production', t('warehouse.eggDaily.production', '日产蛋入库')],
    ['otherIn', t('warehouse.eggDaily.otherIn', '其他转入及退回')],
    ['out', t('warehouse.eggDaily.out', '当日出库')],
    ['internal', t('warehouse.eggDaily.internal', '内部移转（已抵消）')],
    ['adjustment', t('warehouse.eggDaily.adjustment', '调整及更正')],
    ['closing', t('warehouse.eggDaily.closing', '期末库存')],
    ['lifts', t('warehouse.eggDaily.lifts', '折提数')],
    ['age', t('warehouse.eggDaily.age', '最长蛋龄')],
  ] as const;
type Metric = ReturnType<typeof reportRows>[number][0];
type Detail = {
  batch: string;
  warehouse: string;
  quantity: number;
  eggDate: string | null;
  ref?: string;
  at?: string;
  type?: string;
};
type Column = Record<Metric, number | null> & {
  key: string;
  grade: string;
  shell: string;
  enabled: boolean;
  details: Partial<Record<Metric, Detail[]>>;
};
type Report = {
  date: string;
  farm: string;
  version: string;
  scope: string;
  asOf: string;
  closed: boolean;
  covered: boolean;
  columns: Column[];
  total: Column;
  issues: string[];
  attribution?: { farmCount: number; companyCount: number; version: string };
};
type AttributionRow = {
  warehouse: string; batch: string; unit: string | null; opening: string;
  change: string; balance: string; activity: boolean;
  reason: 'NO_CANDIDATE' | 'CONFLICTING_CANDIDATES'; candidateCount: number;
  latestAt: string | null; reference: string | null;
};
type Selection = { key: string; metric: Metric };
const clock = (instant: string) =>
  new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Vientiane',
    dateStyle: 'short',
    timeStyle: 'medium',
  }).format(new Date(instant));
function label(t: Translate, c: Column) {
  if (c.grade === 'DIRTY') return t('warehouse.eggDaily.dirty', '脏蛋');
  if (c.grade === 'BROKEN') return t('warehouse.eggDaily.broken', '破蛋');
  const grade = c.grade.startsWith('GRADE_')
    ? t('warehouse.eggDaily.grade', '{number}号蛋').replace(
        '{number}',
        c.grade.slice(6),
      )
    : c.grade === 'UNKNOWN'
      ? t('warehouse.eggDaily.unknownGrade', '待归类')
      : c.grade;
  const shell: Record<string, string> = {
    RED: t('warehouse.eggDaily.red', '红壳'),
    PINK: t('warehouse.eggDaily.pink', '粉壳'),
    STANDARD: t('warehouse.eggDaily.standard', '普通'),
    UNKNOWN: t('warehouse.eggDaily.unknownShell', '壳色待核'),
  };
  return grade + ' · ' + (shell[c.shell] ?? c.shell);
}
function number(t: Translate, value: number | null, k: Metric) {
  if (value === null) return t('warehouse.eggDaily.review', '待核');
  return value.toLocaleString(
    'zh-CN',
    k === 'lifts' ? { minimumFractionDigits: 2, maximumFractionDigits: 2 } : {},
  );
}

export default function EggDailyPage() {
  const { t } = useLanguage();
  const rows = reportRows(t);
  const [loadedOptions, setLoadedOptions] = useState(-1);
  const [farms, setFarms] = useState<{ code: string; name: string }[]>([]);
  const [farm, setFarm] = useState(''),
    [date, setDate] = useState(''),
    [today, setToday] = useState('');
  const [report, setReport] = useState<Report | null>(null),
    [selection, select] = useState<Selection | null>(null);
  const [error, setError] = useState(''),
    [loading, setLoading] = useState(true),
    [revision, refresh] = useState(0);
  useEffect(() => {
    const ac = new AbortController();
    request<{ data: { today: string; farms: typeof farms } }>(
      '/inventory/egg-daily/options',
      { signal: ac.signal },
    )
      .then(({ data }) => {
        if (ac.signal.aborted) return;
        setFarms(data.farms);
        setToday(data.today);
        setDate((prev) => prev || data.today);
        setFarm((prev) =>
          data.farms.some((f) => f.code === prev)
            ? prev
            : (data.farms[0]?.code ?? ''),
        );
        setLoadedOptions(revision);
        if (!data.farms.length) setLoading(false);
      })
      .catch((e) => {
        if (!ac.signal.aborted) {
          setError(e.message);
          setLoading(false);
        }
      });
    return () => ac.abort();
  }, [revision]);
  useEffect(() => {
    if (!farm || !date || loadedOptions !== revision) return;
    const ac = new AbortController();
    request<{ data: Report }>(
      '/inventory/egg-daily?' + new URLSearchParams({ farmCode: farm, date }),
      { signal: ac.signal },
    )
      .then(({ data }) => {
        if (!ac.signal.aborted) {
          setReport(data);
          setLoading(false);
        }
      })
      .catch((e) => {
        if (!ac.signal.aborted) {
          setError(e.message);
          setLoading(false);
        }
      });
    return () => ac.abort();
  }, [farm, date, loadedOptions, revision]);
  function reset() {
    setReport(null);
    select(null);
    setAttributionScope(null);
    changeAttributionPage(0);
    setError('');
    setLoading(true);
  }
  const column = report?.columns.find((c) => c.key === selection?.key);
  const [detailPage, setDetailPage] = useState<{
    rows: Detail[];
    count: number;
    offset: number;
  } | null>(null);
  const [detailError, setDetailError] = useState('');
  const [offset, setOffset] = useState(0);
  const [attributionScope, setAttributionScope] = useState<'farm' | 'company' | null>(null);
  const [attributionPage, setAttributionPage] = useState<{ rows: AttributionRow[]; count: number } | null>(null);
  const [attributionError, setAttributionError] = useState('');
  const [attributionOffset, setAttributionOffset] = useState(0);
  useEffect(() => {
    if (!attributionScope || !report?.attribution) return;
    const ac = new AbortController();
    request<{ data: { rows: AttributionRow[]; count: number } }>(
      '/inventory/egg-daily/attribution?' + new URLSearchParams({
        farmCode: farm, date, asOf: report.asOf, version: report.attribution.version,
        scope: attributionScope, offset: String(attributionOffset),
      }), { signal: ac.signal },
    ).then(({ data }) => {
      if (!ac.signal.aborted) setAttributionPage(data);
    }).catch((e) => {
      if (!ac.signal.aborted) setAttributionError(e.message);
    });
    return () => ac.abort();
  }, [attributionScope, attributionOffset, report, farm, date]);
  useEffect(() => {
    if (!selection || !report) return;
    const ac = new AbortController();
    request<{ data: { rows: Detail[]; count: number; offset: number } }>(
      '/inventory/egg-daily/details?' +
        new URLSearchParams({
          farmCode: farm,
          date,
          version: report.version,
          key: selection.key,
          metric: selection.metric,
          offset: String(offset),
        }),
      { signal: ac.signal },
    )
      .then(({ data }) => {
        if (!ac.signal.aborted) setDetailPage(data);
      })
      .catch((e) => {
        if (!ac.signal.aborted) setDetailError(e.message);
      });
    return () => ac.abort();
  }, [selection, report, date, farm, offset]);
  function openCell(key: string, metric: Metric) {
    setOffset(0);
    setDetailPage(null);
    setDetailError('');
    select({ key, metric });
  }
  function changePage(next: number) {
    setDetailPage(null);
    setDetailError('');
    setOffset(next);
  }
  function openAttribution(scope: 'farm' | 'company') {
    changeAttributionPage(0);
    setAttributionScope((current) => current === scope ? null : scope);
  }
  function changeAttributionPage(next: number) {
    setAttributionPage(null);
    setAttributionError('');
    setAttributionOffset(next);
  }
  const details = detailPage?.rows ?? [];
  return (
    <main className={styles.page}>
      <PageHeader
        title={t('menu.wh-egg-daily', '鸡蛋库存日报')}
        subtitle={t(
          'warehouse.eggDaily.subtitle',
          '按鸡场统计 · 老挝时间每日 20:00 截止',
        )}
        breadcrumb={[
          t('warehouse.eggDaily.warehouseMenu', '库存管理'),
          t('menu.wh-egg-daily', '鸡蛋库存日报'),
        ]}
      />
      <div className={styles.controls}>
        <label>
          {t('warehouse.eggDaily.farm', '鸡场')}{' '}
          <select
            value={farm}
            onChange={(e) => {
              reset();
              setFarm(e.target.value);
            }}
          >
            {farms.map((f) => (
              <option key={f.code} value={f.code}>
                {f.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t('warehouse.eggDaily.date', '营业日')}{' '}
          <input
            type="date"
            value={date}
            max={today}
            onChange={(e) => {
              if (e.target.value) {
                reset();
                setDate(e.target.value);
              }
            }}
          />
        </label>
        <button
          onClick={() => {
            reset();
            refresh((n) => n + 1);
          }}
        >
          {t('warehouse.eggDaily.refresh', '刷新')}
        </button>
        <button disabled={!report} onClick={() => window.print()}>
          {t('warehouse.eggDaily.print', '打印日报')}
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      {loading && !error && (
        <p role="status">{t('warehouse.eggDaily.loading', '正在读取日报…')}</p>
      )}
      {!loading && !error && !farms.length && (
        <p>{t('warehouse.eggDaily.noFarms', '没有可查询的鸡场。')}</p>
      )}
      {report && (
        <section
          className={`print-area egg-daily-print-area ${styles.printRoot}`}
        >
          <h2>
            {report.farm} · {report.date}
          </h2>
          <p>
            {report.scope} ·{' '}
            {report.covered
              ? report.closed
                ? t('warehouse.eggDaily.closed', '已截止')
                : t('warehouse.eggDaily.open', '当日暂计')
              : t('warehouse.eggDaily.incomplete', '历史覆盖不完整')}{' '}
            ·{' '}
            {t('warehouse.eggDaily.asOf', '截至 {time}（老挝时间）').replace(
              '{time}',
              clock(report.asOf),
            )}
          </p>
          {report.issues.length > 0 && (
            <ul role="status">
              {report.issues.map((i) => (
                <li key={i}>{i}</li>
              ))}
            </ul>
          )}
          {report.attribution && (report.attribution.farmCount > 0 || report.attribution.companyCount > 0) && (
            <section className={styles.attribution} aria-label={t('warehouse.eggDaily.attributionTitle', '鸡蛋流水归属待核')}>
              <h3>{t('warehouse.eggDaily.attributionTitle', '鸡蛋流水归属待核')}</h3>
              <p>{t('warehouse.eggDaily.attributionHint', '以下流水未计入本日报合计，请核实来源数据。')}</p>
              <p className={styles.attributionSummary}>
                {t('warehouse.eggDaily.farmAttribution', '本场相关待核')}：{report.attribution.farmCount} ·{' '}
                {t('warehouse.eggDaily.companyAttribution', '公司可见仓待归属')}：{report.attribution.companyCount}
              </p>
              <div className={styles.attributionActions}>
                {report.attribution.farmCount > 0 && <button aria-expanded={attributionScope === 'farm'} onClick={() => openAttribution('farm')}>
                  {t('warehouse.eggDaily.farmAttribution', '本场相关待核')}（{report.attribution.farmCount}）
                </button>}
                {report.attribution.companyCount > 0 && <button aria-expanded={attributionScope === 'company'} onClick={() => openAttribution('company')}>
                  {t('warehouse.eggDaily.companyAttribution', '公司可见仓待归属')}（{report.attribution.companyCount}）
                </button>}
              </div>
              {attributionScope && <div className={styles.attributionDetails}>
                {attributionError ? <p role="alert">{attributionError}</p> : !attributionPage ? <p role="status">{t('warehouse.eggDaily.loadingAttribution', '正在读取待核明细…')}</p> : attributionPage.rows.length === 0 ? <p>{t('warehouse.eggDaily.noAttribution', '当前没有待核流水。')}</p> : <>
                  <div className={styles.scroll}><table><thead><tr>
                    <th>{t('warehouse.eggDaily.warehouse', '仓库')}</th><th>{t('warehouse.eggDaily.batch', '批次')}</th><th>{t('warehouse.eggDaily.unit', '单位')}</th><th>{t('warehouse.eggDaily.opening', '期初')}</th><th>{t('warehouse.eggDaily.change', '期间变动')}</th><th>{t('warehouse.eggDaily.closing', '期末')}</th><th>{t('warehouse.eggDaily.reason', '待核原因')}</th><th>{t('warehouse.eggDaily.latestAt', '最近流水（老挝）')}</th><th>{t('warehouse.eggDaily.ref', '凭据')}</th>
                  </tr></thead><tbody>{attributionPage.rows.map((r, i) => <tr key={`${r.warehouse}:${r.batch}:${i}`}>
                    <td>{r.warehouse || '—'}</td><td>{r.batch}</td><td>{r.unit || '—'}</td><td>{r.opening}</td><td>{r.change}</td><td>{r.balance}</td>
                    <td>
                      {r.reason === 'NO_CANDIDATE' ? t('warehouse.eggDaily.noCandidate', '无唯一鸡场候选') : t('warehouse.eggDaily.conflictingCandidates', '鸡场候选冲突')}（{r.candidateCount}）
                      {r.activity && <small>{t('warehouse.eggDaily.attributionActivity', '本日有实物变动')}</small>}
                    </td>
                    <td>{r.latestAt ? clock(r.latestAt) : '—'}</td><td>{r.reference || '—'}</td>
                  </tr>)}</tbody></table></div>
                  {attributionPage.count > 50 && <div className={styles.attributionActions}>
                    <button disabled={!attributionOffset} onClick={() => changeAttributionPage(attributionOffset - 50)}>{t('warehouse.eggDaily.previous', '上一页')}</button>
                    {attributionOffset + 1}–{attributionOffset + attributionPage.rows.length} / {attributionPage.count}
                    <button disabled={attributionOffset + 50 >= attributionPage.count} onClick={() => changeAttributionPage(attributionOffset + 50)}>{t('warehouse.eggDaily.next', '下一页')}</button>
                  </div>}
                </>}
              </div>}
            </section>
          )}
          <div className={styles.scroll}>
            <table>
              <caption>
                {t(
                  'warehouse.eggDaily.caption',
                  '数量单位：枚，180 枚折 1 提；蛋龄含产蛋当日。',
                )}
              </caption>
              <thead>
                <tr>
                  <th>{t('warehouse.eggDaily.summary', '摘要')}</th>
                  {report.columns.map((c) => (
                    <th key={c.key}>
                      {label(t, c)}
                      {!c.enabled && (
                        <small>
                          {t('warehouse.eggDaily.observed', '库存实绩')}
                        </small>
                      )}
                    </th>
                  ))}
                  <th>
                    {report.issues.length || report.attribution?.farmCount
                      ? t('warehouse.eggDaily.subtotal', '可核算小计')
                      : t('warehouse.eggDaily.total', '合计')}
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map(([metric, title]) => (
                  <tr
                    key={metric}
                    className={
                      metric === 'closing' ? styles.closing : undefined
                    }
                  >
                    <th scope="row">
                      {title}
                      {metric === 'age'
                        ? t('warehouse.eggDaily.days', '（天）')
                        : metric === 'lifts'
                          ? t('warehouse.eggDaily.packs', '（提）')
                          : t('warehouse.eggDaily.eggs', '（枚）')}
                    </th>
                    {report.columns.map((c) => (
                      <td key={c.key}>
                        <button
                          onClick={() => openCell(c.key, metric)}
                          aria-label={label(t, c) + ' ' + title}
                        >
                          {number(t, c[metric], metric)}
                        </button>
                      </td>
                    ))}
                    <td>{number(t, report.total[metric], metric)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {selection && column && (
            <section
              className={styles.details}
              aria-label={t('warehouse.eggDaily.details', '单元格明细')}
            >
              <h3>
                {label(t, column)} ·{' '}
                {rows.find(([k]) => k === selection.metric)?.[1]}
              </h3>
              <button onClick={() => select(null)}>
                {t('warehouse.eggDaily.closeDetails', '收起明细')}
              </button>
              {detailError && <p role="alert">{detailError}</p>}
              {!detailPage && !detailError && (
                <p role="status">
                  {t('warehouse.eggDaily.loadingDetails', '正在读取明细…')}
                </p>
              )}
              {details.length ? (
                <div className={styles.scroll}>
                  <table>
                    <thead>
                      <tr>
                        <th>{t('warehouse.eggDaily.batch', '批次')}</th>
                        <th>{t('warehouse.eggDaily.warehouse', '仓库')}</th>
                        <th>{t('warehouse.eggDaily.eggDate', '产蛋日')}</th>
                        <th>{t('warehouse.eggDaily.qty', '数量（枚）')}</th>
                        <th>
                          {t('warehouse.eggDaily.postedAt', '过账时间（老挝）')}
                        </th>
                        <th>{t('warehouse.eggDaily.ref', '凭据')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {details.map((d, i) => (
                        <tr key={i}>
                          <td>{d.batch}</td>
                          <td>{d.warehouse}</td>
                          <td>
                            {d.eggDate ??
                              t('warehouse.eggDaily.review', '待核')}
                          </td>
                          <td>{d.quantity}</td>
                          <td>{d.at ? clock(d.at) : '—'}</td>
                          <td>{d.ref || d.type || '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                detailPage && (
                  <p>
                    {t(
                      'warehouse.eggDaily.noDetails',
                      '该单元格没有库存明细。',
                    )}
                  </p>
                )
              )}
              {detailPage && detailPage.count > 50 && (
                <div>
                  <button
                    disabled={!offset}
                    onClick={() => changePage(offset - 50)}
                  >
                    {t('warehouse.eggDaily.previous', '上一页')}
                  </button>{' '}
                  {offset + 1}–{offset + details.length} / {detailPage.count}{' '}
                  <button
                    disabled={offset + 50 >= detailPage.count}
                    onClick={() => changePage(offset + 50)}
                  >
                    {t('warehouse.eggDaily.next', '下一页')}
                  </button>
                </div>
              )}
            </section>
          )}
        </section>
      )}
    </main>
  );
}
