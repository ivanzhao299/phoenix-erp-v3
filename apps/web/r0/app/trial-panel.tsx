import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { request, resolveIntent, useOffline, type Row, type Snapshot } from './client';
import { pendingRequest, releaseRequest, reserveRequest } from './intent-store';
import { uploadProof } from './evidence';

export type TrialProps = { snap: Snapshot; company: string; report: (e: unknown) => void };
export type Source = { id: string; version: number; code: string; stage: string; kind: string };
type Command = {
  task: string;
  label: string;
  doc?: Source;
  body?: Record<string, unknown>;
  form?: ReactNode;
  fileScope?: string;
  optionalFile?: boolean;
  readBatch?: (file: File) => Promise<{ source: unknown; samples: unknown[] }>;
};
export function Choice({ name, label, rows }: { name: string; label: string; rows: Row[] }) {
  return (
    <label>
      {label}
      <select required name={name} defaultValue="">
        <option value="" disabled>
          请选择{label}
        </option>
        {rows.map((r) => (
          <option key={r.id} value={r.id}>
            {r.data.name} · {r.code}
          </option>
        ))}
      </select>
    </label>
  );
}
export function money(amount: string | undefined, digits: number) {
  if (!amount) return '—';
  const raw = amount.replace(/^-/, '').padStart(digits + 1, '0');
  return (
    (amount.startsWith('-') ? '-' : '') + (digits ? raw.slice(0, -digits) + '.' + raw.slice(-digits) : raw)
  );
}

export function TrialPanel<T extends { enabled: boolean }>({
  snap,
  company,
  report,
  op,
  scope,
  children,
}: TrialProps & {
  op: string;
  scope: Record<string, string>;
  children: (board: T, edit: (cmd: Command) => void) => ReactNode;
}) {
  const [state, set] = useState<{ board: T; pending: string; revision: number }>(),
    [revision, refresh] = useState(0),
    [job, edit] = useState<Command>(),
    [busy, working] = useState(false),
    [message, say] = useState(''),
    [failed, fail] = useState('');
  const offline = useOffline(),
    slot = 'pilot-request-' + snap.me.id;
  const query = JSON.stringify(scope);
  useEffect(() => {
    let live = true;
    void Promise.all([request<T>(op + 'Board', JSON.parse(query)), pendingRequest(slot)])
      .then(([board, pending]) => {
        if (live) {
          set({ board, pending, revision });
          fail('');
        }
      })
      .catch((e) => {
        if (live) {
          set(undefined);
          fail(e.message);
          if (e.status === 401) report(e);
        }
      });
    return () => {
      live = false;
    };
  }, [op, query, slot, revision, report]);
  function reload() {
    edit(undefined);
    refresh((v) => v + 1);
  }
  async function lookup() {
    if (!state?.pending || busy) return;
    working(true);
    try {
      const result = await resolveIntent(state.pending);
      if (result.resolved) await releaseRequest(slot, state.pending);
      say(result.message);
      reload();
    } catch (e) {
      report(e);
    } finally {
      working(false);
    }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!job || !state || state.pending || !state.board.enabled || offline || busy) return;
    const data = new FormData(event.currentTarget),
      key = crypto.randomUUID();
    working(true);
    say('');
    let sent = false,
      owned = false;
    try {
      const reserved = await reserveRequest(slot, key);
      if (reserved !== key) {
        reload();
        return;
      }
      owned = true;
      const body: Record<string, unknown> = {
        ...scope,
        ...job.body,
        op,
        task: job.task,
        key,
        id: job.doc?.id,
        version: job.doc?.version,
      };
      for (const [k, v] of data.entries()) {
        if (v instanceof File) {
          if (k === 'batch' && job.readBatch) {
            const { source, samples } = await job.readBatch(v);
            body.source = source;
            body.samples = samples;
          } else if (v.size)
            body.file = await uploadProof(
              v,
              snap.me.id,
              job.task,
              company,
              job.fileScope === 'account' ? data.get('account') : job.fileScope,
            );
        } else body[k] = k === 'qty' ? Number(v) : v.trim();
      }
      sent = true;
      const result = await request('ops', body);
      await releaseRequest(slot, key);
      say(job.label + '已提交 · ' + result.code);
      reload();
    } catch (e) {
      const status = (e as { status?: number }).status;
      if (owned && (!sent || (status && status >= 400 && status < 500))) {
        await releaseRequest(slot, key).catch(() => reload());
      } else reload();
      if (status === 401 || status === 403) {
        reload();
        report(e);
      }
      say(e instanceof Error ? e.message : '请查回上一笔请求');
    } finally {
      working(false);
    }
  }
  return (
    <section>
      <button onClick={reload} disabled={busy}>
        刷新业务
      </button>
      {offline && <p className="note">网络已断开，恢复连接后请先查回未确认的提交。</p>}
      {message && (
        <p role="status" className="note">
          {message}
        </p>
      )}
      {failed && (
        <p role="alert" className="bad">
          {failed}
        </p>
      )}
      {state && state.revision === revision && (
        <>
          {!state.board.enabled && <p className="note">已停用，仅展示获授权的历史记录。</p>}
          {state.pending && (
            <button disabled={busy || offline} onClick={lookup}>
              查回上一笔请求
            </button>
          )}
          {job && state.board.enabled && !state.pending ? (
            <form className="box" onSubmit={submit}>
              <h2>
                {job.label} {job.doc?.code}
              </h2>
              <div className="formgrid">
                {job.form}
                <label>
                  办理依据
                  <input name="proof" required maxLength={120} />
                </label>
                {job.fileScope && (
                  <label>
                    凭证图片
                    <input
                      type="file"
                      accept="image/jpeg,image/png,image/webp"
                      name="file"
                      required={!job.optionalFile}
                    />
                  </label>
                )}
              </div>
              <button type="submit" className="primary" disabled={busy || offline}>
                确认{job.label}
              </button>{' '}
              <button type="button" disabled={busy} onClick={() => edit(undefined)}>
                取消
              </button>
            </form>
          ) : (
            children(state.board, (cmd) => {
              if (!state.pending && !busy) {
                say('');
                edit(cmd);
              }
            })
          )}
        </>
      )}
    </section>
  );
}
