'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useAuth } from '@/contexts/AuthContext';
import { packingHistoryRequest, packingIdentity } from '@/lib/packing-history-api';
import styles from './packing-history-list.module.css';

const fields = [
  ['packingCode', '完整原单号'],
  ['dateFrom', '原生产日起'],
  ['dateTo', '止'],
  ['companyCode', '公司编码筛选'],
  ['siteCode', '场编码筛选'],
  ['shiftId', '精确班次 ID'],
] as const;

const statusFilters = [
  ['shiftStatus', '班次状态', ['ALL', 'OPEN', 'CLOSED']],
  ['recordStatus', '原单状态', ['ALL', 'ACTIVE', 'VOID']],
  ['handoverState', '交接状态', ['ALL', 'PENDING', 'COMMITTED', 'HANDOVER_ONLY', 'INVENTORY_ONLY']],
  ['inventoryMode', '入库模式', ['ALL', 'PACKAGING_INBOUND', 'TEMP_PRODUCTION_INBOUND']],
  ['pageSize', '每页', ['25', '50', '100']],
] as const;
const formKeys = new Set<string>([...fields.map(([name]) => name), ...statusFilters.map(([name]) => name)]);

type EntryMode = 'history' | 'label' | 'handover';
const entryTitles: Record<EntryMode, string> = {
  history: '包装历史',
  label: '标签打印',
  handover: '包装入库',
};

