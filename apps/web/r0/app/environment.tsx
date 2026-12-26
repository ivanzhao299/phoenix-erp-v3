import { useState } from 'react';
import { TrialPanel, type Source, type TrialProps } from './trial-panel';
type Card = {
  id: string;
  house: string;
  state: string;
  last?: string;
  value?: string;
  offline?: boolean;
  canHandle: boolean;
  canClose: boolean;
  canCollect: boolean;
  lease?: Source;
  hourly: {
    hour: string;
    samples: number;
    expected: number;
    missing: number;
    covered: number;
    average?: string;
  }[];
  alarms: { id: string; type: string; at: string; recovered?: string; stage: string; count: number }[];
  invalid: { at: string; quality: string }[];
};
type Board = { enabled: boolean; cards: Card[] };
const stage: Record<string, string> = { OPEN: '待确认', ACK: '待处置', HANDLED: '待复核', CLOSED: '已关警' };
const when = (v: string) => new Date(v).toLocaleString('zh-CN', { hour12: false });
async function readBatch(v: File) {
  if (!v.size || v.size > 524288) throw Error('读数文件须在 512 KB 以内');
  const payload = JSON.parse(await v.text());
  if (!payload?.source || !Array.isArray(payload.samples)) throw Error('读数文件缺少设备来源或采样明细');
  return { source: payload.source, samples: payload.samples };
}
export function MonitorDesk(props: TrialProps) {
  const { snap, company } = props;
  const [selected, choose] = useState('');
  const houses = snap.items.filter(
    (r) =>
      r.kind === 'house' &&
      (!company || r.company === company) &&
      r.rights.some((k) => ['monitor', 'alarmReview', 'telemetry'].includes(k)),
  );
  const list = [...new Set(houses.map((r) => r.company))];
  const org = list.includes(selected) ? selected : list[0];
  const label = (id: string) => snap.items.find((i) => i.id === id)?.data.name || '授权设备';
  if (!org) return <p>没有获授权的场舍。</p>;
  return (
    <>
      {list.length > 1 && (
        <label>
          公司
          <select value={org} onChange={(e) => choose(e.target.value)}>
            {list.map((c) => (
              <option key={c} value={c}>
                {label(c)}
              </option>
            ))}
          </select>
        </label>
      )}
      <TrialPanel<Board> key={org} {...props} company={org} op="monitor" scope={{ company: org }}>
        {({ cards, enabled }, edit) => (
          <>
            {!cards.length && <p className="empty">暂无获授权的监测设备。</p>}
            {cards.map((c) => {
              const sensor = snap.items.find((r) => r.id === c.id);
              const missing = c.hourly.reduce((sum, h) => sum + h.missing, 0);
              return (
                <article className="box" key={c.id}>
                  <header>
                    <h2>
                      {label(c.house)} · {label(c.id)}
                    </h2>
                    <span className="tag">{c.state}</span>
                  </header>
                  {c.state !== '仅采集' && (
                    <>
                      <p>
                        {sensor?.data.metric}　
                        <strong>
                          {c.value == null
                            ? '暂缺读数'
                            : Number(c.value) + ' ' + (sensor?.data.measure || '')}
                        </strong>
                        {c.last && <small>最近采集 {when(c.last)}</small>}
                      </p>
                      <p>
                        近 {c.hourly.length} 小时缺 {missing} 个采样时段，异常样本 {c.invalid.length} 条。
                      </p>
                    </>
                  )}
                  {enabled && c.canCollect && (
                    <>
                      <button
                        onClick={() =>
                          edit({
                            label: '申请采集租约',
                            task: 'lease',
                            body: { sensor: c.id },
                            form: <p>租约有效期 60 秒，申请新租约会使旧租约失效。</p>,
                          })
                        }
                      >
                        申请采集租约
                      </button>
                      {c.lease && (
                        <button
                          onClick={() =>
                            edit({
                              label: '导入读数',
                              task: 'ingest',
                              readBatch,
                              doc: c.lease,
                              body: { sensor: c.id },
                              form: (
                                <label>
                                  设备导出文件
                                  <input required name="batch" type="file" accept=".json,application/json" />
                                  <small>需包含来源和最多 288 条读数。超时请重新申请租约。</small>
                                </label>
                              ),
                            })
                          }
                        >
                          导入读数
                        </button>
                      )}
                    </>
                  )}
                  {c.alarms.map((a) => {
                    const task = a.stage === 'OPEN' ? 'ack' : a.stage === 'ACK' ? 'handle' : 'closeAlert';
                    const text = task === 'ack' ? '确认告警' : task === 'handle' ? '登记处置' : '复核关警';
                    return (
                      <div key={a.id}>
                        <p>
                          <strong>
                            {a.type} · {stage[a.stage]}
                          </strong>
                          　{when(a.at)}
                          {a.recovered && '　已恢复 ' + when(a.recovered)}
                        </p>
                        {enabled &&
                          a.stage !== 'CLOSED' &&
                          (task === 'closeAlert' ? c.canClose && a.recovered : c.canHandle) && (
                            <button
                              onClick={() =>
                                edit({
                                  label: text,
                                  task,
                                  body: { sensor: c.id, alarm: a.id },
                                  form: (
                                    <p>
                                      {label(c.id)} · {a.type} · {when(a.at)}
                                    </p>
                                  ),
                                })
                              }
                            >
                              {text}
                            </button>
                          )}
                      </div>
                    );
                  })}
                  {!!c.hourly.length && (
                    <details>
                      <summary>逐小时覆盖情况</summary>
                      <dl>
                        {c.hourly.map((h) => (
                          <div key={h.hour}>
                            <dt>{when(h.hour)}</dt>
                            <dd>
                              覆盖 {h.covered}/{h.expected} · 缺 {h.missing} · 原始有效读数 {h.samples}
                            </dd>
                          </div>
                        ))}
                      </dl>
                    </details>
                  )}
                </article>
              );
            })}
          </>
        )}
      </TrialPanel>
    </>
  );
}
