'use client';
import { useCommandIntent } from './use-command-intent';
import { FormEvent, useEffect, useState } from 'react';
import { Fields, resolveIntent, request, useOffline, Row, Snapshot, title } from './client';
import { upload } from './extensions';
type Props = { snap: Snapshot; company: string; tab: string; report: (error: unknown) => void };
type DocumentRow = {
  id: string;
  version: number;
  kind: string;
  code: string;
  stage: string;
  replaced?: boolean;
  data: { day?: string; trade: Fields; equity?: Fields[]; digest?: string };
};
type Position = Fields & { unassigned: string | null };
type Summary = {
  zone: string;
  formula: string;
  period: string;
  end: string;
  flow: Fields;
  closing: Fields;
  retail: Fields;
  activity: Fields[];
  aging: Fields[];
  rows: Fields[];
  positions?: Position[];
  opening?: Position[];
  principal?: string;
  movements?: { code: string; day: string; version: number; lines: Fields[] }[];
  inventoryDays?: {
    code: string;
    day: string;
    warehouse: string;
    digest: string;
    byUnit: Record<string, number>;
  }[];
  production?: Fields[];
};
type Edition = { issuedAt: string; code: string; signature: string; replaced: boolean; report: Summary };
type Board = {
  enabled: boolean;
  refreshedAt?: string;
  day: string;
  currency: string;
  digits: number;
  asOf?: string;
  full?: boolean;
  openAccounts?: string[];
  docs: DocumentRow[];
  positions?: Position[];
  period?: string;
  issued?: string;
  seal?: string;
  preview?: Summary;
  digest?: string;
  daily?: {
    day: string;
    station: string;
    qty: number | null;
    received: number | null;
    gap: number | null;
    production: Fields[];
    totals: Fields;
    seal: string;
    batches: Fields[];
  };
};
type Step = [string, string, string, string, string?, string?];
const job = 'holder project shareClass resolution ',
  plan = job + 'points pledge effective ';
