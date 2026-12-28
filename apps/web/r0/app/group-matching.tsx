import { useState } from 'react';
import { TrialPanel, money, type Source, type TrialProps } from './trial-panel';

type Value = Source & { amount: string; digits: number; currency: string };
type ReviewHold = { hold: '' | 'PENDING' | 'CHANGED' | 'SOURCE_CHANGED' };
type Evidence = { sourceCode: string; sourceDay: string; sourceLine: string; sourceQty: string; returnedQty: string; netQty: string; sourceUnit: string };
const evidence = (d: Evidence) => d.sourceCode && d.netQty
  ? `${d.sourceCode} · ${d.sourceDay} · 分录 ${d.sourceLine} · 原单 ${d.sourceQty} ${d.sourceUnit} · 已退 ${d.returnedQty} · 净数量 ${d.netQty} ${d.sourceUnit}`
  : '原单依据待补';
const warning = (difference: string) => `${difference ? difference + '，' : ''}仅核对金额，货物关系待核。`;
type Offer = Value & Evidence &
  ReviewHold & {
    internal: string;
    book: string;
    own: boolean;
    used: boolean;
    canRetire: boolean;
    links: (Source & Evidence & { amount: string; differences: string })[];
  };
type Pair = Value &
  ReviewHold & {
    internal: string;
    own: boolean;
    origin: boolean;
    canConfirmReverse: boolean;
    canRejectReverse: boolean;
    returnedReverse: boolean;
    sale: string;
    buy: string;
    saleBasis: Evidence;
    buyBasis: Evidence;
    differences: string;
  };
type Board = {
  enabled: boolean;
  offers: Offer[];
  retired: (Source & { internal: string; independent: boolean })[];
  pairs: Pair[];
  rows: (Value & { peer: string; party: string; scopeId: string; scopeVersion: number })[];
};
const stages: Record<string, string> = {
  PENDING: '待复核',
  ACTIVE: '已配对',
  REVERSING: '待撤销复核',
  REVERSED: '已撤销',
  VOID: '已退回',
};

