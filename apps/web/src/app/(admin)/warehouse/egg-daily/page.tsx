'use client';

import { useEffect, useState } from 'react';
import PageHeader from '@/components/PageHeader';
import { useLanguage } from '@/contexts/LanguageContext';
import request from '@/lib/api-client';
import styles from './report.module.css';

const rows = [
  ['opening', '期初库存'],
  ['production', '日产蛋入库'],
  ['otherIn', '其他转入及退回'],
  ['out', '当日出库'],
  ['internal', '内部移转（已抵消）'],
  ['adjustment', '调整及更正'],
  ['closing', '期末库存'],
  ['lifts', '折提数'],
  ['age', '最长蛋龄'],
] as const;
type Metric = (typeof rows)[number][0];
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
};
type Selection = { key: string; metric: Metric };
const clock = (instant: string) =>
  new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Vientiane',
    dateStyle: 'short',
    timeStyle: 'medium',
  }).format(new Date(instant));
function label(c: Column) {
  if (c.grade === 'DIRTY') return '脏蛋';
  if (c.grade === 'BROKEN') return '破蛋';
  const grade = c.grade.startsWith('GRADE_')
    ? c.grade.slice(6) + '号蛋'
    : c.grade === 'UNKNOWN'
      ? '待归类'
      : c.grade;
  const shell: Record<string, string> = {
    RED: '红壳',
    PINK: '粉壳',
    STANDARD: '普通',
    UNKNOWN: '壳色待核',
  };
  return grade + ' · ' + (shell[c.shell] ?? c.shell);
}
function number(value: number | null, k: Metric) {
  if (value === null) return '待核';
  return value.toLocaleString(
    'zh-CN',
    k === 'lifts' ? { minimumFractionDigits: 2, maximumFractionDigits: 2 } : {},
  );
}

export default function EggDailyPage() {
  const { t } = useLanguage();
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
  const details = detailPage?.rows ?? [];
  return (
    <main className={styles.page}>
      <PageHeader
        title={t('menu.wh-egg-daily', '鸡蛋库存日报')}
        subtitle="按鸡场统计 · 老挝时间每日 20:00 截止"
        breadcrumb={['库存管理', '鸡蛋库存日报']}
      />
      <div className={styles.controls}>
        <label>
          鸡场{' '}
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
          营业日{' '}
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
          刷新
        </button>
        <button disabled={!report} onClick={() => window.print()}>
          打印日报
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      {loading && !error && <p role="status">正在读取日报…</p>}
      {!loading && !error && !farms.length && <p>没有可查询的鸡场。</p>}
      {report && (
        <section className={`print-area egg-daily-print-area ${styles.printRoot}`}>
          <h2>
            {report.farm} · {report.date}
          </h2>
          <p>
            {report.scope} ·{' '}
            {report.covered
              ? report.closed
                ? '已截止'
                : '当日暂计'
              : '历史覆盖不完整'}{' '}
            · 截至 {clock(report.asOf)}（老挝时间）
          </p>
          {report.issues.length > 0 && (
            <ul role="status">
              {report.issues.map((i) => (
                <li key={i}>{i}</li>
              ))}
            </ul>
          )}
          <div className={styles.scroll}>
            <table>
              <caption>数量单位：枚，180 枚折 1 提；蛋龄含产蛋当日。</caption>
              <thead>
                <tr>
                  <th>摘要</th>
                  {report.columns.map((c) => (
                    <th key={c.key}>
                      {label(c)}
                      {!c.enabled && <small>库存实绩</small>}
                    </th>
                  ))}
                  <th>{report.issues.length ? '可核算小计' : '合计'}</th>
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
                        ? '（天）'
                        : metric === 'lifts'
                          ? '（提）'
                          : '（枚）'}
                    </th>
                    {report.columns.map((c) => (
                      <td key={c.key}>
                        <button
                          onClick={() => openCell(c.key, metric)}
                          aria-label={label(c) + ' ' + title}
                        >
                          {number(c[metric], metric)}
                        </button>
                      </td>
                    ))}
                    <td>{number(report.total[metric], metric)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {selection && column && (
            <section className={styles.details} aria-label="单元格明细">
              <h3>
                {label(column)} ·{' '}
                {rows.find(([k]) => k === selection.metric)?.[1]}
              </h3>
              <button onClick={() => select(null)}>收起明细</button>
              {detailError && <p role="alert">{detailError}</p>}
              {!detailPage && !detailError && (
                <p role="status">正在读取明细…</p>
              )}
              {details.length ? (
                <div className={styles.scroll}>
                  <table>
                    <thead>
                      <tr>
                        <th>批次</th>
                        <th>仓库</th>
                        <th>产蛋日</th>
                        <th>数量（枚）</th>
                        <th>过账时间（老挝）</th>
                        <th>凭据</th>
                      </tr>
                    </thead>
                    <tbody>
                      {details.map((d, i) => (
                        <tr key={i}>
                          <td>{d.batch}</td>
                          <td>{d.warehouse}</td>
                          <td>{d.eggDate ?? '待核'}</td>
                          <td>{d.quantity}</td>
                          <td>{d.at ? clock(d.at) : '—'}</td>
                          <td>{d.ref || d.type || '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                detailPage && <p>该单元格没有库存明细。</p>
              )}
              {detailPage && detailPage.count > 50 && (
                <div>
                  <button
                    disabled={!offset}
                    onClick={() => changePage(offset - 50)}
                  >
                    上一页
                  </button>{' '}
                  {offset + 1}–{offset + details.length} / {detailPage.count}{' '}
                  <button
                    disabled={offset + 50 >= detailPage.count}
                    onClick={() => changePage(offset + 50)}
                  >
                    下一页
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
