import { useState } from 'react';
import { caption, download, Fields, globalKind, request, Row, Snapshot, title } from './client';

type Choice = [string, string];
type Props = {
  snap: Snapshot;
  kind: string;
  original?: Row;
  draftId?: string;
  company: string;
  close: () => void;
  done: (label: string) => Promise<void>;
  report: (e: unknown) => void;
};
export function Editor({ snap, kind, original, company, draftId, close, done, report }: Props) {
  const def = snap.kinds[kind];
  const [org, setOrg] = useState(original?.company || company);
  const [data, setData] = useState<Fields>(original?.data || {});
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [batch, setBatch] = useState<Fields[]>();
  const [message, setMessage] = useState('');
  const [key, setKey] = useState(() => crypto.randomUUID());
  const [state, setState] = useState('ACTIVE');
  const active = snap.items.filter((r) => r.active);
  const edit = (k: string, v: string) => {
    const next = { ...data, [k]: v };
    if (k === 'product') {
      delete next.grade;
      delete next.source;
    }
    if (k === 'grade') delete next.source;
    setData(next);
    setMessage('');
    setKey(crypto.randomUUID());
  };
  function options(spec: string): Choice[] | null {
    if (spec.includes('|'))
      return spec
        .split('|')
        .slice(1)
        .map((x) => [x, x]);
    if (spec.includes('#'))
      return active
        .filter((r) => r.kind === 'dict' && r.data.group === spec.split('#')[1])
        .map((r) => [r.data.value, r.data.name]);
    if (!spec.includes('@')) return null;
    const ref = spec.split('@')[1];
    if (ref === 'user')
      return snap.accounts
        .filter((p) => p.office === 'MEMBER' && p.status === (kind === 'restore' ? 'DISABLED' : 'ACTIVE'))
        .map((p) => [p.id, p.label + ' · ' + p.login]);
    if (ref === 'kind')
      return [['*', '全部已开放业务类型'], ...snap.targets.map((v): Choice => [v, title[v] || v])];
    const rows = active.filter(
      (r) =>
        (r.company === org || r.company === 'ROOT') &&
        r.id !== original?.id &&
        (ref === 'scope'
          ? [
              'project',
              'shareholder',
              'organization',
              'warehouse',
              'zone',
              'location',
              'farm',
              'station',
              'house',
            ].includes(r.kind)
          : ref === r.kind) &&
        !(ref === 'grade' && data.product && r.data.product !== data.product) &&
        !(ref === 'source' && data.grade && !r.data.grades.split(',').includes(data.grade)) &&
        !(ref === 'template' && kind !== 'activation' && r.data.type !== kind),
    );
    const choices = rows.map((r): Choice => [r.id, r.data.name + ' · ' + r.code]);
    if (ref === 'scope') choices.unshift(['*', '整家公司（含今后新增下级）']);
    return choices;
  }
  async function send(action: string) {
    setBusy(true);
    setMessage('');
    try {
      const entries = (batch || [data]).map((d) => ({
        id: original?.id,
        kind,
        company: org,
        version: original?.version || 0,
        state,
        data: d,
      }));
      const result = await request<{
        count: number;
        reviewers: number;
        affected: number;
        duplicateNames: number;
      }>(action, {
        entries,
        reason,
        key,
        draftId,
      });
      if (action === 'preflight')
        setMessage(
          '预检通过 · ' +
            result.count +
            ' 行 · ' +
            result.reviewers +
            (result.reviewers
              ? ' 名可复核人员 · 影响 '
              : ' 名可复核人员，提交后将待分派并通知管理员 · 影响 ') +
            result.affected +
            ' 名授权成员' +
            (result.duplicateNames ? ' · 同域重名 ' + result.duplicateNames + ' 行，请确认身份' : ''),
        );
      else {
        await done(
          action === 'draft'
            ? '已保存草稿'
            : result.reviewers
              ? '申请已提交，复核后生效'
              : '申请待分派，已通知管理员，尚未生效',
        );
        close();
      }
    } catch (e) {
      report(e);
      setMessage(e instanceof Error ? e.message : '提交失败');
    } finally {
      setBusy(false);
    }
  }
  async function upload(k: string, file?: File) {
    if (!file) return;
    if (file.size > 2097152) {
      setMessage('文件超过 2 MB');
      return;
    }
    setBusy(true);
    try {
      const read = new FileReader();
      const content = await new Promise<string>((ok, no) => {
        read.onload = () => ok(String(read.result).split(',')[1]);
        read.onerror = no;
        read.readAsDataURL(file);
      });
      const { id } = await request('upload', { company: org, anchor: original?.id, content });
      edit(k, id);
    } catch (e) {
      report(e);
      setMessage('附件未保存，请检查权限或格式');
    } finally {
      setBusy(false);
    }
  }
  return (
    <aside className="shade">
      <form
        className="panel"
        onSubmit={(e) => {
          e.preventDefault();
          void send('submit');
        }}
      >
        <header>
          <div>
            <small>{original?.code || '新建申请'}</small>
            <h2>{def.title}</h2>
          </div>
          <button type="button" onClick={close}>
            关闭
          </button>
        </header>
        <div className="formgrid">
          {!globalKind(kind) && (
            <label className="span">
              所属公司
              <select
                required
                value={org}
                disabled={!!original?.version}
                onChange={(e) => {
                  setOrg(e.target.value);
                  setKey(crypto.randomUUID());
                  setData({});
                  setBatch(undefined);
                }}
              >
                <option value="">请选择公司</option>
                {active
                  .filter((r) => r.kind === 'company')
                  .map((r) => (
                    <option value={r.id} key={r.id}>
                      {r.data.name} · {r.code}
                    </option>
                  ))}
              </select>
            </label>
          )}
          {!batch &&
            Object.entries(def.fields).map(([k, spec]) => {
              const opts = options(spec),
                required = !spec.includes('?'),
                value = data[k] || '';
              const date = spec.endsWith('datetime');
              const type = date
                ? 'datetime-local'
                : spec.endsWith('number')
                  ? 'number'
                  : spec.endsWith('date')
                    ? 'date'
                    : spec.endsWith('time')
                      ? 'time'
                      : 'text';
              if (k === 'grades')
                return (
                  <fieldset className="span" key={k}>
                    <legend>允许等级（可多选）</legend>
                    {active
                      .filter((r) => r.company === org && r.kind === 'grade')
                      .map((r) => (
                        <label key={r.id} className="inline">
                          <input
                            type="checkbox"
                            checked={value.split(',').includes(r.id)}
                            onChange={(e) =>
                              edit(
                                k,
                                [
                                  ...value.split(',').filter((x) => x && x !== r.id),
                                  ...(e.target.checked ? [r.id] : []),
                                ].join(','),
                              )
                            }
                          />
                          {r.data.name} · {r.code}
                        </label>
                      ))}
                  </fieldset>
                );
              if (k === 'actions')
                return (
                  <fieldset className="span" key={k}>
                    <legend>授权动作</legend>
                    {snap.actions.map((act) => (
                      <label key={act} className="inline">
                        <input
                          type="checkbox"
                          checked={value.split(',').includes(act)}
                          onChange={(e) =>
                            edit(
                              k,
                              [
                                ...value.split(',').filter((x) => x && x !== act),
                                ...(e.target.checked ? [act] : []),
                              ].join(','),
                            )
                          }
                        />
                        {title[act]}
                      </label>
                    ))}
                  </fieldset>
                );
              if (value.startsWith('••••'))
                return (
                  <label key={k}>
                    {caption(spec)}
                    <input readOnly value={value} />
                  </label>
                );
              return (
                <label key={k}>
                  {caption(spec)}
                  {required ? ' *' : ''}
                  {opts ? (
                    <select required={required} value={value} onChange={(e) => edit(k, e.target.value)}>
                      <option value="">请选择</option>
                      {opts.map(([id, name]) => (
                        <option value={id} key={id}>
                          {name}
                        </option>
                      ))}
                    </select>
                  ) : spec.endsWith('file') ? (
                    <>
                      <input
                        type="file"
                        accept=".pdf,.jpg,.jpeg,.png"
                        onChange={(e) => void upload(k, e.currentTarget.files?.[0])}
                      />
                      {value && '已关联附件'}
                    </>
                  ) : (
                    <input
                      type={type}
                      step={type === 'number' ? 'any' : undefined}
                      required={required}
                      value={
                        date && value
                          ? new Date(Date.parse(value) - new Date(value).getTimezoneOffset() * 60000)
                              .toISOString()
                              .slice(0, 16)
                          : value
                      }
                      onChange={(e) =>
                        edit(
                          k,
                          date && e.target.value ? new Date(e.target.value).toISOString() : e.target.value,
                        )
                      }
                    />
                  )}
                </label>
              );
            })}
          {original?.version ? (
            <label>
              申请状态
              <select
                value={state}
                onChange={(e) => {
                  setState(e.target.value);
                  setKey(crypto.randomUUID());
                }}
              >
                <option value="ACTIVE">启用或恢复</option>
                <option value="DISABLED">停用</option>
                <option value="ARCHIVED">归档</option>
              </select>
            </label>
          ) : null}
          {!original && snap.me.office === 'MEMBER' && (
            <details className="span">
              <summary>批量导入（JSON 数组，最多 1,000 行）</summary>
              <button
                type="button"
                onClick={() =>
                  download(
                    new Blob([
                      JSON.stringify(
                        [Object.fromEntries(Object.keys(def.fields).map((x) => [x, '']))],
                        null,
                        2,
                      ),
                    ]),
                    'template.json',
                  )
                }
              >
                下载空模板
              </button>
              <input
                type="file"
                accept=".json"
                onChange={async (e) => {
                  try {
                    const file = e.target.files?.[0];
                    if (!file || file.size > 2600000) throw Error();
                    const rows = JSON.parse(await file.text());
                    if (!Array.isArray(rows) || rows.length > 1000) throw Error();
                    setBatch(rows);
                    setKey(crypto.randomUUID());
                    setMessage('已载入 ' + rows.length + ' 行，请先预检');
                  } catch {
                    setMessage('批量文件格式或大小不正确');
                  }
                }}
              />
            </details>
          )}
          <label className="span">
            申请理由 *
            <textarea
              value={reason}
              required
              maxLength={300}
              onChange={(e) => {
                setReason(e.target.value);
                setKey(crypto.randomUUID());
              }}
            />
          </label>
        </div>
        {message && (
          <p role="status" className="note">
            {message}
          </p>
        )}
        <footer>
          <button type="button" disabled={busy} onClick={() => void send('draft')}>
            存草稿
          </button>
          <button type="button" disabled={busy} onClick={() => void send('preflight')}>
            预检
          </button>
          <button className="main" disabled={busy}>
            提交复核
          </button>
        </footer>
      </form>
    </aside>
  );
}
