'use client';
import { useCommandIntent } from './use-command-intent';
import { FormEvent, useEffect, useState } from 'react';
import { Fields, resolveIntent, request, useOffline, Row, Snapshot, title, when } from './client';
import { upload } from './extensions';

type Doc = {
  id: string;
  code: string;
  stage: string;
  kind: string;
  version: number;
  author: string;
  replaced?: boolean;
  data: { trade: Fields; proof?: string; reason?: string; signProof?: string };
};
type Board = {
  customers?: Fields[];
  batch?: string;
  day: string;
  digits: number;
  currency: string;
  enabled: boolean;
  period?: string;
  source?: string;
  sources?: string[];
  docs: Doc[];
  wallets?: Fields[];
  origins?: { id: string; version: number; code: string; amount: string }[];
  preview?: (Fields & { reasons: string[] })[];
  view?: {
    recorded: string;
    batch: string;
    approved: string;
    currency: string;
    closed: string;
    pending: number;
    stale: boolean;
    rows: Fields[];
    sourceRows: Fields[];
  };
};
type Choice = [string, string];
type Step = [string, string, string, string, string?, string?];
const menus: Record<string, Step[]> = {
  '33': [
    ['quote', '登记直接报价', 'fx', 'unitId use rate from until provider file'],
    ['approveQuote', '核准报价', 'fxReview', '', 'fxQuote', 'PENDING'],
    ['bindFx', '登记原单原币', 'fx+treasury', 'origin unitId foreign'],
    ['approveFx', '复核原单', 'fxReview+treasury', '', 'fxDebt', 'PENDING'],
    ['openFx', '外币账户开账', 'fx+treasury', 'wallet foreign file'],
    ['fxPay', '原币核销', 'fx+treasury', 'wallet foreign external file', 'fxDebt', 'POSTED'],
    ['undoFx', '申请冲销', 'fx+treasury+reverse', 'external file', 'fxPayment', 'POSTED'],
    ['postFx', '复核并执行', 'fxPay+treasury+pay', '', 'fxOpen,fxPayment,fxUndo', 'PENDING'],
    ['mark', '预览期末重估', 'fx+treasury', 'subject'],
    ['approveMark', '复核重估', 'fxReview+treasury', '', 'fxMark', 'PENDING'],
    ['rejectFx', '退回外币单', 'fxReview', '', 'fxQuote,fxDebt,fxOpen,fxPayment,fxUndo,fxMark', 'PENDING'],
    ['groupOffer', '申报内部交易', 'groupMatch', 'scopeId counter internal measure', 'fxDebt', 'POSTED'],
    ['groupMatch', '申请抵销', 'groupMatch', 'other foreign', 'groupOffer', 'ACTIVE'],
    ['groupApprove', '复核抵销', 'groupReview', '', 'groupPair', 'PENDING'],
    ['groupReject', '退回抵销', 'groupReview', '', 'groupPair', 'PENDING'],
    ['groupCancel', '申请撤销抵销', 'groupMatch', '', 'groupPair', 'ACTIVE'],
    ['groupReverse', '复核撤销抵销', 'groupReview', '', 'groupPair', 'REVERSING'],
  ],
  '34': [
    ['leaseCheck', '开始采集', 'checkSync', ''],
    ['publishSample', '核验分页文件', 'checkSync', 'sample', 'pull', 'RUNNING'],
    ['link', '登记映射', 'checkMap', 'stable party'],
    ['approveLink', '复核映射', 'checkReview', '', 'linkCustomer', 'PENDING'],
    ['retireLink', '停止后续映射', 'checkReview', 'untilPeriod', 'linkCustomer', 'ACTIVE'],
    ['approveLedger', '发布核对总账', 'checkReview', '', 'pull', 'COMPLETE'],
    ['requestRevoke', '申请撤销总账', 'checkReview', '', 'checkLedger', 'ACTIVE'],
    ['approveRevoke', '批准撤销', 'checkReview', '', 'revokeCheck', 'PENDING'],
    ['dispute', '登记差异', 'checkHandle+checkView', 'comparisonKey category deadline'],
    ['assign', '认领调查', 'checkHandle+checkView', '', 'dispute', 'NEW'],
    ['fix', '提交调查结果', 'checkHandle+checkView', '', 'dispute', 'OWNED'],
    ['closeCheck', '复核调查', 'checkHandle+checkReview+checkView', '', 'dispute', 'VERIFY'],
    ['returnCheck', '退回补证', 'checkHandle+checkReview+checkView', '', 'dispute', 'VERIFY'],
  ],
};
const labels: Fields = {
  unitId: '外币及精度',
  use: '报价用途',
  rate: '每单位原币折合本币',
  from: '生效时间',
  until: '失效时间（不含）',
  provider: '报价来源',
  file: '上传凭据',
  origin: '未分配原单',
  foreign: '原币金额',
  wallet: '外币账户',
  external: '银行回执编号',
  subject: '未结债项或外币账户',
  scopeId: '集团范围与报告公司',
  counter: '对方公司',
  internal: '内部交易号',
  measure: '原单计量单位',
  other: '对方申报',
  sample: '合成分页文件（JSON）',
  stable: '外部稳定客户标识',
  party: '对应客户',
  untilPeriod: '停用月份',
  comparisonKey: '差异客户和版本',
  category: '分类',
  deadline: '调查截止时间',
};
const kinds: Fields = {
  fxQuote: '直接报价',
  fxDebt: '原币登记',
  fxPayment: '原币收付',
  fxUndo: '冲销',
  fxOpen: '账户开账',
  fxMark: '期末重估',
  fxRoll: '次期冲回',
  groupOffer: '内部申报',
  groupPair: '抵销',
  pull: '只读采集',
  linkCustomer: '客户映射',
  checkLedger: '独立总账',
  revokeCheck: '撤销总账',
  dispute: '差异调查',
};
const states: Fields = {
  ...title,
  COMPLETE: '完整',
  RUNNING: '采集中',
  FAILED: '未通过',
  LOST: '租约失效',
  REPLAY: '内容相同',
  POSTED: '已确认',
  REVOKED: '已撤销',
  RETIRED: '已设停用时间',
  NEW: '待认领',
  OWNED: '已认领',
  CLOSED: '已核清',
  SUPERSEDED: '已替代',
  VERIFY: '待复核',
  VOID: '已退回',
  REVERSING: '撤销待核',
  REVERSED: '已反向',
};
const label = (i?: Row) => i?.data.name || i?.code || '—';
function fmt(value: string | null | undefined, digits: number) {
  if (value === null || value === undefined || value === '') return '—';
  const s = value.replace(/^-/, '').padStart(digits + 1, '0');
  return (value.startsWith('-') ? '-' : '') + (digits ? s.slice(0, -digits) + '.' + s.slice(-digits) : s);
}
function describe(d: Doc) {
  const v = d.data.trade;
  return [
    d.code,
    kinds[d.kind.slice(2)],
    d.replaced ? '已替代' : states[d.stage] || d.stage,
    v.use,
    v.ccy,
    v.rate,
    v.internal,
    v.stable,
    v.category,
    v.foreign && fmt(v.foreign, +v.precision),
    v.partyName,
  ]
    .filter(Boolean)
    .join(' · ');
}
type Props = { snap: Snapshot; company: string; tab: string; report: (error: unknown) => void };
export function InternationalDesk(props: Props) {
  const { snap, company, tab } = props,
    moduleId = tab === 'fxDesk' ? '33' : '34';
  const roots = snap.items.filter(
    (r) =>
      r.kind === 'warehouse' &&
      r.active &&
      (!company || r.company === company) &&
      [...menus[moduleId].map((s) => s[2].split('+')[0]), ...(moduleId === '34' ? ['checkView'] : [])].some(
        (role) => r.rights.includes(role),
      ),
  );
  const [choice, choose] = useState('');
  const w = roots.find((r) => r.id === choice) || roots[0];
  if (!w) return <p className="box">请先核准业务仓库并确认当前范围。</p>;
  return (
    <div className="pilot extension">
      <label>
        业务范围
        <select value={w.id} onChange={(e) => choose(e.target.value)}>
          {roots.map((r) => (
            <option value={r.id} key={r.id}>
              {label(snap.items.find((o) => o.id === r.company))} · {label(r)}
            </option>
          ))}
        </select>
      </label>
      <Workspace key={w.id} {...props} w={w} moduleId={moduleId} />
    </div>
  );
}
function Workspace({ snap, w, report, moduleId }: Props & { w: Row; moduleId: string }) {
  const [board, set] = useState<Board>(),
    [period, month] = useState(''),
    [source, select] = useState(''),
    [task, choose] = useState(''),
    [message, say] = useState(''),
    [busy, lock] = useState(false),
    [revision, refresh] = useState(0);
  const company = w.company,
    warehouse = w.id,
    key = 'r3-' + moduleId + '-' + snap.me.id + '-' + warehouse;
  const { ready, pending, clear, send: submitCommand } = useCommandIntent(key, report);
  const offline = useOffline();
  const fx = moduleId === '33';
  useEffect(() => {
    let live = true;
    request<Board>('extensionBoard', { module: moduleId, company, warehouse, source, period })
      .then((data) => {
        if (live) {
          set(data);
        }
      })
      .catch((error) => {
        if (live) {
          set(undefined);
          report(error);
        }
      });
    return () => {
      live = false;
    };
  }, [moduleId, warehouse, company, period, source, key, snap, report, revision]);
  const reload = () => {
    set(undefined);
    choose('');
    refresh((n) => n + 1);
  };
  const row = (id: string) => snap.items.find((i) => i.id === id);
  const steps = menus[moduleId].filter((s) => s[2].split('+').every((role) => w.rights.includes(role)));
  const active = steps.find((s) => s[0] === task);
  const view = board?.view,
    docs = board?.docs || [],
    digits = board?.digits || 0;
  const monthId = period || board?.day.slice(0, 7),
    sourceId = board?.source || '';
  const items = (kind: string): Choice[] =>
    snap.items
      .filter(
        (i) => i.active && i.kind === kind && (kind === 'company' ? i.id !== company : i.company === company),
      )
      .map((i) => [i.id, label(i) + ' · ' + i.code]);
  const origins = board?.origins || [];
  const choices = (f: string): Choice[] | undefined => {
    if (f === 'unitId') return items('fxUnit');
    if (f === 'wallet') return items('fxWallet').filter(([id]) => board?.wallets?.some((o) => o.id === id));
    if (f === 'origin') return origins.map((i) => [i.id, i.code + ' · ' + fmt(i.amount, digits)]);
    if (f === 'scopeId')
      return snap.items
        .filter((i) => i.kind === 'reportPair' && i.active && [i.company, i.data.peer].includes(company))
        .map((i) => [i.id, label(i) + ' · ' + label(row(i.company))]);
    if (f === 'counter') return items('company');
    if (f === 'use') return ['交易', '收付', '期末', '集团'].map((v) => [v, v]);
    if (f === 'category')
      return ['期间差', '收款未核销', '映射差', '来源不全', '汇率不可比', '待查'].map((v) => [v, v]);
    if (f === 'subject')
      return [
        ...items('fxWallet'),
        ...docs
          .filter(
            (d) => d.kind === 't.fxDebt' && d.stage === 'POSTED' && Number(d.data.trade.leftForeign) > 0,
          )
          .map((d): Choice => [d.id, describe(d)]),
      ];
    if (f === 'other')
      return (board?.preview || [])
        .filter((r) => r.company !== company)
        .map((r) => [r.id, r.internal + ' · ' + label(row(r.company)) + ' · ' + fmt(r.left, +r.precision)]);
    if (f === 'stable')
      return [
        ...new Map(
          (view?.sourceRows || board?.customers || []).map((o) => [o.stable, o.label + ' · ' + o.stable]),
        ).entries(),
      ];
    if (f === 'party') return items('customer');
    if (f === 'comparisonKey')
      return (view?.rows || []).map((r) => [r.key, r.name + ' · ' + r.key.slice(0, 8)]);
    if (f === 'id')
      return docs
        .filter(
          (d) =>
            !d.replaced &&
            active?.[4]?.split(',').includes(d.kind.slice(2)) &&
            d.stage === active[5] &&
            (task !== 'approveLedger' || (view?.batch || board?.batch) === d.id),
        )
        .map((d) => [d.id, describe(d)]);
  };
  const control = (f: string) => {
    const options = choices(f);
    const type = ['file', 'sample'].includes(f)
      ? 'file'
      : ['from', 'until', 'deadline'].includes(f)
        ? 'datetime-local'
        : f === 'untilPeriod'
          ? 'month'
          : 'text';
    return (
      <label key={f}>
        {labels[f] || '选择原单'}
        {options ? (
          <select name={f} required defaultValue="">
            <option value="">请选择</option>
            {options.map(([v, n]) => (
              <option key={v} value={v}>
                {n}
              </option>
            ))}
          </select>
        ) : (
          <input
            name={f}
            required
            type={type}
            step={type === 'datetime-local' ? 1 : undefined}
            accept={
              f === 'sample' ? '.json' : f === 'file' ? 'image/png,image/jpeg,application/pdf' : undefined
            }
          />
        )}
      </label>
    );
  };
  async function lookup() {
    if (!navigator.onLine || busy) return;
    try {
      const receipt = await resolveIntent(pending);
      say(receipt.message);
      if (receipt.resolved) await clear();
      reload();
    } catch (e) {
      report(e);
    }
  }
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!ready || !navigator.onLine || busy || pending || !board?.enabled || !active) return;
    const fd = new FormData(e.currentTarget);
    lock(true);
    try {
      const result = await submitCommand(async () => {
        const input: Record<string, unknown> = {
          task,
          proof: fd.get('proof'),
          period: monthId,
          source: sourceId,
        };
        for (const f of active[3].split(' ').filter(Boolean)) {
          const v = fd.get(f);
          if (f === 'sample' && v instanceof File) {
            if (v.size > 1024 * 1024) throw Error('样本不能超过 1 MB');
            const { pages, cutoff, count, total, sourceVersion } = JSON.parse(await v.text());
            Object.assign(input, { pages, cutoff, count, total, sourceVersion });
          } else if (v instanceof File) input.file = await upload(company, v);
          else if (['from', 'until', 'deadline'].includes(f)) input[f] = new Date(String(v)).toISOString();
          else input[f === 'untilPeriod' ? 'until' : f] = v;
        }
        const original = [...origins, ...docs].find((o) => o.id === (fd.get('id') || fd.get('origin')));
        if (original) Object.assign(input, { id: original.id, version: original.version });
        return { op: 'extension', module: moduleId, warehouse, ...input };
      });
      say('回执 ' + result.code + ' · ' + (states[result.stage] || result.stage));
      reload();
    } catch (e) {
      say(e instanceof Error ? e.message : '请检查原单及回执');
      report(e);
    } finally {
      lock(false);
    }
  }
  if (!board)
    return (
      <p className="box">
        正在核对业务范围与期间… <button onClick={reload}>刷新</button>
      </p>
    );
  return (
    <>
      {offline && <p role="alert" className="bad">网络已断开，已暂停提交。恢复后请先核对回执。</p>}
      <div className="tools">
        {!fx && (
          <label>
            只读来源
            <select
              disabled={busy}
              value={sourceId}
              onChange={(e) => {
                select(e.target.value);
                reload();
              }}
            >
              {board.sources?.map((id) => (
                <option key={id} value={id}>
                  {label(row(id))}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          {fx ? '重估及抵销期间' : '对账期间'}
          <input
            type="month"
            disabled={busy}
            value={monthId}
            max={board.day.slice(0, 7)}
            onChange={(e) => {
              month(e.target.value);
              reload();
            }}
          />
        </label>
        <button onClick={reload} disabled={busy}>
          刷新
        </button>
      </div>
      {fx ? (
        <section className="box">
          <header>
            <h3>外币账户与未结原单</h3>
            <small>
              本币 {board.currency} · {board.day}
            </small>
          </header>
          <div className="facts">
            {board.wallets?.map((v) => {
              const unit = row(row(v.id)?.data.denomination || '');
              return (
                <span key={v.id}>
                  {label(row(v.id))} · {unit?.data.currency} {fmt(v.foreign, Number(unit?.data.digits))} ／{' '}
                  {board.currency} {fmt(v.local, digits)}
                </span>
              );
            })}
          </div>
          {docs
            .filter((d) => d.kind === 't.fxDebt' && d.stage === 'POSTED')
            .map((d) => {
              const v = d.data.trade;
              return (
                <p key={d.id}>
                  {v.sourceCode} · {v.partyName} · 未结 {v.ccy} {fmt(v.leftForeign, +v.precision)} ／{' '}
                  {board.currency} {fmt(v.leftLocal, digits)}
                </p>
              );
            })}
          <small>
            每笔汇率按 1
            原币折合本币报价。时间按浏览器所在时区输入，生效区间不含终点。已登记原币的原单须从本页核销。
          </small>
        </section>
      ) : !sourceId ? (
        <p className="box">请先核准合成只读账套并授予本公司对账权限。</p>
      ) : view ? (
        <section className="box">
          <header>
            <h3>客户期末余额</h3>
            <small>
              {view.closed ? '封存 ' + view.closed : '未封存 · 预览'} · {view.currency}
            </small>
          </header>
          <p>
            {view.stale ? '来源过期或未同步，暂停计算差额' : '末次完整批次'} · {when(view.recorded)} · 待映射{' '}
            {view.pending} 行
          </p>
          {view.rows.map((r) => (
            <article key={r.key} className="task">
              <strong>{r.name}</strong> {r.reason && <small>{r.reason}</small>}
              <div className="facts">
                {[
                  ['A 业务余额', r.A],
                  ['B 核准总账', r.B],
                  ['C 完整快照', r.C],
                  ['A − B', r.diff1],
                  ['B − C', r.diff2],
                ].map(([k, v]) => (
                  <span key={k}>
                    {k}　<strong>{fmt(v, digits)}</strong>
                  </span>
                ))}
              </div>
            </article>
          ))}
          <details>
            <summary>来源明细 · {view.sourceRows.length} 行</summary>
            {view.sourceRows.map((o, i) => (
              <p key={i}>
                {o.stable} · {o.label} · {o.subject} · {o.department} · {fmt(o.amount, digits)}
              </p>
            ))}
          </details>
          <small>仅接受合成分页样本。缺失项用横线表示。核对结果不会写入业务应收。</small>
        </section>
      ) : (
        <p className="box">仅显示授权操作与待核记录。</p>
      )}
      {board.preview?.length ? (
        <section className="box">
          <h3>集团内部往来 · 预览</h3>
          {board.preview.map((o) => (
            <p key={o.id}>
              {label(row(o.company))} · {o.internal} · {o.ccy} {fmt(o.foreign, +o.precision)} · 已抵销{' '}
              {fmt(o.matched, +o.precision)} · 未达 {fmt(o.left, +o.precision)} · 报告币{' '}
              {o.reportCurrency || board.currency} {fmt(o.report, Number(o.reportDigits || digits))} ·{' '}
              {o.reasons.join('、')}
            </p>
          ))}
        </section>
      ) : null}
      {message && (
        <p className="note" role="status">
          {message}
        </p>
      )}
      {pending ? (
        <p className="note">
          上次请求尚待确认 <button disabled={offline || busy} onClick={lookup}>查询回执</button>
        </p>
      ) : !board.enabled ? (
        <p className="note">已停用，仅可查阅历史。</p>
      ) : (fx || sourceId) && steps.length > 0 ? (
        <section className="box">
          <div className="tools">
            {steps.map(([k, n]) => (
              <button
                className={k === task ? 'main' : ''}
                disabled={busy}
                key={k}
                onClick={() => choose(task === k ? '' : k)}
              >
                {n}
              </button>
            ))}
          </div>
          {active && (
            <form key={task} onSubmit={submit}>
              <h3>{active[1]}</h3>
              <div className="formgrid">
                {active[4] && control('id')}
                {active[3].split(' ').filter(Boolean).map(control)}
                <label>
                  操作说明与核验依据
                  <input name="proof" maxLength={120} required />
                </label>
              </div>
              <button className="main" disabled={!ready || offline || busy}>
                确认{active[1]}
              </button>
            </form>
          )}
        </section>
      ) : null}
      <section className="box">
        <header>
          <h3>操作记录</h3>
          <small>{docs.length} 条</small>
        </header>
        {docs.map((d) => {
          const v = d.data.trade;
          return (
            <details className="task" key={d.id}>
              <summary>{describe(d)}</summary>
              <p>
                {[
                  v.from && when(v.from),
                  v.until && when(v.until),
                  v.provider,
                  v.cutoff && when(v.cutoff),
                  v.deadline && when(v.deadline),
                  v.party && label(row(v.party)),
                  v.wallet && label(row(v.wallet)),
                  v.amount && '本币 ' + fmt(v.amount, digits),
                  v.gain && '债项汇差 ' + fmt(v.gain, digits),
                  v.walletGain && '账户汇差 ' + fmt(v.walletGain, digits),
                  v.delta && '期末变动 ' + fmt(v.delta, digits),
                  d.data.proof,
                  d.data.reason,
                  d.data.signProof,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </p>
            </details>
          );
        })}
      </section>
    </>
  );
}
