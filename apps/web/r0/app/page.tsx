'use client';
import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  ArrowRight,
  Building2,
  ChevronRight,
  ClipboardCheck,
  Database,
  DoorOpen,
  FileClock,
  FolderKanban,
  Inbox,
  KeyRound,
  Layers3,
  Menu,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  ShieldCheck,
  Users,
} from 'lucide-react';
import { GroupDesk } from './group-matching';
import { QuoteDesk } from './fx-quotes';
import { RetailDesk } from './retail';
import { ExpenseDesk } from './expenses';
import { MonitorDesk } from './environment';
import { CommerceDesk } from './commerce';
import { salesOrders } from './sales-orders';
import { settlements, recalls } from './settlements';
import { purchases } from './purchases';
import { ValuationDesk } from './valuation';
import { OperationsDesk } from './operations';
import { watchSession, caption, download, request, Row, Snapshot, Task, title, when } from './client';
import Login from './login';
import { Editor } from './editor';

function identity(s: Snapshot, id: string) {
  const r = s.items.find((x) => x.id === id);
  return r
    ? r.data.name + ' · ' + r.code
    : s.accounts.find((x) => x.id === id)?.label || (id === 'ROOT' ? '集团' : id);
}
function Details({ snap, row, prior }: { snap: Snapshot; row: Row; prior?: Row }) {
  const schema = snap.kinds[row.kind]?.fields;
  return (
    <dl>
      {Object.entries(row.data).map(([k, v]) => (
        <div key={k}>
          <dt>{caption(schema?.[k] || k)}</dt>
          <dd>
            {prior && prior.data[k] !== v && <del>{identity(snap, prior.data[k] || '—')} → </del>}
            {identity(snap, v)}
          </dd>
        </div>
      ))}
    </dl>
  );
}
function SearchBox({ value, update }: { value: string; update: (v: string) => void }) {
  return (
    <label className="search">
      <Search size={16} />
      <input
        aria-label="搜索"
        placeholder="查找名称、编号或状态"
        value={value}
        onChange={(e) => update(e.target.value)}
      />
    </label>
  );
}
function Icon({ name }: { name: string }) {
  const Symbol =
    (
      {
        overview: Layers3,
        users: Users,
        approvals: ClipboardCheck,
        messages: Inbox,
        profile: KeyRound,
        quality: ShieldCheck,
        sessions: Activity,
        audit: FileClock,
        company: Building2,
        station: Building2,
        grant: KeyRound,
        role: ShieldCheck,
        policy: Settings2,
        project: FolderKanban,
      } as Record<string, typeof Menu>
    )[name] || Database;
  return <Symbol size={17} />;
}
export default function Home() {
  const [snap, setSnap] = useState<Snapshot | null>();
  const [tab, setTab] = useState('overview');
  const [open, setOpen] = useState(false);
  const [edit, setEdit] = useState<{ kind: string; original?: Row; draftId?: string }>();
  const [org, setOrg] = useState('');
  const [filter, setFilter] = useState('');
  const [notice, setNotice] = useState('');
  const [failure, setFailure] = useState('');
  const [factor, setFactor] = useState('');
  const [secret, setSecret] = useState('');
  const [history, setHistory] = useState<{ row: Row; versions: Row[] }>();
  const [busy, setBusy] = useState(false);
  const report = useCallback((e: unknown) => {
    const text = e instanceof Error ? e.message : '服务不可用';
    if ((e as { status?: number })?.status === 401) {
      setSnap(null);
      setFilter('');
      setNotice('');
      setOpen(false);
      setFactor('');
      setEdit(undefined);
      setHistory(undefined);
      setSecret('');
      setOrg('');
      setTab('overview');
    }
    setFailure(text);
  }, []);
  async function reload(label = '') {
    const fresh = await request<Snapshot>('view');
    setSnap(fresh);
    setNotice(label);
    setFailure('');
    setHistory(undefined);
  }
  useEffect(() => {
    const stop = watchSession(() =>
      report(Object.assign(new Error('会话已变更，请重新登录'), { status: 401 })),
    );
    void request<Snapshot>('view').then(setSnap).catch(report);
    return stop;
  }, [report]);
  function go(id: string) {
    setFactor('');
    setSecret('');
    setTab(id);
    setFilter('');
    setNotice('');
    setFailure('');
    setOpen(false);
    setHistory(undefined);
  }
  async function run(fn: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setFailure('');
    setNotice('');
    try {
      await fn();
    } catch (e) {
      report(e);
    } finally {
      setBusy(false);
    }
  }
  async function act(action: string, values: object = {}, why = false) {
    const reason = why ? window.prompt('请输入操作理由，系统将保留此次操作记录')?.trim() : '';
    if (why && !reason) return;
    await run(async () => {
      const result = await request(action, { ...values, reason });
      if (action === 'logout' || action === 'password' || action === 'factorFinish') {
        setFactor('');
        setSnap(null);
        setOrg('');
        go('overview');
        setSecret('');
        if (result.recovery) window.alert('请安全保存一次性恢复码\n' + result.recovery);
        return;
      }
      if (result.secret) setFactor(result.secret);
      if (result.credential) setSecret(result.credential);
      await reload('操作已完成');
    });
  }
  function downloadFile(id: string, requestId?: string) {
    void run(async () => {
      const result = await request('file', { id, request: requestId });
      download(
        new Blob([Uint8Array.from(atob(result.bytes), (x) => x.charCodeAt(0))], { type: result.mime }),
        'attachment.' + result.mime.split('/')[1],
      );
    });
  }
  async function exportData() {
    await run(async () => {
      const selection =
        tab === 'audit'
          ? s.audit.filter(asText).map((x) => x.seq)
          : rows.filter((r) => r.active && r.rights.includes('export')).map((r) => r.id);
      const { id } = await request('export', { kind: tab, selection });
      const data = await request<{ rows: object[] }>('download', { id });
      download(
        new Blob([JSON.stringify(data.rows, null, 2)], { type: 'application/json' }),
        tab + '-export.json',
      );
      setNotice('已下载脱敏记录，导出授权将在 24 小时后失效');
    });
  }
  if (snap === undefined)
    return (
      <main className="login">
        <p>{failure || '正在核验会话…'}</p>
        {failure && <button onClick={() => location.reload()}>重试</button>}
      </main>
    );
  if (!snap) return <Login reload={reload} />;
  const s = snap,
    admin = s.me.office !== 'MEMBER';
  const companies = s.items.filter((x) => x.kind === 'company');
  const kind = s.kinds[tab];
  const common = [
    'overview',
    'approvals',
    'quality',
    'messages',
    ...(!admin && s.audit.length ? ['audit'] : []),
  ];
  const asText = (v: unknown) => JSON.stringify(v).toLowerCase().includes(filter.trim().toLowerCase());
  const scoped = s.items.filter((x) => !org || x.company === org || x.company === 'ROOT');
  const rows = scoped.filter((x) => x.kind === tab && asText([x.data, x.code, x.state, title[x.state]]));
  const tasks = s.requests.filter(
    (t) => !org || t.entries[0].company === org || t.entries[0].company === 'ROOT',
  );
  const pending = tasks.filter((t) => t.review);
  const flagged = scoped.filter(
    (x) => !x.usable || s.quality.some((q) => q.record_id === x.id && q.state !== 'CLOSED'),
  );
  function issue(r: Row) {
    const q = s.quality.find((x) => x.record_id === r.id);
    const body = { id: r.id, version: q?.version || 0 };
    return (
      <div className="line" key={r.id}>
        <div>
          <b>{r.data.name}</b>
          <small>
            {r.code} · {r.usable ? '已恢复准入' : r.active ? '尚未满足业务准入' : '当前版本或上级依赖不可用'}
          </small>
          {q && (
            <small>
              {title[q.state]} · {q.owner} · {q.reason}
            </small>
          )}
        </div>
        <button onClick={() => showHistory(r)}>查看引用</button>
        {(!q || q.state === 'CLOSED') && r.rights.includes('edit') && (
          <button onClick={() => act('claim', body, true)}>认领处理</button>
        )}
        {q?.state === 'ASSIGNED' && !!q.delegates?.length && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void act('reassign', { ...body, member: new FormData(e.currentTarget).get('member') }, true);
            }}
          >
            <select name="member" required aria-label="新责任人" defaultValue="">
              <option value="">选择新责任人</option>
              {q.delegates.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.label}
                </option>
              ))}
            </select>
            <button>改派</button>
          </form>
        )}
        {q?.state === 'ASSIGNED' && q.owner_id === s.me.id && r.usable && (
          <button onClick={() => act('fixed', body, true)}>提交复检</button>
        )}
        {q?.state === 'FIXED' && q.owner_id !== s.me.id && r.rights.includes('review') && (
          <button onClick={() => act('recheck', body, true)}>复检关闭</button>
        )}
      </div>
    );
  }
  function nav(label: string, ids: string[]) {
    return (
      <section>
        <h3>{label}</h3>
        {ids.map((id) => (
          <button key={id} onClick={() => go(id)} className={tab === id ? 'selected' : ''}>
            <Icon name={id} />
            {s.kinds[id]?.title || title[id]}
            {id === 'approvals' && pending.length > 0 && <b>{pending.length}</b>}
          </button>
        ))}
      </section>
    );
  }
  function task(q: Task) {
    const first = q.entries[0];
    return (
      <details className="task" key={q.id}>
        <summary>
          <span className="tag">{title[q.stage]}</span>
          <b>{first.data.name}</b>
          <span>
            {s.kinds[first.kind]?.title || title[first.kind]} · {q.entries.length} 项
          </span>
          <time>{when(q.submitted)}</time>
        </summary>
        <p>
          {q.reason}　{q.decision ? '复核意见 · ' + q.decision : ''}
        </p>
        <small>
          申请人 {identity(s, q.author)}　流程 {q.flow}　编号 {q.id}
        </small>
        {q.entries.map((r) => (
          <section key={r.id}>
            <h4>
              {identity(s, r.company)} · {title[r.state]} · 版本 {r.version + 1}
            </h4>
            <Details snap={s} row={r} prior={s.items.find((x) => x.id === r.id)} />
            {q.review && r.data.attachment && !r.data.attachment.startsWith('••••') && (
              <button onClick={() => downloadFile(r.data.attachment, q.id)}>核对资质原件</button>
            )}
          </section>
        ))}
        <footer>
          {q.review && (
            <>
              <button className="main" onClick={() => act('approve', { id: q.id }, true)}>
                批准生效
              </button>
              <button onClick={() => act('reject', { id: q.id }, true)}>退回修改</button>
            </>
          )}
          {q.author === s.me.id && ['PENDING', 'DRAFT'].includes(q.stage) && (
            <button onClick={() => act('withdraw', { id: q.id }, true)}>撤回</button>
          )}
          {q.author === s.me.id &&
            ['DRAFT', 'REJECTED'].includes(q.stage) &&
            s.kinds[first.kind] &&
            q.entries.length === 1 && (
              <button onClick={() => setEdit({ kind: first.kind, original: first, draftId: q.id })}>
                修改重提
              </button>
            )}
        </footer>
      </details>
    );
  }
  function showHistory(r: Row) {
    void run(async () => {
      const result = await request<{ versions: { snapshot: Row }[] }>('history', { id: r.id });
      setHistory({ row: r, versions: result.versions.map((x) => x.snapshot) });
    });
  }
  const userActions = (u: Snapshot['accounts'][0]) => {
    if (u.office !== 'MEMBER') return <small>受保护</small>;
    const input = { id: u.id, version: u.version };
    return (
      <>
        {u.status === 'INVITED' && <button onClick={() => act('reinvite', input, true)}>签发邀请</button>}
        {u.status === 'ACTIVE' && (
          <>
            <button onClick={() => act('disable', input, true)}>停用</button>
            <button onClick={() => act('unlock', input, true)}>解锁</button>
          </>
        )}
        {u.status === 'DISABLED' && <button onClick={() => act('archive', input, true)}>归档</button>}
      </>
    );
  };
  return (
    <div className="shell">
      <nav className={open ? 'open' : ''}>
        <div className="brand">
          <div className="mark">金</div>
          <div>
            金凤凰 ERP<small>组织与档案</small>
          </div>
          <button className="mobile" onClick={() => setOpen(false)}>
            关闭
          </button>
        </div>
        {nav('工作台', common)}
        {!admin && s.trials?.includes('33') && scoped.some(r=>r.kind==='warehouse' && ['fx','fxReview'].some(k=>r.rights.includes(k))) && nav('外币报价', ['quotes'])}
        {!admin && s.trials?.includes('33') && scoped.some(r=>r.kind==='warehouse' && r.rights.includes('financeView') &&
          ['groupMatch','groupReview'].some(k=>r.rights.includes(k))) && nav('内部往来配对', ['groupMatching'])}
        {!admin && s.trials?.includes('31') && scoped.some(r=>r.kind==='warehouse' && (['pos','shopLead'].some(k=>r.rights.includes(k)) || (r.rights.includes('treasury') && scoped.some(h=>h.kind==='shop' && h.data.warehouse===r.id && h.rights.includes('treasury'))) || (r.rights.includes('post') && ['dispatch','receive'].some(k=>r.rights.includes(k)) && scoped.some(h=>h.kind==='shop' && [h.data.warehouse,h.data.supply].includes(r.id))))) && nav('门店及 POS', ['retail'])}
        {!admin && s.trials?.includes('32') && scoped.some(r=>r.kind==='warehouse' && ['claim','claimReview','expense','expenseReview','pay'].some(k=>r.rights.includes(k))) && nav('费用管理', ['expenses'])}
        {!admin && s.trials?.includes('36') && scoped.some(r=>r.kind==='house' && ['monitor','alarmReview','telemetry'].some(k=>r.rights.includes(k))) && nav('场站环境', ['environment'])}

        {!admin &&
          s.operations &&
          s.items.some((r) => ['house', 'warehouse'].includes(r.kind)) &&
          nav('场站作业', ['production', 'handover', 'inventory', ...(s.trading ? ['valuation'] : [])])}
        {!admin &&
          s.trading &&
          s.items.some(
            (r) =>
              r.kind === 'warehouse' &&
              r.active &&
              Object.values(purchases.rights).some((set) => set.every((a) => r.rights.includes(a))),
          ) &&
          nav('采购管理', ['purchases'])}
        {!admin &&
          s.trading &&
          s.items.some(
            (r) =>
              r.kind === 'warehouse' &&
              r.active &&
              Object.values(salesOrders.rights).some((set) => set.every((a) => r.rights.includes(a))),
          ) &&
          nav('销售管理', ['salesOrders'])}
        {!admin &&
          s.trading &&
          [settlements, recalls].map(
            (config) =>
              s.items.some(
                (r) =>
                  r.active &&
                  r.kind === 'warehouse' &&
                  Object.values(config.rights).some((set) => set.every((k) => r.rights.includes(k))),
              ) && (
                <div key={config.collection}>
                  {nav(config === settlements ? '财务结算' : '质量追踪', [config.collection])}
                </div>
              ),
          )}

        {admin &&
          nav('系统设置', [
            'users',
            'sessions',
            'audit',
            ...Object.keys(s.kinds).filter((x) =>
              [
                'grant',
                'set',
                'role',
                'account',
                'hold',
                'successor',
                'restore',
                'tenure',
                'policy',
                'security',
              ].includes(x),
            ),
          ])}
        {nav(
          '主数据中心',
          Object.keys(s.kinds).filter(
            (x) =>
              ![
                'grant',
                'set',
                'role',
                'account',
                'hold',
                'successor',
                'restore',
                'tenure',
                'policy',
                'security',
              ].includes(x),
          ),
        )}
        {nav('我的账户', ['profile'])}
      </nav>
      <main className="workspace">
        <header className="bar">
          <button className="mobile" aria-label="展开导航" onClick={() => setOpen(true)}>
            <Menu size={20} />
          </button>
          <select aria-label="公司范围" value={org} onChange={(e) => setOrg(e.target.value)}>
            <option value="">全部授权公司</option>
            {companies.map((x) => (
              <option key={x.id} value={x.id}>
                {x.data.name} · {x.code}
              </option>
            ))}
          </select>
          <span className="spacer" />
          <small>
            {s.me.label} · {title[s.me.office]}
          </small>
          <button aria-label="刷新" onClick={() => run(() => reload('已刷新'))}>
            <RefreshCw size={16} />
          </button>
          <button aria-label="退出" onClick={() => act('logout')}>
            <DoorOpen size={16} />
          </button>
        </header>
        <div className="content">
          {s.delayed > 0 && (
            <p role="alert" className="bad">
              {s.delayed} 条通知待重试，刷新即可重试，业务无需重复办理。
            </p>
          )}
          {notice && (
            <p role="status" className="note">
              {notice}
            </p>
          )}
          {failure && (
            <p role="alert" className="bad">
              {failure}
            </p>
          )}
          {secret && (
            <div className="note">
              <strong>邀请码只展示一次，30 分钟有效</strong>
              <code>{secret}</code>
              <button onClick={() => setSecret('')}>已交接并隐藏</button>
            </div>
          )}
          <header className="headline">
            <div>
              <small>
                {kind ? '主档与设置' : '组织与档案'}
                　/　{admin ? '管理视图' : '业务视图'}
              </small>
              <h1>{kind?.title || title[tab]}</h1>
            </div>
            {kind?.create && (
              <button className="main" onClick={() => setEdit({ kind: tab })}>
                <Plus size={17} />
                新建申请
              </button>
            )}
          </header>
          {!admin && s.trials?.includes('33') && tab === 'groupMatching' && <GroupDesk key={s.me.id + org} snap={s} company={org} report={report} />}
          {!admin && s.trials?.includes('33') && tab === 'quotes' && <QuoteDesk key={s.me.id + org} snap={s} company={org} report={report} />}
          {!admin && s.trials?.includes('31') && tab === 'retail' && <RetailDesk key={s.me.id + org} snap={s} company={org} report={report} />}
          {!admin && s.trials?.includes('32') && tab === 'expenses' && <ExpenseDesk key={s.me.id + org} snap={s} company={org} report={report} />}
          {!admin && s.trials?.includes('36') && tab === 'environment' && <MonitorDesk key={s.me.id + org} snap={s} company={org} report={report} />}
          {!admin && s.trading && tab === 'purchases' && (
            <CommerceDesk
              key={s.me.id + org}
              snap={s}
              company={org}
              report={report}
              config={purchases}
              showHistory={showHistory}
            />
          )}
          {!admin && s.trading && tab === 'salesOrders' && (
            <CommerceDesk key={s.me.id + org} snap={s} company={org} report={report} config={salesOrders} />
          )}
          {!admin && s.trading && (tab === 'settlements' || tab === 'recalls') && (
            <CommerceDesk
              key={tab + s.me.id + org}
              snap={s}
              company={org}
              report={report}
              config={tab === 'settlements' ? settlements : recalls}
            />
          )}
          {!admin && s.trading && tab === 'valuation' && (
            <ValuationDesk key={s.me.id + org} snap={s} company={org} report={report} />
          )}
          {!admin && s.operations && ['production', 'handover', 'inventory'].includes(tab) && (
            <OperationsDesk key={tab + org} snap={s} tab={tab} company={org} report={report} />
          )}
          {tab === 'overview' && (
            <>
              <section className="metrics">
                {[
                  ['待我复核', pending.length, 'approvals'],
                  ['有效档案', scoped.filter((r) => r.active).length, 'active'],
                  ['需关注', flagged.length, 'quality'],
                  ['未读通知', s.inbox.filter((n) => !n.seen_at).length, 'messages'],
                ].map(([label, n, key]) => (
                  <button key={label} onClick={() => go(String(key))}>
                    <span>
                      {label}
                      <ArrowRight size={15} />
                    </span>
                    <strong>{n}</strong>
                  </button>
                ))}
              </section>
              {admin && !companies.length && (
                <div className="box first">
                  <h2>建立第一家公司</h2>
                  <p>两位管理人员激活后，配置人提交公司参数，独立复核人确认生效。</p>
                  <button
                    className="main"
                    onClick={() => go(s.me.office === 'CONFIG' ? 'company' : 'approvals')}
                  >
                    进入办理 <ChevronRight size={16} />
                  </button>
                </div>
              )}
              <div className="box">
                <header>
                  <h2>待我复核</h2>
                  <button onClick={() => go('approvals')}>全部申请</button>
                </header>
                {pending.length ? pending.slice(0, 5).map(task) : <p className="empty">当前没有待复核事项</p>}
              </div>
              <div className="box">
                <h2>授权范围内的档案</h2>
                <details>
                  <summary>近 30 天版本变动 · 按当前公司及权限</summary>
                  {Object.entries(
                    s.trend
                      .filter((t) => scoped.some((r) => r.id === t.id))
                      .reduce<Record<string, string[]>>((map, t) => {
                        const date = new Date(t.changed_at).toLocaleDateString('zh-CN');
                        (map[date] ??= []).push(t.id);
                        return map;
                      }, {}),
                  ).map(([day, ids]) => (
                    <details key={day}>
                      <summary>
                        {day} · {ids.length} 次
                      </summary>
                      {scoped
                        .filter((r) => ids.includes(r.id))
                        .map((r) => (
                          <button key={r.id} onClick={() => showHistory(r)}>
                            {r.data.name} · {r.code}
                          </button>
                        ))}
                    </details>
                  ))}
                </details>
                <div className="tiles">
                  {Object.entries(s.kinds).map(([k, v]) => (
                    <button key={k} onClick={() => go(k)}>
                      {v.title}
                      <b>{scoped.filter((x) => x.kind === k).length}</b>
                    </button>
                  ))}
                </div>
              </div>
            </>
          )}
          {!['overview', 'profile', 'production', 'handover', 'inventory'].includes(tab) && (
            <div className="box">
              <header>
                <SearchBox value={filter} update={setFilter} />
                {(tab === 'audit' || rows.some((x) => x.active && x.rights.includes('export'))) && (
                  <button onClick={exportData}>
                    {tab === 'audit' ? '导出脱敏记录' : '导出当前有效记录（脱敏）'}
                  </button>
                )}
              </header>
              {kind && (
                <>
                  {rows.map((r) => (
                    <div key={r.id} className="line">
                      <div>
                        <strong>{r.data.name}</strong>
                        <small>
                          {r.code}　·　v{r.version}　·　{identity(s, r.company)}
                        </small>
                      </div>
                      <span className={r.active ? 'tag ok' : 'tag'}>{title[r.state]}</span>
                      <button onClick={() => showHistory(r)}>详情与版本</button>
                      {r.rights.includes('edit') &&
                        !r.data.system &&
                        !['account', 'restore', 'successor', 'tenure'].includes(r.kind) && (
                          <button onClick={() => setEdit({ kind: r.kind, original: r })}>变更</button>
                        )}
                      {r.rights.includes('freeze') &&
                        r.data.effect !== '拒绝' &&
                        r.state === 'ACTIVE' &&
                        !r.data.system &&
                        !['security', 'account', 'hold', 'successor', 'restore', 'tenure'].includes(
                          r.kind,
                        ) && (
                          <button onClick={() => act('freeze', { id: r.id, version: r.version }, true)}>
                            冻结
                          </button>
                        )}
                    </div>
                  ))}
                  {!rows.length && <p className="empty">当前范围下暂无匹配档案</p>}
                </>
              )}
              {tab === 'approvals' && (
                <>
                  {tasks.filter((q) => asText(q)).map(task)}
                  {!tasks.length && <p className="empty">暂无申请记录</p>}
                </>
              )}
              {tab === 'active' &&
                scoped
                  .filter((r) => r.active && asText(r))
                  .map((r) => (
                    <div key={r.id} className="line">
                      <b>{r.data.name}</b>
                      {r.code}
                      <button onClick={() => showHistory(r)}>详情与版本</button>
                    </div>
                  ))}
              {tab === 'quality' && (
                <>
                  {flagged.filter(asText).map(issue)}
                  {!flagged.length && <p className="empty">未发现失效档案或未满足的准入条件</p>}
                </>
              )}
              {tab === 'users' &&
                s.accounts.filter(asText).map((u) => (
                  <div className="line" key={u.id}>
                    <div>
                      <b>{u.label}</b>　{u.login}
                      <small>
                        {title[u.office]} · 最近登录 {when(u.last_login)}
                      </small>
                    </div>
                    <span className="tag">{title[u.status]}</span>
                    {u.needs_reset && u.id !== s.me.id && (
                      <button onClick={() => act('factorApprove', { id: u.id, version: u.version }, true)}>
                        核实重绑
                      </button>
                    )}
                    {userActions(u)}
                  </div>
                ))}
              {tab === 'sessions' &&
                s.sessions.filter(asText).map((x) => (
                  <div className="line" key={x.id}>
                    <div>
                      <b>
                        {x.label} · {x.id.slice(0, 8)}
                      </b>
                      　{x.status}
                      <small>
                        {x.instance} · {when(x.seen)} · {x.device}
                      </small>
                    </div>
                    {x.status === '有效' && (
                      <>
                        <button onClick={() => act('revoke', { id: x.id }, true)}>强退</button>
                        <button onClick={() => act('revoke', { id: x.id, all: true }, true)}>
                          退出该用户全部会话
                        </button>
                      </>
                    )}
                  </div>
                ))}
              {tab === 'audit' &&
                s.audit.filter(asText).map((x) => (
                  <details className="task" key={x.seq}>
                    <summary>
                      <span className="tag">{x.outcome}</span>
                      <b>{x.verb}</b>
                      {identity(s, x.actor)}
                      <time>{when(x.happened)}</time>
                    </summary>
                    <code>
                      {x.target} · {x.trace}
                    </code>
                    <p>{JSON.stringify(x.detail)}</p>
                  </details>
                ))}
              {tab === 'messages' && (
                <>
                  {s.inbox.filter(asText).map((n) => (
                    <div className="line" key={n.event}>
                      <div>
                        <b>{n.label}</b>
                        <small>{when(n.sent_at)}</small>
                      </div>
                      {!n.seen_at && <button onClick={() => act('seen', { id: n.event })}>标为已读</button>}
                    </div>
                  ))}
                  {!s.inbox.length && <p className="empty">暂无站内通知</p>}
                </>
              )}
            </div>
          )}
          {tab === 'profile' && (
            <section className="box">
              <h2>重绑验证器</h2>
              {!s.reset ? (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void act('factorRequest', Object.fromEntries(new FormData(e.currentTarget)));
                  }}
                >
                  <label>
                    验证当前密码
                    <input type="password" autoComplete="current-password" name="password" required />
                  </label>
                  <button>申请重绑</button>
                </form>
              ) : !s.reset.approved ? (
                <p>请在 15 分钟内由另一管理人核验，完成后刷新此页。</p>
              ) : !factor ? (
                <button onClick={() => act('factorBegin')}>获取新验证器密钥</button>
              ) : (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void act('factorFinish', Object.fromEntries(new FormData(e.currentTarget)));
                  }}
                >
                  <code>{factor}</code>
                  <label>
                    新动态码
                    <input name="otp" required inputMode="numeric" pattern="[0-9]{6}" />
                  </label>
                  <button>确认更换并退出</button>
                </form>
              )}
            </section>
          )}
          {tab === 'profile' && (
            <form
              className="box"
              onSubmit={(e) => {
                e.preventDefault();
                void act('password', Object.fromEntries(new FormData(e.currentTarget)));
              }}
            >
              <h2>修改密码</h2>
              <p>
                闲置 {s.policy.idle} 分钟或登录满 {s.policy.hours} 小时后退出。连续失败 {s.policy.failures}{' '}
                次锁定 {s.policy.lock} 分钟。
              </p>
              <label>
                当前密码
                <input name="oldPassword" required type="password" autoComplete="current-password" />
              </label>
              <label>
                新密码
                <input name="password" minLength={12} required type="password" autoComplete="new-password" />
              </label>
              <button className="main">更新并退出所有会话</button>
            </form>
          )}
        </div>
      </main>
      {edit && (
        <Editor
          {...edit}
          snap={s}
          company={org || companies[0]?.id || ''}
          close={() => setEdit(undefined)}
          done={reload}
          report={report}
        />
      )}
      {history && (
        <aside className="shade">
          <section className="panel">
            <header>
              <div>
                <small>{history.row.code}</small>
                <h2>{history.row.data.name}</h2>
              </div>
              <button onClick={() => setHistory(undefined)}>关闭</button>
            </header>
            <p>下游引用　{history.row.refs.join('、') || '无可见引用'}</p>
            {history.row.data.attachment && history.row.rights.includes('attachment') && (
              <button onClick={() => downloadFile(history.row.data.attachment)}>下载原件</button>
            )}
            {history.row.kind === 'pack' && history.row.active && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const form = e.currentTarget;
                  void run(async () => {
                    const data = await request('convert', {
                      ...Object.fromEntries(new FormData(form)),
                      id: history.row.id,
                      version: history.row.version,
                    });
                    form.querySelector('output')!.value = '合计 ' + data.pieces + ' 枚';
                  });
                }}
              >
                <label>
                  箱数
                  <input name="boxes" type="number" min="0" required defaultValue={0} />
                </label>
                <label>
                  另加包数
                  <input name="packs" type="number" min="0" required defaultValue={0} />
                </label>
                <button>试算枚数</button>　<output />
              </form>
            )}
            {(history.versions.length ? history.versions : [history.row]).map((row) => (
              <section key={row.version}>
                <h4>
                  版本 {row.version} · {title[row.state]}
                </h4>
                <Details snap={s} row={row} />
              </section>
            ))}
          </section>
        </aside>
      )}
    </div>
  );
}
