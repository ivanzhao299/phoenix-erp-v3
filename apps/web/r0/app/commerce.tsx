import { FormEvent, useEffect, useState } from 'react';
import { download, request, resolveIntent, Row, Snapshot, useOffline } from './client';
import { pendingRequest, reserveRequest, releaseRequest } from './intent-store';
import { uploadProof } from './evidence';

export type Document = {
  id: string;
  code: string;
  version: number;
  kind: string;
  stage: string;
  qty: number;
  account?: string;
  balance?: string;
  period?: string;
  cash?: string;
  inventory?: string;
  ar?: string;
  ap?: string;
  book?: string;
  open?: string;
  available?: string;
  tickets?: { id: string; code: string; notice: string; qty: number }[];
  allocations?: { debt: string; amount: string; project?: string }[];
  remaining?: number;
  adjustment?: string;
  day: string;
  sku?: string;
  party?: string;
  project?: string;
  location?: string;
  ref?: string;
  production?: string;
  accepted?: string;
  expected?: string;
  extra?: string;
  file?: string;
  exception?: string;
  external?: string;
  pieces?: string;
  price?: string;
  amount?: string;
  gross?: string;
  tax?: string;
  freight?: string;
  due?: string;
  ratio?: string;
  quantity?: string;
  unit?: string;
  driver?: string;
  vehicle?: string;
};
type Batch = {
  lot: string;
  location: string;
  warehouse: string;
  sku: string;
  saleable: number;
  expires: string;
  origin: { code: string };
};
type Board = { currency: string; digits: number; day: string } & Record<string, Document[]>;
type Field = {
  key: string;
  label: string;
  type?: 'file' | 'date' | 'decimal' | 'integer';
  options?: { value: string; label: string }[];
};
export type Context = {
  choices: (kind: string) => Row[];
  item: (id?: string) => Row | undefined;
  name: (id?: string) => string;
  w: Row;
  batches: Batch[];
  docs: Document[];
  recallLots: Document[];
  day: string;
};
export type Config = {
  collection: string;
  unit: string;
  create: string;
  secondary?: string;
  title: Record<string, string>;
  form: (task: string, x: Context, d?: Document) => Field[];
  actions: (x: Context, d: Document) => string[];
  rights: Record<string, string[]>;
  describe: (d: Document, x: Context, money: (s: string) => string) => string[];
};
const status: Record<string, string> = {
  SEALED: '已封存',
  REOPENED: '已反结',
  PENDING: '待复核',
  APPROVED: '已核准',
  POSTED: '已过账',
  CUSTODY: '待检保管',
  CHECKED: '待验收',
  VOID: '已作废',
  DISPATCHED: '已发运',
};
export const input = (key: string, label: string, type?: Field['type']): Field => ({ key, label, type });
export function select(key: string, label: string, rows: Row[], format?: (r: Row) => string): Field {
  return {
    key,
    label,
    options: rows.map((i) => ({ value: i.id, label: format ? format(i) : i.data.name + ' · ' + i.code })),
  };
}
type Props = {
  showHistory?: (r: Row) => void;
  snap: Snapshot;
  company: string;
  report: (e: unknown) => void;
  config: Config;
};
export function CommerceDesk(props: Props) {
  const { snap, company, config } = props;
  const [selected, setSelected] = useState('');
  const options = snap.items.filter(
    (i) =>
      i.active &&
      i.kind === 'warehouse' &&
      (!company || i.company === company) &&
      i.rights.includes('read') &&
      Object.values(config.rights).some((set) => set.every((a) => i.rights.includes(a))),
  );
  const w = options.find((i) => i.id === selected) || options[0];
  if (!w) return <p>当前范围没有已授权的办理仓库。</p>;
  return (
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
      <Desk key={snap.me.id + w.id} {...props} w={w} />
    </>
  );
}
function Desk({ snap, w, report, config, showHistory }: { w: Row } & Props) {
  const [state, setState] = useState<{ board: Board; batches: Batch[]; pending: string }>(),
    [version, refresh] = useState(0),
    [busy, working] = useState(false),
    [message, notify] = useState(''),
    [job, edit] = useState<{ task: string; doc?: Document }>();
  const key = 'pilot-request-' + snap.me.id,
    offline = useOffline();
  const reload = () => {
    edit(undefined);
    refresh((v) => v + 1);
  };
  useEffect(() => {
    let live = true;
    void Promise.all([
      request<Board>('tradeBoard', { warehouse: w.id }),
      request<{ batches: Batch[] }>('opsBoard', { company: w.company }),
      pendingRequest(key),
    ])
      .then(([board, ops, pending]) => {
        if (live)
          setState({
            board,
            batches: ops.batches.filter((b) => b.warehouse === w.id && b.saleable > 0),
            pending,
          });
      })
      .catch((e) => {
        if (live) {
          setState(undefined);
          report(e);
        }
      });
    return () => {
      live = false;
    };
  }, [key, report, w.id, w.company, version]);
  const items = snap.items.filter((i) => i.company === w.company && i.active && i.rights.includes('read'));
  const item = (id?: string) => items.find((i) => i.id === id);
  const name = (id?: string) => {
    const row = snap.items.find((i) => i.id === id && i.company === w.company && i.rights.includes('read'));
    return row ? (row.data.name || row.code) + (row.active ? '' : '（已停用）') : '受限档案';
  };
  const title = (key: string) => config.title[key] || key;
  const allowed = (task: string) => config.rights[task]?.every((a) => w.rights.includes(a));
  async function resolve() {
    if (!state?.pending || busy) return;
    working(true);
    try {
      const r = await resolveIntent(state.pending);
      notify(r.message);
      if (r.resolved) {
        await releaseRequest(key, state.pending);
        reload();
      }
    } catch (e) {
      report(e);
    } finally {
      working(false);
    }
  }
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!state || !job || !allowed(job.task) || busy || offline || state.pending) return;
    const data = new FormData(e.currentTarget),
      id = crypto.randomUUID(),
      { task, doc } = job;
    let sent = false,
      owned = false;
    working(true);
    notify('');
    try {
      const requestId = await reserveRequest(key, id);
      setState({ ...state, pending: requestId });
      if (requestId !== id) throw Error('请先查回上一笔请求');
      owned = true;
      const command: Record<string, unknown> = {
        op: 'trade',
        task,
        warehouse: w.id,
        key: id,
        id: doc?.id,
        version: doc?.version,
      };
      if (task === 'payment' && doc) {
        const sources = [
          doc,
          ...state.board.settlements.filter(
            (d) => d.id !== doc.id && d.kind === doc.kind && d.party === doc.party,
          ),
        ];
        command.allocations = sources.flatMap((d) => {
          const amount = data.get('allocate-' + d.id);
          return amount ? [{ id: d.id, version: d.version, amount }] : [];
        });
      }
      const fileScope = task === 'open' ? String(data.get('account')) : doc?.account || w.id;
      for (const [k, v] of data.entries()) {
        if (k.startsWith('allocate-')) continue;
        if (v instanceof File) command.file = await uploadProof(v, snap.me.id, task, w.company, fileScope);
        else if (k === 'batch') {
          const batch = state.batches.find((b) => b.lot + '@' + b.location === v);
          if (!batch) throw Error('请选择有效库存');
          command.lot = batch.lot;
          command.location = batch.location;
        } else command[k] = k === 'qty' ? Number(v) : v;
      }
      sent = true;
      const result = await request('ops', command);
      await releaseRequest(key, id);
      notify(title(task) + '已提交 · ' + result.code);
      reload();
    } catch (e) {
      const code = (e as { status?: number }).status;
      if (owned && (!sent || (code && code >= 400 && code < 500)))
        setState({ ...state, pending: await releaseRequest(key, id).catch(() => id) });
      notify(e instanceof Error ? e.message : '请查回请求');
      if (code === 401) report(e);
    } finally {
      working(false);
    }
  }
  async function attachment(d: Document) {
    try {
      const f = await request('file', { id: d.file, document: d.id });
      download(
        new Blob([Uint8Array.from(atob(f.bytes), (s) => s.charCodeAt(0))], { type: f.mime }),
        d.code + '.' + f.mime.split('/')[1],
      );
    } catch (e) {
      report(e);
    }
  }
  if (!state) return <p>正在读取单据…</p>;
  const { board, pending, batches } = state,
    docs = board[config.collection];
  const x = {
    choices: (kind: string) => items.filter((i) => i.kind === kind),
    item,
    name,
    batches,
    w,
    docs,
    recallLots: board.recallLots || [],
    day: board.day,
  };
  const money = (value: string) => {
    const padded = value.replace(/^-/, '').padStart(board.digits + 1, '0');
    return (
      board.currency +
      (value.startsWith('-') ? ' −' : ' ') +
      (board.digits ? padded.slice(0, -board.digits) + '.' + padded.slice(-board.digits) : padded)
    );
  };
  const disabled = busy || !!pending || offline;
  return (
    <>
      <section>
        <header>
          <h3>
            {board.day} · {docs.length} 张单据
          </h3>
          <button disabled={busy || offline} onClick={reload}>
            刷新单据
          </button>
          {config.secondary && allowed(config.secondary) && (
            <button disabled={disabled} onClick={() => edit({ task: config.secondary! })}>
              新建{title(config.secondary)}
            </button>
          )}
          {allowed(config.create) && (
            <button className="main" disabled={disabled} onClick={() => edit({ task: config.create })}>
              新建{title(config.create)}
            </button>
          )}
        </header>
        {message && <p role="status">{message}</p>}
        {offline && <p>网络中断，暂停提交。</p>}
        {pending && (
          <p>
            上一笔提交需要核实。
            <button disabled={busy || offline} onClick={resolve}>
              查询回执
            </button>
          </p>
        )}
      </section>
      {job && (
        <form key={job.task + (job.doc?.id || '')} onSubmit={submit}>
          <h3>
            {title(job.task)}　{job.doc?.code}
          </h3>
          {job.task === 'payment' && job.doc && (
            <fieldset>
              <legend>按原单分配，最多 50 笔。首笔必填，其他单据留空即可。</legend>
              {[
                job.doc,
                ...docs.filter(
                  (d) =>
                    d.id !== job.doc?.id &&
                    d.kind === job.doc?.kind &&
                    d.party === job.doc.party &&
                    BigInt(d.available || '0') > BigInt(0),
                ),
              ].map((d, i) => (
                <label key={d.id}>
                  {d.code} · {name(d.party)} {d.project && ' · ' + name(d.project)} · 可核销{' '}
                  {money(d.available!)}
                  <input inputMode="decimal" name={'allocate-' + d.id} required={i === 0} />
                </label>
              ))}
            </fieldset>
          )}
          {[...config.form(job.task, x, job.doc), input('proof', '办理依据')].map((f) => (
            <label key={f.key}>
              {f.label}
              {f.options ? (
                <select name={f.key} required defaultValue="">
                  <option value="">请选择</option>
                  {f.options.map((o) => (
                    <option value={o.value} key={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              ) : f.type === 'file' ? (
                <input type="file" accept="image/png,image/jpeg" name={f.key} required />
              ) : f.type === 'integer' ? (
                <input name={f.key} type="number" min="1" max={job.doc?.remaining} step="1" required />
              ) : (
                <input
                  name={f.key}
                  type={f.type === 'date' ? 'date' : 'text'}
                  inputMode={f.type === 'decimal' ? 'decimal' : undefined}
                  required
                />
              )}
              {f.key === 'project' && showHistory && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={(e) => {
                    const form = e.currentTarget.form;
                    const project = form && item(String(new FormData(form).get('project')));
                    if (project?.kind === 'project') showHistory(project);
                    else notify('请先选择有效的所属项目');
                  }}
                >
                  查看项目档案
                </button>
              )}
              {f.options?.length === 0 && <small>无符合范围的有效选项，请核实档案、库存和当前权限。</small>}
            </label>
          ))}
          <footer>
            <button type="button" disabled={busy} onClick={() => edit(undefined)}>
              取消
            </button>
            <button className="main" disabled={disabled}>
              提交{title(job.task)}
            </button>
          </footer>
        </form>
      )}
      <section>
        {!docs.length && <p>暂无可见业务单据。</p>}
        {docs.map((d) => (
          <div className="line" key={d.id}>
            <span>
              {d.kind === 't.payment' ? '收付款单' : title(d.kind.slice(2))} · {d.code}　
              {status[d.stage] || d.stage}
              <small>
                {[
                  d.day,
                  d.ref && docs.find((o) => o.id === d.ref)?.code,
                  d.sku && name(d.sku),
                  d.party && name(d.party),
                  d.remaining !== undefined && '可办理 ' + d.remaining + ' ' + config.unit,
                  d.adjustment && title(d.adjustment),
                  d.qty !== undefined && d.qty + ' ' + config.unit,
                  d.location && name(d.location),
                  d.amount && money(d.amount),
                  d.due && '到期 ' + d.due,
                  ...config.describe(d, x, money),
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </small>
            </span>
            {d.file && <button onClick={() => attachment(d)}>查看凭据</button>}
            {config
              .actions(x, d)
              .filter(allowed)
              .map((task) => (
                <button key={task} disabled={disabled} onClick={() => edit({ task, doc: d })}>
                  {title(task)}
                </button>
              ))}
          </div>
        ))}
      </section>
    </>
  );
}
