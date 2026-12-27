import { useState } from 'react';
import { Choice, money, TrialPanel, type Source, type TrialProps } from './trial-panel';

type Ticket = Source & {
  failure?: 'request' | 'confirm' | 'withdraw' | 'refundRequest' | 'refundConfirm' | 'refundWithdraw';
  pendingRefund?: boolean;
  pendingFailure?: boolean;
  recount: boolean;
  counter: boolean;
  relief?: { id: string; label: string }[];
  transfer?: { external: string; destination: string; canReceive: boolean };
  canRecordExcess: boolean;
  shortage?: {
    product: string;
    batch: string;
    external: string;
    sent: string;
    missing?: number;
    pieces?: string;
  };
  custody?: { product: string; batch: string; external: string };
  restock?: {
    canReceive: boolean;
    blocked?: boolean;
    receivable?: number;
    request: string;
    batch?: string;
    status?: string;
    outstanding?: number;
    product: string;
    pieces: string;
    supply: string;
    date: string;
    external: string;
  };
  qty?: number;
  amount?: string;
  own: boolean;
  paid?: boolean;
  change?: string;
  remaining?: number;
  pending?: boolean;
};
type Board = {
  handover?: string;
  depositAccounts?: string[];
  enabled: boolean;
  currency: string;
  digits: number;
  clearing: boolean;
  docs: Ticket[];
  dispatch: {
    request: string;
    lot: string;
    location: string;
    qty: number;
    code: string;
    expires: string;
    bin: string;
  }[];
  batches: { lot: string; sku: string; expires: string; qty: number; ratio: string; code: string }[];
};
const names: Record<string, string> = {
  't.restock': '补货申请',
  't.restockOut': '补货发运',
  't.restockIn': '补货签收',
  't.shopShortage': '补货短少',
  't.shopFound': '找回核实',
  't.shopExcess': '超收保管',
  't.excessBack': '超收退交',
  CUSTODY: '待退交',
  SENT: '已发运',
  't.shift': '收银班次',
  't.tillOut': '现金交存',
  't.tillIn': '交存实收',
  't.ticket': '收银小票',
  't.retail': '销售',
  't.voidTicket': '小票作废',
  't.shopReturn': '退货申请',
  't.retailBack': '退货隔离',
  't.retailRefund': '退款',
  OPEN: '营业中',
  HELD: '已预留',
  VERIFY: '待核验',
  CLOSED: '已结账',
  COUNTED: '待复点',
  DIFFERENCE: '盘差待核',
  SEALED: '已封班',
  POSTED: '已过账',
  PENDING: '待审批',
  APPROVED: '已核准',
  VOID: '已作废',
};
const quantity = (
  <label>
    数量（枚）
    <input required type="number" name="qty" min="1" step="1" />
  </label>
);
const actual = (
  <label>
    实点现金
    <input name="actual" inputMode="decimal" required />
  </label>
);
const reference = (
  <label>
    外部凭据号
    <input name="external" required />
  </label>
);
export function RetailDesk(props: TrialProps) {
  const { snap, company } = props;
  const [chosen, choose] = useState('');
  const shops = snap.items.filter(
    (r) =>
      r.active &&
      (!company || r.company === company) &&
      r.kind === 'shop' &&
      (r.rights.some((k) => k === 'pos' || k === 'shopLead') ||
        (r.rights.includes('treasury') && snap.items.some(
          (s) => s.id === r.data.warehouse && s.active && s.rights.includes('treasury'),
        )) ||
        snap.items.some(
          (s) =>
            s.active &&
            s.rights.includes('post') &&
            ((s.id === r.data.supply && s.rights.includes('dispatch')) ||
              (s.id === r.data.warehouse && s.rights.includes('receive') && r.rights.includes('receive'))),
        )),
  );
  const shop = shops.find((r) => r.id === chosen) || shops[0];
  if (!shop) return <p>没有获授权的门店。</p>;
  const { location, warehouse, terminal } = shop.data;
  const w = snap.items.find((r) => r.id === warehouse && r.active);
  if (!w) return <p>门店仓库不可用。</p>;
  const pos = shop.rights.includes('pos') && w.rights.includes('pos');
  const lead = shop.rights.includes('shopLead') && w.rights.includes('shopLead');
  const items = snap.items.filter((r) => r.company === shop.company && r.active && r.rights.includes('read'));
  const shelf = items.filter(
    (r) => r.kind === 'shelf' && r.rights.includes('pos') && r.data.shop === shop.id,
  );
  return (
    <>
      <label>
        门店与终端
        <select value={shop.id} onChange={(e) => choose(e.target.value)}>
          {shops.map((r) => (
            <option key={r.id} value={r.id}>
              {r.data.name} · {r.data.terminal}
            </option>
          ))}
        </select>
      </label>
      <TrialPanel<Board>
        {...props}
        key={shop.id}
        company={shop.company}
        scope={{ warehouse, shop: shop.id, terminal }}
        op="retail"
      >
        {({ enabled, docs, batches, dispatch, clearing, currency, digits, handover, depositAccounts }, edit) => {
          const previous = docs.find((d) => d.id === handover && d.kind === 't.shift' && d.stage === 'SEALED');
          const shift = docs.find(
            (d) => d.kind === 't.shift' && ['OPEN', 'COUNTED', 'DIFFERENCE'].includes(d.stage),
          );
          const inTransit = docs.some((d) => d.kind === 't.tillOut' && d.stage === 'SENT');
          const targets = items.filter((r) => r.kind === 'cash' && depositAccounts?.includes(r.id));
          const counting = enabled && !inTransit && shift?.stage === 'OPEN' && shift.counter && pos;
          const open = counting && !shift.recount;
          const act = (d: Ticket, task: string, label: string) => (
            <button onClick={() => edit({ doc: d, task, label })}>{label}</button>
          );
          return (
            <>
              <section className="box">
                <header>
                  <h2>
                    {w.data.name} · {currency}
                  </h2>
                  <span className="tag">
                    {shift
                      ? shift.recount && shift.stage === 'OPEN'
                        ? '待重新点收'
                        : names[shift.stage]
                      : '未开班'}
                  </span>
                </header>
                <div className="tiles">
                  {enabled && !shift && pos && (
                    <button
                      onClick={() =>
                        edit({
                          label: previous ? '接班开班' : '开班',
                          task: 'openShift',
                          doc: previous,
                          form: (
                            <label>
                              {previous && <span>接收上一封班 {previous.code} · 版本 {previous.version}，请独立点清现金</span>}
                              实收备用金
                              <input name="float" inputMode="decimal" required />
                            </label>
                          ),
                        })
                      }
                    >
                      {previous ? '接班开班' : '开班'}
                    </button>
                  )}
                  {enabled && pos && (
                    <button
                      onClick={() =>
                        edit({
                          label: '申请补货',
                          task: 'restock',
                          form: (
                            <>
                              <Choice
                                label="成品"
                                name="sku"
                                rows={items.filter((r) => r.kind === 'sku' && r.data.use === '包装成品')}
                              />
                              {quantity}
                              <label>
                                期望日期
                                <input name="date" required type="date" />
                              </label>
                              {reference}
                            </>
                          ),
                        })
                      }
                    >
                      申请补货
                    </button>
                  )}
                  {inTransit && <p role="status">交存待核收，收银与点收交班暂停。核收后请刷新。</p>}
                  {open && targets.length > 0 && items.some(r => r.id === location && r.rights.includes('attachment')) && (
                    <button onClick={() => edit({
                      label: '交存现金', task: 'sendTill', doc: shift, fileScope: location,
                      form: (
                        <>
                          <Choice name="destination" label="交存账户" rows={targets} />
                          <label>交存金额<input required name="amount" inputMode="decimal" /></label>
                          {reference}
                        </>
                      ),
                    })}>交存现金</button>
                  )}
                  {counting && (
                    <button
                      onClick={() =>
                        edit({
                          label: '点收交班',
                          task: 'countShift',
                          doc: shift,
                          form: actual,
                          fileScope: location,
                          optionalFile: true,
                        })
                      }
                    >
                      点收交班
                    </button>
                  )}
                  {enabled && lead && shift?.relief && (
                    <button onClick={() => edit({
                      label: '指定代点', task: 'relieveShift', doc: shift, fileScope: location,
                      form: (
                        <label>
                          代点人（仅可清点，须另行复核封班）
                          <select required name="assignee" defaultValue="">
                            <option value="" disabled>请选择代点人</option>
                            {shift.relief?.map(u => <option key={u.id} value={u.id}>{u.label}</option>)}
                          </select>
                        </label>
                      ),
                    })}>指定代点</button>
                  )}
                  {enabled && shift?.stage === 'DIFFERENCE' && lead && !shift.own && !shift.counter && !shift.relief && (
                    <button
                      onClick={() =>
                        edit({
                          label: '退回复点',
                          task: 'requestRecount',
                          doc: shift,
                          fileScope: location,
                        })
                      }
                    >
                      退回复点
                    </button>
                  )}
                  {enabled && shift?.stage === 'COUNTED' && lead && !shift.own && !shift.counter && !shift.relief && (
                    <button
                      onClick={() =>
                        edit({
                          label: '复点封班',
                          task: 'sealShift',
                          doc: shift,
                          form: actual,
                        })
                      }
                    >
                      复点封班
                    </button>
                  )}
                </div>
                {shift?.stage === 'DIFFERENCE' && (
                  <p role="alert">首点存在盘差，请先独立核对原班次记录和凭证。</p>
                )}
              </section>
              {open && (
                <section className="box">
                  <h2>可售整包</h2>
                  {!batches.length && <p>当前库位没有可售批次。</p>}
                  {batches.flatMap((b) =>
                    shelf
                      .filter((p) => p.data.sku === b.sku && b.qty >= Number(b.ratio))
                      .map((p) => {
                        const label =
                          (items.find((r) => r.id === b.sku)?.data.name || p.code) + ' · ' + b.code;
                        return (
                          <div key={p.id + b.lot}>
                            <strong>{label}</strong>
                            <p>
                              每枚 {p.data.retailPrice} {currency} · 每包 {b.ratio} 枚 · 可售{' '}
                              {Math.floor(b.qty / Number(b.ratio))} 包 · 到期 {b.expires}
                            </p>
                            <button
                              onClick={() =>
                                edit({
                                  label: '开票预留',
                                  task: 'ticket',
                                  body: { lot: b.lot, shelf: p.id, electronic: '0' },
                                  form: (
                                    <>
                                      <p>
                                        {label} · 每包 {b.ratio} 枚
                                      </p>
                                      {quantity}
                                      {reference}
                                      <label>
                                        实收现金
                                        <input required inputMode="decimal" name="tender" />
                                      </label>
                                      {clearing && (
                                        <label>
                                          电子支付金额
                                          <input
                                            required
                                            inputMode="decimal"
                                            name="electronic"
                                            defaultValue="0"
                                          />
                                        </label>
                                      )}
                                    </>
                                  ),
                                })
                              }
                            >
                              开票预留
                            </button>
                          </div>
                        );
                      }),
                  )}
                </section>
              )}
              <h2>班次与单据</h2>
              {docs.map((d) => (
                <article className="box" key={d.id}>
                  <header>
                    <strong>
                      {names[d.kind]} · {d.code}
                    </strong>
                    <span className="tag">
                      {d.transfer ? (d.stage === 'SENT' ? '在途待核收' : '已核收') : d.paid
                        ? '已退款'
                        : d.shortage
                          ? d.stage === 'PENDING'
                            ? '待核实找回'
                            : '已核实找回'
                          : d.custody && d.stage !== 'CUSTODY'
                            ? '已退交'
                            : d.restock && d.stage === 'CLOSED'
                              ? '已签清'
                              : d.kind === 't.restockOut'
                                ? '在途'
                                : names[d.stage]}
                    </span>
                  </header>
                  {d.transfer && (
                    <>
                      <p>{d.transfer.destination} · {d.transfer.external}</p>
                      {enabled && d.transfer.canReceive && (
                        <button onClick={() => edit({
                          doc: d, task: 'receiveTill', label: '核收交存', fileScope: location,
                          form: (
                            <>
                              <p>{d.code} · {d.transfer?.destination} · {d.transfer?.external}</p>
                              <label>实收金额<input required name="actual" inputMode="decimal" /></label>
                              {reference}
                            </>
                          ),
                        })}>核收交存</button>
                      )}
                    </>
                  )}
                  {d.restock && (
                    <p>
                      {d.restock.product} · 每包 {d.restock.pieces} 枚 · 补货仓 {d.restock.supply}
                      <br />
                      期望到货 {d.restock.date} · 申请编号 {d.restock.request}
                      {d.restock.batch && (
                        <>
                          <br />
                          来源批次 {d.restock.batch} · 流水 {d.restock.external}
                        </>
                      )}
                      {d.restock.outstanding !== undefined && <> · 待签收 {d.restock.outstanding} 枚</>}
                      {d.restock.blocked && (
                        <strong>
                          {d.restock.receivable
                            ? ' · 短少待核，仅可签收已找回的 ' + d.restock.receivable + ' 枚'
                            : ' · 短少待核，暂停签收'}
                        </strong>
                      )}
                      {d.restock.status && (
                        <> · {d.restock.status === 'AVAILABLE' ? '已入可售库存' : '已隔离，禁止销售'}</>
                      )}
                    </p>
                  )}
                  {d.shortage && (
                    <p>
                      {d.shortage.product} · 来源批次 {d.shortage.batch} · 发运流水 {d.shortage.sent} · 凭据{' '}
                      {d.shortage.external} · 本单不变动库存
                    </p>
                  )}
                  {d.custody && (
                    <p>
                      {d.custody.product} · 来源批次 {d.custody.batch} · 凭据 {d.custody.external} ·
                      未计入门店库存
                    </p>
                  )}
                  {d.qty && (
                    <p>
                      数量 {d.qty} 枚　{d.amount && '金额 ' + money(d.amount, digits)}　
                      {d.change && '找零 ' + money(d.change, digits)}
                    </p>
                  )}
                  {enabled && (
                    <div className="tiles">
                      {!inTransit && d.failure === 'request' && <button onClick={() => edit({
                        label: '申请作废失败支付', task: 'requestFailedVoid', doc: d, fileScope: location,
                      })}>申请作废失败支付</button>}
                      {!inTransit && d.failure === 'confirm' && <button onClick={() => edit({
                        label: '复核失败支付并解占', task: 'confirmFailedVoid', doc: d, fileScope: location,
                      })}>复核失败支付并解占</button>}
                      {!inTransit && d.failure === 'withdraw' && act(d, 'withdrawFailedVoid', '撤回作废申请')}
                      {!inTransit && d.failure === 'refundRequest' && <button onClick={() => edit({
                        label: '申请作废已退款小票', task: 'requestRefundVoid', doc: d, fileScope: location,
                      })}>申请作废已退款小票</button>}
                      {!inTransit && d.failure === 'refundConfirm' && <button onClick={() => edit({
                        label: '复核原路退款并解占', task: 'confirmRefundVoid', doc: d, fileScope: location,
                      })}>复核原路退款并解占</button>}
                      {!inTransit && d.failure === 'refundWithdraw' && act(d, 'withdrawRefundVoid', '撤回退款作废申请')}
                      {d.pendingFailure && d.stage === 'VERIFY' && (
                        <span>{d.pendingRefund ? '等待独立核对原路退款凭证' : '等待独立核对支付失败凭证'}</span>
                      )}
                      {open && d.own && !d.pendingFailure && d.kind === 't.ticket' && ['VERIFY', 'HELD'].includes(d.stage) && (
                        <>
                          {act(d, 'checkout', '核验结账')}
                          {act(d, 'voidTicket', '作废小票')}
                        </>
                      )}
                      {lead && !d.own && d.kind === 't.restock' && d.stage === 'PENDING' && (
                        <>
                          {act(d, 'approveRestock', '核准补货')}
                          {act(d, 'rejectRestock', '驳回补货')}
                        </>
                      )}
                      {d.kind === 't.restock' && d.stage === 'APPROVED' && (
                        <>
                          {lead && !d.own && act(d, 'cancelRestock', '撤销未发补货')}
                          {!dispatch.some((row) => row.request === d.id) && (
                            <p>
                              当前没有可发运批次。请由独立发运人核对仓位权限、整单数量、有效期和召回状态。
                            </p>
                          )}
                          {dispatch
                            .filter((row) => row.request === d.id)
                            .map((row) => (
                              <button
                                key={row.lot + row.location}
                                onClick={() =>
                                  edit({
                                    doc: d,
                                    task: 'sendStock',
                                    label: '发运补货',
                                    body: { lot: row.lot, location: row.location, qty: d.qty },
                                    form: (
                                      <>
                                        <p>
                                          {d.restock?.product} · {row.bin} · {row.code} · 整单 {d.qty} 枚
                                        </p>
                                        {reference}
                                      </>
                                    ),
                                  })
                                }
                              >
                                发运补货 · {row.bin} · {row.code} · 有效期至 {row.expires} · 可用 {row.qty} 枚
                              </button>
                            ))}
                        </>
                      )}
                      {d.canRecordExcess && (
                        <button
                          onClick={() =>
                            edit({
                              doc: d,
                              task: 'recordExcess',
                              label: '登记超收保管',
                              fileScope: location,
                              form: (
                                <>
                                  <p>只登记多到的整包货物。请单独存放，不可销售或入账。</p>
                                  {quantity}
                                  {reference}
                                </>
                              ),
                            })
                          }
                        >
                          登记超收保管
                        </button>
                      )}
                      {d.kind === 't.shopExcess' &&
                        d.stage === 'CUSTODY' &&
                        lead &&
                        !d.own &&
                        items.some((r) => r.id === location && r.rights.includes('attachment')) && (
                          <button
                            onClick={() =>
                              edit({
                                doc: d,
                                task: 'returnExcess',
                                label: '确认退交',
                                fileScope: location,
                                form: (
                                  <>
                                    <p>请核对退交凭据，整单退交 {d.qty} 枚。</p>
                                    {reference}
                                  </>
                                ),
                              })
                            }
                          >
                            确认退交
                          </button>
                        )}
                      {d.kind === 't.shopShortage' &&
                        d.stage === 'PENDING' &&
                        lead &&
                        !d.own &&
                        items.some((r) => r.id === location && r.rights.includes('attachment')) && (
                          <button
                            onClick={() =>
                              edit({
                                doc: d,
                                task: 'confirmFound',
                                label: '核实找回',
                                fileScope: location,
                                form: (
                                  <>
                                    <p>
                                      同批次尚有 {d.shortage?.missing}{' '}
                                      枚待核。按整包实点并上传本次找回凭据，核实后仍需签收。
                                    </p>
                                    <label>
                                      本次找回数量（枚）
                                      <input
                                        type="number"
                                        name="qty"
                                        min={d.shortage?.pieces}
                                        step={d.shortage?.pieces}
                                        max={d.shortage?.missing}
                                        required
                                      />
                                    </label>
                                    {reference}
                                  </>
                                ),
                              })
                            }
                          >
                            核实找回
                          </button>
                        )}
                      {d.restock?.canReceive &&
                        !d.restock.blocked &&
                        items.some((r) => r.id === location && r.rights.includes('attachment')) && (
                          <button
                            onClick={() =>
                              edit({
                                doc: d,
                                task: 'reportShortage',
                                label: '登记短少',
                                fileScope: location,
                                form: (
                                  <>
                                    <p>
                                      请先签收实到部分。登记剩余 {d.restock?.outstanding}{' '}
                                      枚全部短少后暂停签收，货物仍在途。
                                    </p>
                                    <input type="hidden" name="qty" value={d.restock?.outstanding} />
                                    {reference}
                                  </>
                                ),
                              })
                            }
                          >
                            登记短少
                          </button>
                        )}
                      {d.restock?.canReceive && (
                        <button
                          onClick={() =>
                            edit({
                              doc: d,
                              task: 'receiveStock',
                              label: '签收补货',
                              form: (
                                <>
                                  <p>
                                    请按每包 {d.restock?.pieces}{' '}
                                    枚清点。短少、破损或拒收部分请保留在途，核查后再处理。超收部分另行保管。
                                  </p>
                                  <label>
                                    实收数量（枚）
                                    <input
                                      name="qty"
                                      type="number"
                                      min={d.restock?.pieces}
                                      max={d.restock?.receivable}
                                      step={d.restock?.pieces}
                                      required
                                    />
                                  </label>
                                  {reference}
                                </>
                              ),
                            })
                          }
                        >
                          签收补货
                        </button>
                      )}
                      {open && d.kind === 't.retail' && !d.pending && !!d.remaining && (
                        <button
                          onClick={() =>
                            edit({
                              doc: d,
                              task: 'returnTicket',
                              label: '申请退货',
                              form: (
                                <>
                                  <p>尚可退 {d.remaining} 枚</p>
                                  {quantity}
                                  {reference}
                                </>
                              ),
                              fileScope: location,
                            })
                          }
                        >
                          申请退货
                        </button>
                      )}
                      {lead && !d.own && d.kind === 't.shopReturn' && d.stage === 'PENDING' && (
                        <>
                          {w.rights.includes('post') && act(d, 'authorizeBack', '核准退货')}
                          {act(d, 'rejectBack', '驳回退货')}
                        </>
                      )}
                      {open &&
                        !d.paid &&
                        d.kind === 't.retailBack' &&
                        ['pay', 'treasury'].every((k) => w.rights.includes(k)) && (
                          <button
                            onClick={() =>
                              edit({
                                doc: d,
                                task: 'payBack',
                                label: '核对退款',
                                form: reference,
                                fileScope: location,
                              })
                            }
                          >
                            核对退款
                          </button>
                        )}
                    </div>
                  )}
                </article>
              ))}
            </>
          );
        }}
      </TrialPanel>
    </>
  );
}