export default function PackingHistoryList({
  terminal = false,
  mode = 'history',
}: {
  terminal?: boolean;
  mode?: EntryMode;
}) {
  const { user } = useAuth();
  const identity = packingIdentity(user);
  const [query, setQuery] = useState('');
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [state, setState] = useState<{ key: string; result: any; error: string }>({ key: '', result: null, error: '' });
  const key = `${identity}:${query}`;

  useEffect(() => {
    const sync = () => {
      const params = new URLSearchParams(window.location.search);
      if (!params.has('pageSize')) params.set('pageSize', '25');
      setQuery(params.toString());
      const restored = Object.fromEntries(params);
      delete restored.lookupCode;
      if (mode !== 'history') {
        delete restored.packingCode;
        if (params.has('lookupCode')) restored.packingCode = params.get('lookupCode') || '';
      }
      setDraft(restored);
    };
    sync();
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, [mode]);

  useEffect(() => {
    const abort = new AbortController();
    let current = true;
    setState({ key, result: null, error: '' });
    if (identity && query) {
      const apiParams = new URLSearchParams(query);
      if (apiParams.has('lookupCode')) {
        apiParams.set('packingCode', apiParams.get('lookupCode') || '');
        apiParams.delete('lookupCode');
      }
      packingHistoryRequest(`history?${apiParams.toString()}`, { signal: abort.signal })
        .then(result => {
          if (current) setState({ key, result, error: '' });
        })
        .catch(error => {
          if (current && !abort.signal.aborted) setState({ key, result: null, error: error instanceof Error ? error.message : '无法读取包装原单' });
        });
    }
    return () => {
      current = false;
      abort.abort();
    };
  }, [key, identity, query]);

  const result = state.key === key ? state.result : null;
  const error = state.key === key ? state.error : '';
  const navigate = (params: URLSearchParams) => {
    const search = params.toString();
    window.history.pushState(null, '', search ? `${window.location.pathname}?${search}` : window.location.pathname);
    setQuery(search);
  };
  const base = terminal
    ? mode === 'history' ? '/terminal/packaging/history' : mode === 'label' ? '/terminal/packaging/label-print' : '/terminal/packaging/warehouse-handover'
    : '/packaging/history';

  return (
    <section className={`${styles.page} ${terminal ? styles.terminal : ''}`}>
      <header className={styles.header}>
        <div>
          <h1>{entryTitles[mode]}</h1>
          <p>按原包装单查询，包含已关闭班次。筛选条件保存在本页地址，可复制后继续查询。</p>
        </div>
      </header>

      <form className={styles.filters} onSubmit={event => {
        event.preventDefault();
        const params = new URLSearchParams();
        for (const [name, value] of Object.entries(draft)) {
          if (value.trim() && name !== 'cursor') {
            if (!formKeys.has(name)) continue;
            const queryName = mode !== 'history' && name === 'packingCode' ? 'lookupCode' : name;
            params.set(queryName, value.trim());
          }
        }
        if (!params.has('pageSize')) params.set('pageSize', '25');
        navigate(params);
      }}>
        <div className={styles.filterGrid}>
          {fields.map(([name, label]) => (
            <label className={styles.field} key={name}>
              <span>{label}</span>
              <input
                type={name.startsWith('date') ? 'date' : 'text'}
                value={draft[name] || ''}
                onChange={event => setDraft(value => ({ ...value, [name]: event.target.value }))}
              />
            </label>
          ))}
        </div>
        <div className={styles.filterOptions}>
          {statusFilters.map(([name, label, values]) => (
            <fieldset className={styles.optionGroup} key={name}>
              <legend>{label}</legend>
              <div className={styles.optionList}>
                {values.map(value => (
                  <label key={value}>
                    <input
                      type="radio"
                      name={name}
                      checked={(draft[name] || values[0]) === value}
                      onChange={() => setDraft(current => ({ ...current, [name]: value }))}
                    />
                    <span>{value}</span>
                  </label>
                ))}
              </div>
            </fieldset>
          ))}
        </div>
        <div className={styles.filterActions}>
          <p>结果仅展示当前账号可查看的原单。</p>
          <button className={styles.primaryButton} type="submit">查询</button>
        </div>
      </form>

      {error && <p className={styles.alert} role="alert">查询失败：{error}</p>}
      {identity && query && !result && !error && <p className={styles.status} role="status">正在查询原单…</p>}

      {result && (
        <section className={styles.results} aria-label="包装原单查询结果">
          <div className={styles.resultsHeader}>
            <div><h2>原单结果</h2><p>符合条件 <strong>{result.totalMatching}</strong> 单</p></div>
            <span>点击原单可在当前入口继续处理</span>
          </div>
          <div className={styles.tableRegion}>
            <table>
              <thead><tr><th>原单号</th><th>原生产日</th><th>班次</th><th>公司 / 场</th><th>原量</th><th>状态</th></tr></thead>
              <tbody>
                {result.items.map((item: any) => {
                  const params = new URLSearchParams(query);
                  let href: string;
                  if (mode === 'history') {
                    href = `${base}/${encodeURIComponent(item.record.code)}?${params.toString()}`;
                  } else {
                    params.set('packingCode', item.record.code);
                    href = `${base}?${params.toString()}`;
                  }
                  return (
                    <tr key={item.record.id}>
                      <td><Link className={styles.recordLink} href={href}>{item.record.code}</Link></td>
                      <td>{item.record.productionDate}</td>
                      <td>{item.shift.code} / {item.shift.status}</td>
                      <td>{item.ownership.companyCode} / {item.ownership.siteCode}</td>
                      <td>{item.record.totalEggs} 枚 / {item.record.totalBoxes} 盒</td>
                      <td><span className={styles.statusValue}>{item.record.recordStatus}</span><br />{item.handover.state} / {item.handover.quality}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {!result.items.length && <p className={styles.empty}>没有符合条件的原单，请调整筛选条件后重试。</p>}
          <footer className={styles.pagination}>
            <span>{result.items.length ? `当前显示 ${result.items.length} 单` : '当前页无结果'}</span>
            <div>
              <button type="button" onClick={() => window.history.back()}>返回</button>
              <button type="button" disabled={!result.hasMore} onClick={() => {
                const params = new URLSearchParams(query);
                params.set('cursor', result.nextCursor);
                navigate(params);
              }}>下一页</button>
            </div>
          </footer>
        </section>
      )}
    </section>
  );
}