const work: Step[] = [
  ['capPlan', '认缴登记', 'capital', plan + 'due file'],
  ['capTransfer', '份额转让', 'capital', plan + 'recipient paid file'],
  ['capReduce', '减资', 'capital', plan + 'file'],
  ['capDeposit', '实缴到账', 'capital', 'holder account amount external lines file'],
  ['capAllocate', '更正分配', 'capital', 'id lines file', 'capDeposit', 'POSTED'],
  ['capFreeze', '冻结本金', 'capital', job + 'amount file'],
  ['capRelease', '解除冻结', 'capital', job + 'amount file'],
  ['capMandate', '减资退付限额', 'capital', 'id ' + job + 'account amount file', 'capDeposit', 'POSTED'],
  ['capReturn', '退资申请', 'capital', 'id amount file', 'capMandate', 'POSTED'],
  ['capApprove', '核准申请', 'capitalReview', 'id', '*', 'PENDING'],
  ['capReject', '退回申请', 'capitalReview', 'id', '*', 'PENDING'],
  ['capPayout', '登记成功回执', 'capitalPay', 'id external file', 'capReturn', 'APPROVED'],
  ['capUnknown', '标记结果未知', 'capitalPay', 'id external file', 'capReturn', 'APPROVED'],
  ['verify', '核实原回执成功', 'capitalPay', 'id external file', 'capReturn', 'UNKNOWN'],
  ['capFailed', '核实未支付', 'capitalReview', 'id external file', 'capReturn', 'UNKNOWN'],
];
const names: Fields = {
  id: '待处理原单',
  holder: '股东主体',
  recipient: '受让股东',
  project: '权益项目',
  shareClass: '权益类别',
  account: '资金账户',
  resolution: '批准文件编号',
  points: '份额（百分点）',
  pledge: '认缴义务',
  paid: '承接本金',
  amount: '金额',
  due: '履约期限',
  effective: '生效日',
  file: '上传依据',
  external: '银行回执编号',
  lineProject: '分配项目',
  lineClass: '分配类别',
  lineAmount: '分配金额',
};
const states: Fields = {
  ...title,
  POSTED: '已核准',
  PENDING: '待核准',
  APPROVED: '待执行',
  PAID: '已退付',
  UNKNOWN: '待查原回执',
  FAILED: '已确认失败',
  ISSUED: '已签发',
  VOID: '已退回',
};
const kinds: Fields = {
  holder: 'shareholder',
  recipient: 'shareholder',
  account: 'cash',
  project: 'project',
  shareClass: 'shareClass',
  lineProject: 'project',
  lineClass: 'shareClass',
};
function format(n: string | undefined | null, d: number) {
  if (n == null) return '—';
  const s = n.replace(/^-/, '').padStart(d + 1, '0');
  return (n.startsWith('-') ? '-' : '') + (d ? s.slice(0, -d) + '.' + s.slice(-d) : s);
}
const percent = (n: string) => format(n, 6).replace(/\.?0+$/, '') + '%';
const label = (i?: Row) => i?.data.name || i?.code || '—';
export function PortfolioDesk(props: Props) {
  const { snap, tab, company } = props,
    capital = tab === 'capitalDesk';
  const roots = snap.items.filter(
    (r) =>
      r.kind === 'warehouse' &&
      r.active &&
      (!company || r.company === company) &&
      r.rights.includes(capital ? 'capitalView' : 'bi'),
  );
  const [chosen, choose] = useState(''),
    [statement, mode] = useState(false);
  const w = roots.find((r) => r.id === chosen) || roots[0];
  if (!w) return <p className="box">暂无授权仓库</p>;
  return (
    <div className="pilot extension">
      <div className="tools">
        <label>
          公司与作业仓
          <select value={w.id} onChange={(e) => choose(e.target.value)}>
            {roots.map((i) => (
              <option key={i.id} value={i.id}>
                {label(snap.items.find((r) => r.id === i.company))} · {label(i)}
              </option>
            ))}
          </select>
        </label>
        {capital && (
          <button onClick={() => mode(!statement)}>{statement ? '返回权益台账' : '按月核对与签发'}</button>
        )}
      </div>
      <Desk
        key={w.id + String(statement)}
        {...props}
        w={w}
        moduleId={capital ? '35' : '37'}
        reporting={!capital || statement}
      />
    </div>
  );
}
function Desk({
  snap,
  w,
  report,
  moduleId,
  reporting,
}: Props & { w: Row; moduleId: string; reporting: boolean }) {
  const [board, set] = useState<Board>(),
    [edition, show] = useState<Edition>(),
    [task, select] = useState(''),
    [busy, lock] = useState(false),
    [note, say] = useState(''),
    [revision, refresh] = useState(0),
    [period, month] = useState(''),
    [asOf, day] = useState(''),
    [lines, count] = useState(1),
    [search, find] = useState('');
  const warehouse = w.id,
    company = w.company,
    cap = moduleId === '35',
    sign = cap ? 'capitalSign' : 'biSign',
    key = 'r3-' + moduleId + '-' + snap.me.id + '-' + warehouse;
  const { ready, pending, clear, send: submitCommand } = useCommandIntent(key, report);
  const offline = useOffline();
  useEffect(() => {
    let live = true;
    request<Board>('extensionBoard', { warehouse, module: moduleId, report: reporting, period, asOf })
      .then((o) => {
        if (live) {
          set(o);
        }
      })
      .catch((e) => {
        if (live) {
          set(undefined);
          report(e);
        }
      });
    return () => {
      live = false;
    };
  }, [warehouse, moduleId, reporting, period, asOf, key, revision, report, snap]);
  const reload = () => {
    set(undefined);
    show(undefined);
    select('');
    refresh((n) => n + 1);
  };
  const labelId = (id: string) => label(snap.items.find((i) => i.id === id));
  const money = (n: string | null | undefined) => format(n, board?.digits || 0);
  const docs = board?.docs || [];
  const steps: Step[] = reporting
    ? [
        ['prepareReport', '提请签发', sign, ''],
        ['issueReport', '复核签发', sign, 'id', 'edition', 'PENDING'],
        ['rejectReport', '退回重算', sign, 'id', 'edition', 'PENDING'],
      ]
    : work;
  const allowed = steps.filter(
    (s) => w.rights.includes(s[2]) && (!reporting || (!!board?.seal && !board.issued)),
  );
  const active = allowed.find((s) => s[0] === task);
  const describe = (d: DocumentRow) =>
    [
      d.code,
      work.find((s) => d.kind === 't.' + s[0])?.[1] || '月表',
      d.replaced ? '已替代' : states[d.stage] || d.stage,
      d.data.day,
      d.data.trade.holder && labelId(d.data.trade.holder),
      d.data.trade.amount && money(d.data.trade.amount),
      d.data.trade.resolution,
      d.data.trade.attempt,
    ]
      .filter(Boolean)
      .join(' · ');
  function control(f: string) {
    const choices =
      f === 'id'
        ? docs
            .filter(
              (d) =>
                !d.replaced &&
                (active?.[4] === '*' || d.kind === 't.' + active?.[4]) &&
                d.stage === active?.[5],
            )
            .map((d) => [d.id, describe(d)])
        : kinds[f]
          ? snap.items
              .filter(
                (r) =>
                  r.active &&
                  r.company === company &&
                  r.kind === kinds[f] &&
                  (f !== 'account' || board?.openAccounts?.includes(r.id)),
              )
              .map((r) => [r.id, label(r) + ' · ' + r.code])
          : null;
    return (
      <label key={f}>
        {f === 'holder' && task === 'capDeposit' ? '实际付款股东' : names[f]}
        {choices ? (
          <select name={f} required defaultValue="">
            <option value="">请选择</option>
            {choices.map(([id, n]) => (
              <option key={id} value={id}>
                {n}
              </option>
            ))}
          </select>
        ) : (
          <input
            name={f}
            required
            type={f === 'file' ? 'file' : ['effective', 'due'].includes(f) ? 'date' : 'text'}
            defaultValue={f === 'effective' ? board?.day : undefined}
            inputMode={
              ['amount', 'lineAmount', 'points', 'pledge', 'paid'].includes(f) ? 'decimal' : undefined
            }
            accept={f === 'file' ? 'image/png,image/jpeg,application/pdf' : undefined}
          />
        )}
      </label>
    );
  }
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
    if (!ready || !navigator.onLine || !active || !board?.enabled || busy || pending) return;
    const fd = new FormData(e.currentTarget);
    lock(true);
    try {
      const r = await submitCommand(async () => {
        const input: Record<string, unknown> = {
          proof: fd.get('proof'),
          period: board.period,
          digest: board.digest,
          report: reporting,
          task: task === 'verify' ? 'capPayout' : task,
          verified: task === 'verify',
        };
        for (const k of active[3].split(' ').filter(Boolean)) {
          const v = fd.get(k);
          if (k === 'lines')
            input.lines = fd.getAll('lineProject').map((project, i) => ({
              project,
              shareClass: fd.getAll('lineClass')[i],
              amount: fd.getAll('lineAmount')[i],
            }));
          else if (v instanceof File) input.file = await upload(company, v);
          else input[k] = v;
        }
        const origin = docs.find((o) => o.id === input.id);
        if (origin) input.version = origin.version;
        return { op: 'extension', module: moduleId, warehouse, ...input };
      });
      say('回执 ' + r.code + ' · ' + (states[r.stage] || r.stage));
      reload();
    } catch (e) {
      report(e);
    } finally {
      lock(false);
    }
  }
  async function open(id: string, download = false) {
    try {
      const r = await request<Edition>('extensionBoard', {
        module: moduleId,
        report: true,
        warehouse,
        period: board?.period,
        edition: id,
        download,
      });
      if (!download) {
        show(r);
        return;
      }
      const url = URL.createObjectURL(new Blob([JSON.stringify(r, null, 2)], { type: 'application/json' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = r.code + '.json';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) {
      show(undefined);
      report(e);
    }
  }
  if (!board)
    return (
      <div className="box">
        <p>正在核对数据与访问范围</p>
        <button
          onClick={() => {
            month('');
            day('');
            reload();
          }}
        >
          重新读取本期
        </button>
      </div>
    );
  const summary = edition?.report || board.preview,
    positions = summary?.positions || board.positions || [],
    daily = board.daily;
  const rows =
    summary?.rows?.filter((r) =>
      [
        r.code,
        r.day,
        labelId(r.party),
        labelId(r.project),
        labelId(r.warehouse),
        labelId(r.account),
        r.debit,
        r.credit,
      ]
        .join(' ')
        .includes(search.trim()),
    ) || [];
  const totals =
    summary && !cap
      ? [
          ['签收净收入', summary.flow.SALES],
          ['净成本', summary.flow.COGS],
          ['毛利', summary.flow.gross],
          ['经营结果', summary.flow.operating],
          ['期末资金', summary.closing.CASH],
          ['应收', summary.closing.AR],
          ['应付', summary.closing.AP],
          ['存货金额', summary.closing.inventory],
        ]
      : [];
  return (
    <>
      {offline && <p role="alert" className="bad">网络已断开，已暂停提交。恢复后请先核对回执。</p>}
      <div className="tools">
        {reporting && (
          <label>
            会计期间
            <input
              type="month"
              value={board.period}
              max={board.day.slice(0, 7)}
              disabled={busy}
              onChange={(e) => {
                month(e.target.value);
                day('');
                reload();
              }}
            />
          </label>
        )}
        {(!reporting || (!cap && !edition)) && (
          <label>
            {cap ? '权益生效日' : '库存与生产查询日'}
            <input
              type="date"
              value={board.asOf || daily?.day || ''}
              min={cap ? undefined : board.period + '-01'}
              max={cap ? undefined : summary?.end}
              disabled={busy}
              onChange={(e) => {
                day(e.target.value);
                reload();
              }}
            />
          </label>
        )}
        <button disabled={busy} onClick={reload}>
          刷新预览
        </button>
        <small>
          {board.currency} · {board.enabled ? '隔离演练' : '停用 · 历史查询'}
        </small>
      </div>
      {note && <p role="status">{note}</p>}
      {pending && (
        <button onClick={lookup} disabled={offline || busy}>
          核对未确认回执
        </button>
      )}
      {summary && (
        <section className="box">
          <header>
            <h3>
              {edition
                ? (edition.replaced ? '已替代版' : '签发版') + ' · ' + edition.code
                : '预览 · ' + (board.seal ? '已封存 ' + board.seal : '期间未封存')}
            </h3>
            <small>
              截止 {summary.end} · {summary.zone} · {summary.formula}
            </small>
          </header>
          <small>
            内容摘要 {(edition?.signature || board.digest)?.slice(0, 20)} ·{' '}
            {cap ? '权益按生效日，实缴按回执' : '净收入已含门店，资本流单列。生产与库存日明细仅供查询。'}
          </small>
          <p>{edition ? '签发于 ' + edition.issuedAt : '刷新于 ' + board.refreshedAt}</p>
          {cap ? (
            <details>
              <summary>期初持仓与期间变动 · 期末净本金 {money(summary.principal)}</summary>
              {summary.opening?.map((p, i) => (
                <p key={i}>
                  {p.code} · {labelId(p.project)} · {labelId(p.shareClass)}　期初 {percent(p.points)} · 实缴{' '}
                  {money(p.paid)}
                </p>
              ))}
              {summary.movements?.map((m) => (
                <p key={m.code}>
                  {m.day} {m.code} v{m.version}　
                  {m.lines
                    .map(
                      (l) =>
                        labelId(l.holder) +
                        ' / ' +
                        labelId(l.project) +
                        ' 份额 ' +
                        percent(l.points) +
                        ' 实缴 ' +
                        money(l.paid) +
                        ' 退回 ' +
                        money(l.returned),
                    )
                    .join('，')}
                </p>
              ))}
            </details>
          ) : (
            <details>
              <summary>期间日报与库存封存依据</summary>
              {summary.production?.map((p) => (
                <p key={p.code}>
                  {p.day} · {p.code} v{p.version} · {labelId(p.house)} · 正常 {p.normal} 枚
                </p>
              ))}
              {summary.inventoryDays?.map((p) => (
                <p key={p.code}>
                  {p.day} · {labelId(p.warehouse)} · {p.code} ·{' '}
                  {Object.entries(p.byUnit)
                    .map(([u, n]) => n + u)
                    .join('，')}{' '}
                  · 摘要 {p.digest.slice(0, 16)}
                </p>
              ))}
            </details>
          )}
          {edition && <button onClick={() => show(undefined)}>退出历史查看</button>}
        </section>
      )}
      {cap ? (
        <section className="box">
          <header>
            <h3>项目权益</h3>
            <small>{reporting || board.full ? '公司范围' : '仅授权持仓 · 隐藏跨范围原单和未分配份额'}</small>
          </header>
          {!positions.length && <p>所选日期暂无可见持仓</p>}
          {positions.map((p) => (
            <article key={p.holder + p.project + p.shareClass}>
              <b>
                {p.label} · {p.code}
              </b>
              　{labelId(p.project)} / {labelId(p.shareClass)}
              <div className="facts">
                <span>份额 {percent(p.points)}</span>
                {p.unassigned != null && <span>未分配 {percent(p.unassigned)}</span>}
                <span>认缴 {money(p.pledge)}</span>
                <span>实缴 {money(p.paid)}</span>
                <span>未履行 {money(p.remaining)}</span>
                <span>已退 {money(p.returned)}</span>
                <span>冻结 {money(p.frozen)}</span>
                <span>在途 {money(p.held)}</span>
                <span>本金可退 {money(p.refundable)}（另受决议限额及账户余额约束）</span>
              </div>
            </article>
          ))}
        </section>
      ) : (
        summary && (
          <>
            <div className="metrics">
              {totals.map(([k, n]) => (
                <div key={k} className="box">
                  <span>{k}</span>
                  <strong>{money(n)}</strong>
                </div>
              ))}
            </div>
            <div className="facts">
              <span>门店净收入 {money(summary.retail.sales)}</span>
              <span>费用 {money(summary.flow.EXPENSE)}</span>
              <span>损耗 {money(summary.flow.LOSS)}</span>
              <span>已实现汇差 {money(summary.flow.FX)}</span>
              <span>重估 {money(summary.flow.REVAL)}</span>
              <span>资本净流入 {money(summary.flow.CAPITAL)}</span>
            </div>
            <details className="box">
              <summary>逐日经营与往来账龄</summary>
              {summary.activity.map((r) => (
                <p key={r.day}>
                  {r.day}　收入 {money(r.sales)}　成本 {money(r.cost)}　毛利 {money(r.gross)}
                </p>
              ))}
              {summary.aging.map((r, i) => (
                <p key={i}>
                  {r.book === 'AR' ? '应收' : '应付'} · {r.code} · {labelId(r.party)}　{money(r.amount)}　
                  {r.due}　{r.band}
                </p>
              ))}
            </details>
            <details className="box">
              <summary>分录与原单</summary>
              <label>
                按原单或往来对象筛选
                <input type="search" value={search} onChange={(e) => find(e.target.value)} />
              </label>
              {!rows.length && <p>未匹配到分录</p>}
              {rows.map((r) => (
                <p key={r.doc + '-' + r.line + '-' + r.version}>
                  {r.day}　{r.code} · v{r.version} 第 {r.line} 行　{labelId(r.warehouse)}　
                  {labelId(r.project)}　{labelId(r.party)}　{labelId(r.account)}　借 {r.debit}　贷 {r.credit}
                  　{money(r.amount)}
                </p>
              ))}
            </details>
            {!edition && daily && (
              <section className="box">
                <h3>生产日与库存日追踪</h3>
                <p>
                  {labelId(daily.station)} · 当日已确认产量 {daily.qty ?? '暂无确认行'} · 该批截至查询时已交接{' '}
                  {daily.received ?? '—'} · 差额 {daily.gap ?? '—'}
                </p>
                {daily.production.map((r) => (
                  <p key={r.report}>
                    {r.report} · {labelId(r.house)} · {labelId(r.sku)} · {r.qty} 枚，交接差 {r.gap} 枚
                  </p>
                ))}
                <small>
                  {label(w)} · 库存日 {daily.day} · {daily.seal || '尚未日结'}
                </small>
                <div className="facts">
                  {Object.entries(daily.totals).map(([k, v]) => (
                    <span key={k}>
                      {k}　{v}
                    </span>
                  ))}
                </div>
                <details>
                  <summary>期末批次与库位</summary>
                  {daily.batches.map((r, i) => (
                    <p key={i}>
                      {labelId(r.sku)} · {labelId(r.location)} · {r.status} · {r.quantity} {r.unit} · 到期{' '}
                      {r.expires} · {r.lot} · 流水 {r.last}
                    </p>
                  ))}
                </details>
              </section>
            )}
          </>
        )
      )}
      {!edition && board.enabled && allowed.length > 0 && (
        <section className="box">
          <h3>{reporting ? '签发管理' : '业务办理'}</h3>
          <div className="tools">
            {allowed.map((s) => (
              <button
                key={s[0]}
                disabled={busy || !!pending}
                aria-pressed={task === s[0]}
                onClick={() => {
                  select(s[0]);
                  count(1);
                }}
              >
                {s[1]}
              </button>
            ))}
          </div>
          {active && (
            <form key={task} onSubmit={submit}>
              <div className="formgrid">
                {active[3]
                  .split(' ')
                  .filter((f) => f && f !== 'lines')
                  .map(control)}
              </div>
              {active[3].includes('lines') && (
                <>
                  <p>逐行分配，同项目同类请合并。合计须等于到账金额。</p>
                  {Array.from({ length: lines }, (_, i) => (
                    <div key={i} className="formgrid">
                      {['lineProject', 'lineClass', 'lineAmount'].map(control)}
                    </div>
                  ))}
                  <button type="button" disabled={lines >= 50} onClick={() => count(lines + 1)}>
                    增加分配行
                  </button>
                  {lines > 1 && (
                    <button type="button" onClick={() => count(lines - 1)}>
                      移去末行
                    </button>
                  )}
                </>
              )}
              <label>
                操作说明与核验依据
                <textarea required name="proof" />
              </label>
              <button disabled={!ready || offline || busy || !!pending} className="primary">
                确认{active[1]}
              </button>
            </form>
          )}
        </section>
      )}
      <section className="box">
        <h3>{reporting ? '签发记录' : '作业仓单据'}</h3>
        {!docs.length && <p>暂无记录</p>}
        {docs.map((d) => (
          <details key={d.id} className="task">
            <summary>{describe(d)}</summary>
            <p>
              版本 {d.version}　{d.data.trade.resolution}　{d.data.trade.external}　{d.data.digest}{' '}
              {d.data.trade.due && '履约期限 ' + d.data.trade.due}
            </p>
            {d.data.equity?.map((l, i) => (
              <p key={i}>
                {labelId(l.holder)} · {labelId(l.project)} · {labelId(l.shareClass)}　份额变动{' '}
                {percent(l.points)}　认缴 {money(l.pledge)}　实缴 {money(l.paid)}　退回 {money(l.returned)}
                　冻结 {money(l.frozen)}
              </p>
            ))}
            {d.stage === 'ISSUED' && (
              <>
                <button onClick={() => open(d.id)}>查看签发版</button>
                {board.enabled && w.rights.includes('biExport') && (
                  <button onClick={() => open(d.id, true)}>下载签发版 JSON</button>
                )}
              </>
            )}
          </details>
        ))}
      </section>
    </>
  );
}