export function GroupDesk(props: TrialProps) {
  const [selected, choose] = useState('');
  const warehouses = props.snap.items.filter(
    (r) =>
      r.active &&
      r.kind === 'warehouse' &&
      (!props.company || r.company === props.company) &&
      r.rights.includes('financeView') &&
      r.rights.some((k) => k === 'groupMatch' || k === 'groupReview'),
  );
  const w = warehouses.find((r) => r.id === selected) || warehouses[0];
  if (!w) return <p>没有获授权的内部往来仓库。</p>;
  const maker = w.rights.includes('groupMatch'),
    reviewer = w.rights.includes('groupReview');
  return (
    <>
      <p>
        按原单扣除已入账退货和折让后的净额配对，收付款不改变可配额度。此处不核销往来，也不生成财务抵销分录。配对与撤销由销售仓发起。
      </p>
      <label>
        业务仓
        <select value={w.id} onChange={(e) => choose(e.target.value)}>
          {warehouses.map((row) => (
            <option key={row.id} value={row.id}>
              {row.data.name} · {row.code}
            </option>
          ))}
        </select>
      </label>
      <TrialPanel<Board> key={w.id} {...props} company={w.company} scope={{ warehouse: w.id }} op="group">
        {({ enabled, rows, offers, pairs, retired }, edit) => (
          <>
            {enabled &&
              maker &&
              rows.map((d) => (
                <article className="box" key={d.id}>
                  <header>
                    <strong>
                      {d.code} · {d.kind === 't.signed' ? '销售签收' : '采购验收'}
                    </strong>
                  </header>
                  <p>
                    {d.party} · 对方公司 {d.peer} · {money(d.amount, d.digits)} {d.currency}
                  </p>
                  <button
                    onClick={() =>
                      edit({
                        label: '申报内部交易',
                        task: 'declare',
                        doc: d,
                        body: {
                          book: d.kind === 't.signed' ? 'AR' : 'AP',
                          scopeId: d.scopeId,
                          scopeVersion: d.scopeVersion,
                          amount: d.amount,
                        },
                        form: (
                          <label>
                            内部对账编号
                            <input name="internal" required maxLength={64} />
                          </label>
                        ),
                      })
                    }
                  >
                    申报内部交易
                  </button>
                </article>
              ))}
            {offers.map((d) => (
              <article className="box" key={d.id}>
                <header>
                  <strong>
                    {d.code} · {d.internal} · {d.book === 'AR' ? '销售' : '采购'}
                  </strong>
                </header>
                <p>
                  可配 {money(d.amount, d.digits)} {d.currency}
                </p>
                <p>
                  {evidence(d)}
                </p>
                {d.hold === 'PENDING' && <p>原单冲减待复核，暂停配对。</p>}
                {d.hold === 'SOURCE_CHANGED' && <p>原单依据已变，请撤销占用后重新申报。</p>}
                {d.hold === 'CHANGED' && <p>原单净额已变，请先退回或撤销占用，再撤回申报并按净额重报。</p>}
                {enabled && d.own && maker && !d.used && (
                  <button onClick={() => edit({ task: 'withdraw', doc: d, label: '撤回申报' })}>
                    撤回申报
                  </button>
                )}
                {enabled && reviewer && d.canRetire && (
                  <div>
                    <p>原经办已无申报权限，当前无配对占用。代退后可重新申报。</p>
                    <button onClick={() => edit({ task: 'retireOffer', doc: d, label: '代退申报' })}>
                      代退申报
                    </button>
                  </div>
                )}
                {d.links.map((other) => (
                  <div key={other.id}>
                    <p>
                      对方申报 {other.code} · 可配 {money(other.amount, d.digits)} {d.currency}
                    </p>
                    <p>
                      {evidence(other)} · {warning(other.differences)}
                    </p>
                    {enabled && maker && !d.own && d.book === 'AR' && d.amount !== '0' && (
                      <button
                        onClick={() =>
                          edit({
                            label: '申请配对',
                            task: 'match',
                            doc: d,
                            body: { other: other.id, otherVersion: other.version },
                            form: (
                              <label>
                                配对金额（{d.currency}）<input inputMode="decimal" name="amount" required />
                              </label>
                            ),
                          })
                        }
                      >
                        申请配对
                      </button>
                    )}
                  </div>
                ))}
              </article>
            ))}
            {pairs.map((d) => (
              <article className="box" key={d.id}>
                <header>
                  <strong>
                    {d.code} · {d.internal}
                  </strong>
                  <span className="tag">
                    {d.hold && d.stage !== 'REVERSING' ? '配对暂停' : stages[d.stage]}
                  </span>
                </header>
                <p>
                  销售 {d.sale} · 采购 {d.buy} · {money(d.amount, d.digits)} {d.currency}
                </p>
                <p>销售依据 · {evidence(d.saleBasis)}</p>
                <p>采购依据 · {evidence(d.buyBasis)}</p>
                <p>{warning(d.differences)}</p>
                {d.hold && (
                  <p>{d.hold === 'PENDING' ? '原单冲减待复核' : d.hold === 'SOURCE_CHANGED' ? '原单依据已变' : '原单净额已变'}，不可作为配对依据。</p>
                )}
                {d.returnedReverse && <p>撤销已退回，原配对仍有效。</p>}
                {enabled && d.origin && (
                  <div className="tiles">
                    {reviewer && !d.own && d.stage === 'PENDING' && (
                      <>
                        {!d.hold && (
                          <button onClick={() => edit({ label: '核准配对', task: 'approve', doc: d })}>
                            核准配对
                          </button>
                        )}
                        <button onClick={() => edit({ label: '退回配对', task: 'reject', doc: d })}>
                          退回配对
                        </button>
                      </>
                    )}
                    {maker && d.stage === 'ACTIVE' && (
                      <button onClick={() => edit({ label: '申请撤销配对', task: 'reverse', doc: d })}>
                        申请撤销配对
                      </button>
                    )}
                    {reviewer && d.canRejectReverse && (
                      <button onClick={() => edit({ label: '退回撤销申请', task: 'rejectReverse', doc: d })}>
                        退回撤销申请
                      </button>
                    )}
                    {reviewer && d.canConfirmReverse && (
                      <button onClick={() => edit({ label: '核准撤销配对', task: 'confirmReverse', doc: d })}>
                        核准撤销配对
                      </button>
                    )}
                  </div>
                )}
              </article>
            ))}
            {retired.map((d) => (
              <article className="box" key={d.id}>
                <header>
                  <strong>
                    {d.code} · {d.internal}
                  </strong>
                  <span className="tag">{d.independent ? '已代退' : '已撤回'}</span>
                </header>
              </article>
            ))}
            {!rows.length && !offers.length && !pairs.length && !retired.length && (
              <p>暂无已授权的内部往来记录。</p>
            )}
          </>
        )}
      </TrialPanel>
    </>
  );
}
