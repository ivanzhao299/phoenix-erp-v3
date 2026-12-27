import { FxPreview, type Rate } from './fx-preview';
import { useState } from 'react';
import { Choice, TrialPanel, type Source, type TrialProps } from './trial-panel';
import { download, request, useOffline } from './client';

type Price = Source & {
  own: boolean;
  fromCurrency: string;
  currency: string;
  use: string;
  rate: string;
  originalFrom: string;
  originalUntil: string;
  provider: string;
  timezone: string;
  effective: string;
  unitId: string;
  replaces?: string;
  replacedBy?: string;
  originalVersion?: number;
  reason?: string;
  file?: string;
  precision: string;
  from: string;
  until: string;
};
type Board = { enabled: boolean; rows: Price[]; prices: Rate[]; purposes: string[]; currency: string };

export function QuoteDesk(props: TrialProps) {
  const { snap, company, report } = props;
  const offline = useOffline();
  const [selected, choose] = useState('');
  const warehouses = snap.items.filter(
    (r) =>
      r.active &&
      r.kind === 'warehouse' &&
      (!company || company === r.company) &&
      ['fx', 'fxReview'].some((k) => r.rights.includes(k)),
  );
  const w = warehouses.find((r) => r.id === selected) || warehouses[0];
  if (!w) return <p>没有获授权的报价仓库。</p>;
  const units = snap.items.filter(
    (r) =>
      r.active &&
      r.company === w.company &&
      r.kind === 'fxUnit' &&
      r.rights.includes('fx') &&
      r.rights.includes('attachment'),
  );
  async function proof(row: Price) {
    try {
      const f = await request('file', { id: row.file, document: row.id });
      download(
        new Blob([Uint8Array.from(atob(f.bytes), (c) => c.charCodeAt(0))], { type: f.mime }),
        row.code + '.' + f.mime.split('/')[1],
      );
    } catch (e) {
      report(e);
    }
  }
  return (
    <section>
      <h2>外币直接报价</h2>
      <label>
        报价仓库
        <select value={w.id} onChange={(e) => choose(e.target.value)}>
          {warehouses.map((r) => (
            <option key={r.id} value={r.id}>
              {r.data.name} · {r.code}
            </option>
          ))}
        </select>
      </label>
      <TrialPanel<Board> key={w.id} {...props} company={w.company} scope={{ warehouse: w.id }} op="fx">
        {({ enabled, rows, prices, purposes, currency }, edit) => (
          <>
            <p>每 1 单位原币折合的 {currency} 金额。生效时刻含起点，不含终点。核准报价不会自动记账。</p>
            {enabled &&
              w.rights.includes('fx') &&
              (!units.length ? (
                <p>请先在主数据中心核准外币及精度。</p>
              ) : (
                w.rights.includes('attachment') && (
                  <div className="tiles">
                    {purposes.map((use) => (
                      <button
                        key={use}
                        onClick={() =>
                          edit({
                            task: 'quote',
                            label: use + '报价',
                            body: { use },
                            fileScope: w.id,
                            form: (
                              <>
                                <Choice name="unitId" label="外币及精度" rows={units} />
                                <label>
                                  直接汇率（最多十位小数）
                                  <input name="rate" inputMode="decimal" required />
                                </label>
                                <label>
                                  报价来源
                                  <input name="provider" required />
                                </label>
                                <label>
                                  来源时区（如 Asia/Vientiane 或 UTC）
                                  <input name="timezone" maxLength={64} required />
                                </label>
                                <p>按来源时区填写时刻，须包含 UTC 偏移量，例如 2026-12-01T00:00+07:00。</p>
                                <label>
                                  生效时刻
                                  <input name="from" required />
                                </label>
                                <label>
                                  失效时刻
                                  <input name="until" required />
                                </label>
                              </>
                            ),
                          })
                        }
                      >
                        {use}报价
                      </button>
                    ))}
                  </div>
                )
              ))}
            {enabled && !offline && <FxPreview key={JSON.stringify(prices)} warehouse={w.id} rows={prices} report={report} />}
            {rows.map((d) => (
              <article className="box" key={d.id}>
                <header>
                  <strong>
                    {d.use} · {d.code} · 第 {d.version} 版
                  </strong>
                  <span className="tag">{d.effective || (d.stage === 'VOID' ? '已退回' : '待复核')}</span>
                </header>
                <p>
                  1 {d.fromCurrency} = {d.rate} {d.currency} · 原币 {d.precision} 位 · {d.provider}
                </p>
                <p>
                  {d.timezone} · {d.originalFrom} 至 {d.originalUntil}
                </p>
                <p>
                  UTC {d.from} 至 {d.until}
                </p>
                {d.replaces && (
                  <p>
                    替代原报价 {d.replaces} 第 {d.originalVersion} 版
                  </p>
                )}
                {d.replacedBy && <p>后续报价 {d.replacedBy}，原汇率和核准版本已留存。</p>}
                {enabled &&
                  d.stage === 'ACTIVE' &&
                  d.file &&
                  w.rights.includes('fx') &&
                  units.some((u) => u.id === d.unitId) && (
                    <button
                      onClick={() =>
                        edit({
                          task: 'replaceQuote',
                          doc: d,
                          label: '申请替代',
                          fileScope: w.id,
                          form: (
                            <>
                              <p>
                                沿用原币种、用途、时段及来源时区。独立复核通过后才切换报价，不重算历史单据。
                              </p>
                              <label>
                                替代汇率
                                <input name="rate" inputMode="decimal" required />
                              </label>
                              <label>
                                替代报价来源
                                <input name="provider" required />
                              </label>
                            </>
                          ),
                        })
                      }
                    >
                      申请替代
                    </button>
                  )}
                {d.reason && <p>退回原因 {d.reason}</p>}
                {d.file && <button onClick={() => void proof(d)}>查看报价凭据</button>}
                {enabled && !d.own && d.stage === 'PENDING' && w.rights.includes('fxReview') && (
                  <>
                    {d.file && (
                      <button
                        onClick={() =>
                          edit({
                            task: 'approveQuote',
                            doc: d,
                            label: '核准报价',
                            form: <p>请核对报价方向、时段、用途和原始凭据。</p>,
                          })
                        }
                      >
                        核准报价
                      </button>
                    )}
                    <button
                      onClick={() =>
                        edit({
                          task: 'rejectQuote',
                          doc: d,
                          label: '退回报价',
                          form: <p>请在办理依据中说明原因。</p>,
                        })
                      }
                    >
                      退回报价
                    </button>
                  </>
                )}
              </article>
            ))}
          </>
        )}
      </TrialPanel>
    </section>
  );
}
