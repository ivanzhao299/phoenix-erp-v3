import { FormEvent, useEffect, useState } from 'react';
import { download, request, resolveIntent, Row, Snapshot, useOffline } from './client';
import { pendingRequest, reserveRequest, releaseRequest } from './intent-store';
import { uploadProof } from './evidence';

type Batch = {
  warehouse: string;
  location: string;
  lot: string;
  sku: string;
  qty: string;
  line: number;
  status: string;
  cost_state: string;
  available: number;
  expired: boolean;
  restricted: boolean;
  origin: { name: string; code: string; unit: string; parent?: string; wip?: boolean };
};
type Trade = {
  id: string;
  code: string;
  version: number;
  kind: string;
  stage: string;
  qty: number;
  sku?: string;
  location?: string;
  target?: string;
  day: string;
  production?: string;
  file?: string;
  amount?: string;
  remaining?: number;
  good?: string;
  wip?: string;
  bookQty?: string;
};
type Board = {
  docs: Trade[];
  inbox: Pick<Trade, 'id' | 'version' | 'code' | 'sku' | 'remaining' | 'target'>[];
  day: string;
  digits: number;
  currency: string;
  totals?: Record<string, string>;
  facts?: {
    doc: string;
    line: number;
    version: number;
    day: string;
    debit: string;
    credit: string;
    amount: string;
  }[];
};
type Ops = {
  docs: { kind: string; stage: string; id: string; code: string; anchor: string }[];
  batches: Batch[];
};
type Job = { task: string; batch?: Batch; doc?: Pick<Trade, 'id' | 'version' | 'code'> };
const titles: Record<string, string> = {
  issue: '发料',
  fieldReceive: '现场签收',
  consume: '确认耗用',
  restore: '退料待检',
  cost: '申请核价',
  approveCost: '核准成本',
  rejectCost: '退回核价',
  work: '包装工单',
  pack: '包装',
  postPack: '核准包装',
  rejectPack: '退回工单',
  count: '实盘',
  approveCount: '核准盘点',
  rejectCount: '退回盘点',
  loss: '盘亏',
  transfer: '申请调拨',
  transferOut: '核准调出',
  rejectTransfer: '退回调拨',
  transferIn: '调入签收',
  PENDING: '待复核',
  POSTED: '已过账',
  APPROVED: '已核准',
  DISPATCHED: '已调出',
  CLOSED: '已收齐',
  VOID: '已作废',
  STOCK: '库存',
  TRANSIT: '在途',
  FIELD: '现场余料',
  CROP: '待分摊',
  LOSS: '盘亏',
  AP: '应付',
  AR: '应收',
  inventory: '存货合计',
};
const transitions: Record<string, string[][]> = {
  't.work.PENDING': [
    ['postPack', 'confirm', 'post'],
    ['rejectPack', 'confirm'],
  ],
  't.cost.PENDING': [
    ['approveCost', 'cost'],
    ['rejectCost', 'cost'],
  ],
  't.count.PENDING': [
    ['approveCount', 'confirm', 'post'],
    ['rejectCount', 'confirm'],
  ],
  't.transfer.PENDING': [
    ['transferOut', 'confirm', 'post'],
    ['rejectTransfer', 'confirm'],
  ],
  't.issue.POSTED': [['fieldReceive', 'consume']],
  't.fieldReceive.POSTED': [
    ['consume', 'consume'],
    ['restore', 'consume', 'post'],
  ],
};
function decimal(value: string, digits: number) {
  const sign = value.startsWith('-') ? '-' : '',
    raw = value.replace(/^-/, '').padStart(digits + 1, '0');
  return sign + (digits ? raw.slice(0, -digits) + '.' + raw.slice(-digits) : raw);
}
export function ValuationDesk({
  snap,
  company,
  report,
}: {
  snap: Snapshot;
  company: string;
  report: (e: unknown) => void;
}) {
  const options = snap.items.filter(
    (i) =>
      i.kind === 'warehouse' && i.active && (!company || i.company === company) && i.rights.includes('read'),
  );
  const [selected, setSelected] = useState('');
  const w = options.find((i) => i.id === selected) || options[0];
  return !w ? (
    <p>当前范围内没有可用仓库。</p>
  ) : (
    <>
      <label>
        办理仓库
        <select value={w.id} onChange={(e) => setSelected(e.target.value)}>
          {options.map((i) => (
            <option key={i.id} value={i.id}>
              {i.data.name} · {i.code}
            </option>
          ))}
        </select>
      </label>
      <Ledger key={w.id} w={w} snap={snap} report={report} />
    </>
  );
}
function Ledger({ w, snap, report }: { w: Row; snap: Snapshot; report: (e: unknown) => void }) {
  const [data, setData] = useState<{ trade: Board; ops: Ops }>(),
    [revision, reload] = useState(0),
    [job, setJob] = useState<Job>(),
    [info, message] = useState(''),
    [busy, setBusy] = useState(false),
    [intent, setIntent] = useState('');
  const offline = useOffline(),
    key = 'pilot-request-' + snap.me.id,
    warehouse = w.id,
    company = w.company;
  const records = snap.items.filter((i) => i.company === company && i.active && i.rights.includes('read'));
  const item = (id?: string) => records.find((i) => i.id === id);
  const name = (id?: string) => item(id)?.data.name || '—';
  const has = (...actions: string[]) => actions.every((a) => w.rights.includes(a));
  useEffect(() => {
    let live = true;
    void Promise.all([
      request<Board>('tradeBoard', { warehouse }),
      request<Ops>('opsBoard', { company }),
      pendingRequest(key),
    ])
      .then(([trade, ops, pending]) => {
        if (live) {
          setData({ trade, ops });
          setIntent(pending);
        }
      })
      .catch((e) => {
        if (live) {
          setData(undefined);
          report(e);
        }
      });
    return () => {
      live = false;
    };
  }, [key, warehouse, company, report, revision]);
  async function resolve() {
    setBusy(true);
    try {
      const r = await resolveIntent(intent);
      message(r.message);
      if (r.resolved) {
        setIntent(await releaseRequest(key, intent));
        setJob(undefined);
        reload((n) => n + 1);
      }
    } catch (e) {
      report(e);
    } finally {
      setBusy(false);
    }
  }
  async function proof(d: Trade) {
    try {
      const f = await request('file', { id: d.file, document: d.id });
      download(
        new Blob([Uint8Array.from(atob(f.bytes), (v) => v.charCodeAt(0))], { type: f.mime }),
        d.code + '.' + f.mime.split('/')[1],
      );
    } catch (e) {
      report(e);
    }
  }
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!job || busy || intent || offline) return;
    const form = new FormData(e.currentTarget),
      id = crypto.randomUUID(),
      { task, batch, doc } = job;
    let sent = false,
      owned = false;
    setBusy(true);
    message('');
    try {
      const pending = await reserveRequest(key, id);
      setIntent(pending);
      if (pending !== id) throw Error('存在待确认请求，请先查询回执');
      owned = true;
      const action: Record<string, unknown> = {
        key: id,
        op: 'trade',
        task,
        warehouse,
        lot: batch?.lot,
        location: batch?.location,
        id: doc?.id,
        version: doc?.version,
      };
      for (const k of ['proof', 'flock', 'production', 'external', 'sku', 'target', 'kg', 'qty', 'loss'])
        if (form.has(k)) action[k] = ['qty', 'loss'].includes(k) ? Number(form.get(k)) : form.get(k);
      if (form.has('zero')) action.zero = true;
      const file = form.get('file');
      if (file instanceof File && file.size)
        action.file = await uploadProof(file, snap.me.id, task, company, batch?.location || warehouse);
      sent = true;
      const res = await request('ops', action);
      setIntent(await releaseRequest(key, id));
      setJob(undefined);
      message(res.code + ' · ' + (titles[res.stage] || res.stage));
      reload((n) => n + 1);
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (owned && (!sent || (status && status >= 400 && status < 500)))
        setIntent(await releaseRequest(key, id).catch(() => id));
      message(error instanceof Error ? error.message : '请查询回执');
      if (status === 401) report(error);
    } finally {
      setBusy(false);
    }
  }
  if (!data) return <p>正在读取库存与账簿…</p>;
  const { ops, trade } = data;
  const task = job?.task;
  const choices = (kind: string) => records.filter((i) => i.kind === kind);
  const batches = ops.batches.filter(
    (b) =>
      b.warehouse === warehouse &&
      b.cost_state === 'CONFIRMED' &&
      (b.available > 0 || (b.status === 'QUARANTINE' && b.origin.wip && !b.expired && !b.restricted)),
  );
  const option = (i: Row) => (
    <option key={i.id} value={i.id}>
      {i.data.name} · {i.code}
    </option>
  );
  const start = (j: Job) => (
    <button
      key={j.task}
      disabled={!!intent || busy || offline}
      onClick={() => {
        message('');
        setJob(j);
      }}
    >
      {titles[j.task]}
    </button>
  );
  const money = (v: string) => decimal(v, trade.digits) + ' ' + trade.currency;
  return (
    <>
      <header>
        <h3>库存作业 · {trade.day}</h3>
        <button
          disabled={busy || offline}
          onClick={() => {
            setJob(undefined);
            reload((n) => n + 1);
          }}
        >
          刷新
        </button>
      </header>
      {offline && <p role="alert">网络已断开，已暂停提交</p>}
      {intent && (
        <p>
          待确认请求{' '}
          <button disabled={busy || offline} onClick={resolve}>
            查询回执
          </button>
        </p>
      )}
      {info && <p role="status">{info}</p>}
      {trade.totals && (
        <section>
          <h3>公司账簿 · {trade.currency}</h3>
          <div className="line">
            {['STOCK', 'TRANSIT', 'FIELD', 'CROP', 'LOSS', 'inventory'].map((k) => (
              <div key={k}>
                <small>{titles[k]}</small>
                <strong>{decimal(trade.totals![k], trade.digits)}</strong>
              </div>
            ))}
          </div>
          <details>
            <summary>会计分录 · {trade.facts?.length || 0} 笔</summary>
            {trade.facts?.map((f) => (
              <p key={f.doc + ':' + f.version + ':' + f.line}>
                {f.day}　借 {titles[f.debit] || f.debit}　贷 {titles[f.credit] || f.credit}　{money(f.amount)}
                <small>
                  {trade.docs.find((d) => d.id === f.doc)?.code || f.doc} · 第 {f.line} 行
                </small>
              </p>
            ))}
          </details>
        </section>
      )}
      {job && task && (
        <form key={task + (job.batch?.lot || job.doc?.id || '')} onSubmit={submit}>
          <h3>
            {titles[task]}　{job.doc?.code || job.batch?.origin.code}
          </h3>
          {['cost', 'issue'].includes(task) && (
            <label>
              鸡群
              <select name="flock" required defaultValue="">
                <option value="">请选择鸡群</option>
                {ops.docs
                  .filter(
                    (d) =>
                      d.kind === 'flock' &&
                      (task === 'issue'
                        ? d.stage === 'ACTIVE'
                        : ['ACTIVE', 'CLEAN', 'CLOSED'].includes(d.stage)),
                  )
                  .map((d) => (
                    <option key={d.id} value={d.id}>
                      {name(d.anchor)} · {d.code}
                    </option>
                  ))}
              </select>
            </label>
          )}
          {task === 'cost' && (
            <>
              <label>
                生产日
                <input name="production" type="date" required />
              </label>
              <label>
                <input type="checkbox" name="zero" />
                已核实当日零成本并附依据
              </label>
            </>
          )}
          {task === 'pack' && (
            <>
              <label>
                目标成品
                <select name="sku" required defaultValue="">
                  <option value="">请选择同源成品</option>
                  {choices('sku')
                    .filter(
                      (i) => i.data.use === '包装成品' && i.data.source === item(job.batch?.sku)?.data.source,
                    )
                    .map(option)}
                </select>
              </label>
              <label>
                投入（枚）
                <input name="qty" type="number" min={1} max={Number(job.batch?.qty)} required />
              </label>
              <label>
                损耗（枚）
                <input name="loss" type="number" min={0} defaultValue={0} required />
              </label>
            </>
          )}
          {['transfer', 'pack'].includes(task) && (
            <label>
              目标库位
              <select name="target" required defaultValue="">
                <option value="">请选择库位</option>
                {choices('location')
                  .filter((i) => {
                    const z = item(i.data.zone);
                    return (
                      z &&
                      item(z.data.warehouse) &&
                      (task === 'pack'
                        ? z.data.purpose === '成品' && z.data.warehouse === warehouse
                        : z.data.purpose === '原料' && z.data.warehouse !== warehouse)
                    );
                  })
                  .map((i) => (
                    <option key={i.id} value={i.id}>
                      {name(item(i.data.zone)?.data.warehouse)} · {i.data.name} · {i.code}
                    </option>
                  ))}
              </select>
            </label>
          )}
          {['transferIn', 'pack'].includes(task) && (
            <label>
              {task === 'pack' ? '包装工单号' : '签收凭据号'}
              <input name="external" required />
            </label>
          )}
          {['count', 'issue', 'transfer', 'transferIn', 'fieldReceive', 'consume', 'restore'].includes(
            task,
          ) && (
            <label>
              {task === 'count' ? '实盘数量' : '办理数量'}（kg）
              <input name="kg" inputMode="decimal" required placeholder="最多三位小数" />
            </label>
          )}
          <label>
            依据
            <input name="proof" required />
          </label>
          {['cost', 'count'].includes(task) && (
            <label>
              凭据附件
              <input name="file" type="file" accept="image/jpeg,image/png" required />
            </label>
          )}
          <footer>
            <button type="button" disabled={busy} onClick={() => setJob(undefined)}>
              取消
            </button>
            <button className="main" disabled={busy || offline || !!intent}>
              提交{titles[task]}
            </button>
          </footer>
        </form>
      )}
      <section>
        <header>
          <h3>可办理批次</h3>
          {has('cost', 'attachment') && start({ task: 'cost' })}
        </header>
        {!batches.length && <p>当前仓库暂无已核价的可用批次。</p>}
        {batches.map((b) => (
          <div className="line" key={[b.lot, b.location, b.status].join(':')}>
            <span>
              {b.origin.name} · {b.qty} {b.origin.unit}
              <small>
                {b.origin.code} / {b.line}　{name(b.location)}　{b.origin.wip ? '在制' : '已计价'}
              </small>
            </span>
            {b.origin.unit === '枚' &&
              (!b.origin.parent || b.origin.wip) &&
              has('packaging') &&
              start({ task: 'pack', batch: b })}
            {b.origin.unit === 'g' && (
              <>
                {has('post') && start({ task: 'issue', batch: b })}
                {has('stock') && start({ task: 'count', batch: b })}
                {has('dispatch') && start({ task: 'transfer', batch: b })}
              </>
            )}
          </div>
        ))}
      </section>
      {trade.inbox.length > 0 && (
        <section>
          <h3>调入待签收</h3>
          {trade.inbox.map((d) => (
            <div className="line" key={d.id}>
              {d.code}　{name(d.sku)}　{name(d.target)}　剩余 {d.remaining} g{' '}
              {has('receive', 'post') && start({ task: 'transferIn', doc: d })}
            </div>
          ))}
        </section>
      )}
      <section>
        <h3>业务单据 · {trade.docs.length}</h3>
        {trade.docs.map((d) => (
          <div className="line" key={d.id}>
            <span>
              {titles[d.kind.slice(2)]} · {d.code}　{titles[d.stage] || d.stage}
              <small>
                {d.production || d.day}　{d.sku && name(d.sku)}　{d.qty}{' '}
                {['t.work', 't.pack', 't.cost'].includes(d.kind) ? '枚' : 'g'}　
                {d.amount !== undefined && money(d.amount)}
                {d.bookQty && ' · 账面 ' + d.bookQty + ' g'}
                {d.good && ' · 良品 ' + d.good + ' 枚，含在制 ' + d.wip + ' 枚'}
              </small>
            </span>
            {d.file && <button onClick={() => proof(d)}>查看凭据</button>}
            {(transitions[d.kind + '.' + d.stage] || []).map(
              ([action, ...rights]) => has(...rights) && start({ task: action, doc: d }),
            )}
          </div>
        ))}
      </section>
    </>
  );
}
