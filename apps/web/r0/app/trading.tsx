import { useCommandIntent } from './use-command-intent';
import { useEffect, useState, FormEvent } from 'react';
import { Fields, Snapshot, resolveIntent, request, useOffline, when, download } from './client';

const recipes: Record<string, string[][]> = {
  purchase: [
    ['request', '采购申请', 'buy', '', 'project feed quantity'],
    ['approveRequest', '核准申请', 'confirm', 'request:PENDING'],
    ['order', '转采购订单', 'buy', 'request:APPROVED', 'party kg price gross tax freight file'],
    ['approveOrder', '批准订单', 'confirm', 'order:PENDING'],
    ['arrival', '到货保管', 'receive', 'order:APPROVED', 'location production kg external'],
    ['inspectBuy', '记录合格量', 'inspect', 'arrival:CUSTODY', 'kg file'],
    ['accept', '验收入库', 'accept', 'arrival:CHECKED'],
    ['returnCustody', '拒收或超收退交', 'receive', 'arrival:POSTED', 'external'],
    ['purchaseBack', '验后退采', 'buy', 'receipt:POSTED', 'kg external file'],
  ],
  processing: [
    ['transfer', '仓间调拨', 'dispatch', '', 'lot destination kg'],
    ['transferOut', '批准并发运', 'confirm', 'transfer:PENDING'],
    ['transferIn', '调入签收', 'receive', 'transferOut:POSTED', 'kg external'],
    ['count', '饲料实盘', 'stock', '', 'lot kg file'],
    ['approveCount', '复核盘点', 'confirm', 'count:PENDING'],
    ['rejectCount', '驳回盘点', 'confirm', 'count:PENDING'],
    ['recall', '冻结并召回', 'release', '', 'lot external'],
    ['notifyRecall', '登记召回通知', 'release', 'recall:POSTED', 'ticket external file'],
    ['ackRecall', '核验通知回执', 'release', 'recallNotice:PENDING'],
    ['requestRecovery', '申请追收核结', 'release', 'recall:POSTED', 'external file'],
    ['verifyRecovery', '复核追收', 'release', 'recovery:PENDING'],
    ['issue', '仓库发料', 'post', '', 'lot flock kg'],
    ['fieldReceive', '场端签领', 'consume', 'issue:POSTED', 'kg'],
    ['consume', '实际耗用', 'consume', 'fieldReceive:POSTED', 'kg'],
    ['restore', '退料至待检', 'consume', 'fieldReceive:POSTED', 'kg'],
    ['cost', '批次核价', 'cost', '', 'flock production zero file'],
    ['approveCost', '复核成本', 'cost', 'cost:PENDING'],
    ['postPack', '复核包装入库', 'confirm', 'work:PENDING'],
    ['rejectPack', '驳回包装单', 'confirm', 'work:PENDING'],
    ['pack', '提交包装单', 'packaging', '', 'lot sku target qty loss external'],
  ],
  sales: [
    ['sale', '按价目开单', 'sell', '', 'priceId qty external'],
    ['approveSale', '批准销售单', 'confirm', 'sale:PENDING'],
    ['reserve', '整包预留', 'post', 'sale:APPROVED', 'lot qty'],
    ['cancel', '释放预留', 'post', 'reserve:POSTED', 'qty'],
    ['load', '配车装车', 'post', 'reserve:POSTED', 'driver vehicle qty external'],
    ['ship', '复核发车', 'deliver', 'load:PENDING'],
    ['signed', '签收确认', 'deliver', 'ship:POSTED', 'qty external file'],
    ['back', '拒收回库', 'deliver', 'ship:POSTED', 'qty external file'],
    ['return', '退货隔离', 'sell', 'signed:POSTED', 'qty external file'],
    ['discount', '非实物折让', 'sell', 'signed:POSTED', 'amount external file'],
  ],
  finance: [
    ['approveReturn', '复核退货或折让', 'treasury', 'adjust:PENDING'],
    ['open', '资金期初', 'treasury', '', 'account amount file'],
    ['approveOpen', '复核期初', 'treasury', 'open:PENDING'],
    ['payment', '申请收付', 'treasury', 'debt', 'account amount'],
    ['approvePayment', '复核收付', 'treasury', 'payment:PENDING'],
    ['decline', '退回申请', 'treasury', 'payment:PENDING'],
    ['execute', '确认实收付', 'pay', 'payment:APPROVED', 'amount external file'],
    ['reverseApply', '原收付冲销申请', 'reverse', 'payment:POSTED'],
    ['rejectReverse', '驳回冲销', 'reverse', 'reverseApply:PENDING'],
    ['reversePayment', '复核执行冲销', 'reverse', 'reverseApply:PENDING', 'external file'],
    ['month', '月结预览', 'settle', '', 'period cash file'],
    ['sealMonth', '复核封存', 'settle', 'month:PENDING'],
    ['reopen', '申请反结', 'reverse', 'month:SEALED'],
    ['approveReopen', '批准反结', 'reverse', 'reopen:PENDING'],
  ],
};
const names: Fields = {
  transfer: '调拨申请',
  transferOut: '调拨发运',
  transferIn: '调入签收',
  count: '实盘',
  loss: '盘亏',
  recall: '召回',
  recallNotice: '召回通知',
  recovery: '实物追收核对',
  CLOSED: '已结案',
  adjust: '逆向申请',
  request: '采购申请',
  order: '采购订单',
  arrival: '到货保管',
  receipt: '合格验收',
  custodyBack: '退交',
  purchaseBack: '退采',
  open: '资金期初',
  payment: '收付核销',
  reverseApply: '冲销申请',
  reversePayment: '冲销回执',
  issue: '领料发出',
  fieldReceive: '场端签领',
  consume: '实际耗用',
  restore: '退料',
  cost: '批次核价',
  work: '包装复核',
  pack: '包装',
  sale: '销售订单',
  reserve: '预留',
  cancel: '释放预留',
  load: '装车',
  ship: '在途交运',
  signed: '配送签收',
  back: '拒收回库',
  return: '退货',
  discount: '折让',
  month: '月结',
  reopen: '反结',
  PENDING: '待复核',
  CUSTODY: '待检验',
  CHECKED: '待验收',
  APPROVED: '已核准',
  POSTED: '已过账',
  SEALED: '已封存',
  REOPENED: '已反结',
  DISPATCHED: '已发车',
  VOID: '已退回',
  CASH: '资金余额',
  AP: '应付',
  AR: '应收',
  inventory: '存货含在途',
  SALES: '签收净收入',
  COGS: '销货成本',
  gross: '直接毛利',
  DUE_IN: '应退回',
  DUE_OUT: '待退款',
  TRANSIT: '在途',
  FIELD: '场存',
  CROP: '在养成本',
  STOCK: '仓存',
  OPEN: '期初',
  LOSS: '损失',
};
const labels: Fields = {
  destination: '调入仓库位',
  project: '所属项目',
  party: '供应商',
  feed: '饲料 SKU',
  quantity: '申请数量（采购单位）',
  price: '含税单价 / kg',
  gross: '价税合计',
  tax: '其中不可抵扣税',
  freight: '应付同一供方的运费',
  location: '到货库位',
  production: '生产日',
  kg: '数量（kg）',
  qty: '数量（枚）',
  loss: '正常损耗（枚）',
  target: '成品库位',
  lot: '批次及库位',
  flock: '在养鸡群',
  zero: '据实核准零成本',
  file: '凭据（PDF 或图片）',
  priceId: '客户价目',
  sku: '成品 SKU',
  driver: '配送员',
  vehicle: '车辆',
  external: '外部凭据或业务单号',
  ticket: '去向原单（按召回编号选择）',
  account: '结算账户',
  amount: '本币金额',
  period: '会计期间',
  cash: '现金实盘合计',
};
type Document = {
  id: string;
  code: string;
  kind: string;
  version: number;
  stage: string;
  changed_at: string;
  open?: string;
  data: {
    allocations?: { debt: string; amount: string }[];
    qty?: number;
    proof: string;
    file?: string;
    ref?: string;
    trade: Fields;
    sku?: string;
    summary?: Fields;
  };
};
type Board = {
  docs: Document[];
  digits: number;
  currency: string;
  day: string;
  lots: Fields[];
  traces: {
    code: string;
    source: string;
    lots: { code: string; qty: number }[];
    sales: {
      id: string;
      code: string;
      party: string;
      qty: number;
      notice: string;
      retail: boolean;
      original: number;
    }[];
  }[];
  flocks: Fields[];
  totals?: Fields;
  facts?: Fields[];
};
function money(value: string, digits: number) {
  const n = BigInt(value);
  const p = (n < BigInt(0) ? -n : n).toString().padStart(digits + 1, '0');
  return (n < BigInt(0) ? '-' : '') + (digits ? p.slice(0, -digits) + '.' + p.slice(-digits) : p);
}
export function TradingDesk({
  snap,
  company,
  tab,
  report,
  showHistory,
}: {
  showHistory: (row: Snapshot['items'][number]) => void;
  snap: Snapshot;
  company: string;
  tab: string;
  report: (e: unknown) => void;
}) {
  const warehouses = snap.items.filter(
    (r) => r.kind === 'warehouse' && r.active && (!company || r.company === company),
  );
  const [id, choose] = useState(warehouses[0]?.id || ''),
    [board, set] = useState<Board>(),
    [task, start] = useState(''),
    [busy, working] = useState(false),
    [message, say] = useState(''),
    [search, find] = useState('');
  const w = warehouses.find((r) => r.id === id);
  const offline = useOffline();
  const key = 'r2-intent-' + snap.me.id + '-' + id;
  const { ready, pending: intent, clear, send } = useCommandIntent(key, report);
  useEffect(() => {
    let live = true;
    if (id)
      request<Board>('tradeBoard', { warehouse: id })
        .then((v) => {
          if (live) {
            set(v);
          }
        })
        .catch(report);
    return () => {
      live = false;
    };
  }, [id, key, report]);
  if (!w) return <p className="box">需要已核准仓库及相应范围授权。</p>;
  const org = w.company,
    options = recipes[tab].filter(
      ([action, , role]) =>
        w.rights.includes(role) &&
        (!['reverseApply', 'rejectReverse', 'reversePayment'].includes(action) ||
          (w.rights.includes('treasury') && (action !== 'reversePayment' || w.rights.includes('pay')))) &&
        (action !== 'approveSale' || w.rights.includes('sell')) &&
        (action !== 'approveOrder' || w.rights.includes('buy')) &&
        (!['postPack', 'accept', 'approveCount', 'transferOut', 'transferIn'].includes(action) ||
          w.rights.includes('post')),
    );
  const active = options.find(([k]) => k === task);
  const item = (id?: string) => snap.items.find((r) => r.id === id);
  const currency = board?.currency || '';
  const format = (v: string) => money(v, board?.digits || 0);
  const docs = board?.docs || [];
  const label = (d: Document) =>
    names[d.kind.slice(2)] +
    ' · ' +
    d.code +
    ' · ' +
    names[d.stage] +
    (d.open ? ' · 未清 ' + format(d.open) : '');
  const source = active?.[3];
  const allowed = docs.filter((d) =>
    source === 'debt' ? d.open && BigInt(d.open) > BigInt(0) : source === d.kind.slice(2) + ':' + d.stage,
  );
  const fields = (active?.[4] || '').split(' ').filter(Boolean);
  const rows = docs.filter(
    (d) =>
      (tab === 'finance' ||
        (tab === 'purchase'
          ? ['receipt', 'request', 'order', 'arrival', 'purchaseBack', 'custodyBack']
          : tab === 'processing'
            ? [
                'transfer',
                'transferOut',
                'transferIn',
                'count',
                'loss',
                'recall',
                'recallNotice',
                'recovery',
                'issue',
                'fieldReceive',
                'consume',
                'restore',
                'cost',
                'work',
                'pack',
              ]
            : ['sale', 'reserve', 'cancel', 'load', 'ship', 'signed', 'back', 'discount', 'return']
        ).includes(d.kind.slice(2))) &&
      [label(d), item(d.data.sku)?.data.name, d.data.trade.external, item(d.data.trade.party)?.data.name]
        .join(' ')
        .includes(search.trim()),
  );
  function choices(k: string): string[][] | undefined {
    if (k === 'ticket')
      return board?.traces.flatMap((t) =>
        t.sales
          .filter((s) => !s.notice)
          .map((s): string[] => [
            s.id,
            t.code +
              ' · ' +
              s.code +
              ' · ' +
              (item(s.party)?.data.name || (s.retail ? '门店' : '客户')) +
              ' · 待追回 ' +
              s.qty +
              ' 枚',
          ]),
      );
    if (k === 'flock') return board?.flocks.map((f) => [f.id, f.code + ' · ' + item(f.house)?.data.name]);
    if (k === 'destination')
      return snap.items
        .filter(
          (r) =>
            r.active &&
            r.kind === 'location' &&
            r.company === org &&
            item(r.data.zone)?.data.warehouse !== id &&
            item(r.data.zone)?.data.purpose === '原料',
        )
        .map((r) => [r.id, item(item(r.data.zone)?.data.warehouse)?.data.name + ' · ' + r.data.name]);
    if (k === 'lot' && task === 'recall')
      return board?.lots
        .filter((l, i, v) => l.unit === '枚' && v.findIndex((r) => r.lot === l.lot) === i)
        .map((l) => [l.lot + '|' + l.location, l.code + ' · ' + item(l.sku)?.data.name]);
    if (k === 'lot')
      return board?.lots
        .filter(
          (l) =>
            (task === 'pack' && l.wip && l.status === 'QUARANTINE') ||
            (l.status === 'AVAILABLE' &&
              (['issue', 'count', 'transfer'].includes(task)
                ? l.unit === 'g'
                : task === 'pack'
                  ? item(l.sku)?.data.use === '原料蛋'
                  : Number(l.saleable) > 0)),
        )
        .map((l) => [
          l.lot + '|' + l.location,
          l.code +
            ' · ' +
            item(l.sku)?.data.name +
            (l.wip ? ' · 在制续包 · ' : ' · ') +
            item(l.location)?.data.name +
            ' · ' +
            l.qty +
            l.unit +
            ' · ' +
            l.expires,
        ]);
    const kind = (
      {
        party: 'supplier',
        account: 'cash',
        project: 'project',
        sku: 'sku',
        feed: 'sku',
        target: 'location',
        location: 'location',
        priceId: 'price',
        driver: 'driver',
        vehicle: 'vehicle',
      } as Fields
    )[k];
    if (!kind) return;
    return snap.items
      .filter(
        (r) =>
          r.company === org &&
          r.active &&
          r.kind === kind &&
          (kind !== 'sku' || r.data.use === (k === 'feed' ? '采购及生产领用' : '包装成品')) &&
          (kind !== 'location' ||
            (item(r.data.zone)?.data.warehouse === id &&
              item(r.data.zone)?.data.purpose === (k === 'target' ? '成品' : '原料'))),
      )
      .map((r) => [
        r.id,
        r.data.name +
          ' · ' +
          r.code +
          (k === 'priceId'
            ? ' · ' + item(r.data.customer)?.data.name + ' ' + r.data.unitPrice + ' / 枚'
            : ''),
      ]);
  }
  async function evidence(d: Document) {
    try {
      const f = await request('file', { id: d.data.file, document: d.id });
      download(
        new Blob([Uint8Array.from(atob(f.bytes), (v) => v.charCodeAt(0))], { type: f.mime }),
        d.code + '.' + f.mime.split('/')[1],
      );
    } catch (e) {
      report(e);
    }
  }
  async function reload() {
    set(await request<Board>('tradeBoard', { warehouse: id }));
  }
  async function lookup() {
    if (!navigator.onLine || busy) return;
    try {
      const receipt = await resolveIntent(intent);
      say(receipt.message);
      if (receipt.resolved) {
        await clear();
        start('');
      }
      await reload();
    } catch (e) {
      report(e);
    }
  }
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!ready || !navigator.onLine || intent || busy) return;
    const fd = new FormData(e.currentTarget),
      d = allowed.find((o) => o.id === fd.get('id'));
    const data: Record<string, unknown> = {
      op: 'trade',
      warehouse: id,
      task,
      id: d?.id,
      version: d?.version,
      proof: fd.get('proof'),
    };
    working(true);
    say('');
    try {
      const result = await send(async () => {
        if (task === 'payment') {
          const lines = allowed
            .filter((row) => String(fd.get('allocate-' + row.id) || '').trim())
            .map((row) => ({
              id: row.id,
              version: row.version,
              amount: String(fd.get('allocate-' + row.id)).trim(),
            }));
          if (!lines.length) throw Error('至少分配一张债项');
          data.allocations = lines;
        }
        for (const k of fields) {
          const value = fd.get(k);
          if (k === 'file' && value instanceof File) {
            if (!value.size || value.size > 2097152) throw Error('请选择 2 MB 以内凭据');
            const content = await new Promise<string>((resolve, reject) => {
              const r = new FileReader();
              r.onload = () => resolve(String(r.result).split(',')[1]);
              r.onerror = () => reject(Error('读取失败'));
              r.readAsDataURL(value);
            });
            data.file = (await request('upload', { company: org, content })).id;
          } else if (k === 'lot') {
            [data.lot, data.location] = String(value).split('|');
          } else
            data[k === 'feed' ? 'sku' : k === 'destination' ? 'target' : k] = ['qty', 'loss'].includes(k)
              ? Number(value)
              : k === 'zero'
                ? !!value
                : value;
        }
        return data;
      });
      say(result.code + ' · ' + names[result.stage]);
      start('');
      await reload();
    } catch (error) {
      say(error instanceof Error ? error.message : '请查回执');
      report(error);
    } finally {
      working(false);
    }
  }
  return (
    <div className="pilot">
      {offline && <p role="alert" className="bad">网络已断开，已暂停提交。恢复后请先核对回执。</p>}
      <div className="tools">
        <label>
          履约仓库
          <select
            value={id}
            disabled={busy}
            onChange={(e) => {
              set(undefined);
              choose(e.target.value);
              start('');
              say('');
            }}
          >
            {warehouses.map((o) => (
              <option key={o.id} value={o.id}>
                {o.data.name} · {o.code}
              </option>
            ))}
          </select>
        </label>
        <button disabled={busy} onClick={() => reload().catch(report)}>
          更新单据
        </button>
        {intent && (
          <button className="main" disabled={offline || busy} onClick={lookup}>
            查上次回执
          </button>
        )}
      </div>
      {message && (
        <p role="status" className="note">
          {message}
        </p>
      )}
      {board && (
        <>
          {tab === 'finance' && board.totals && (
            <>
              <p>
                {board.day} · {currency} · 本公司累计经营子账，含全部授权仓。仅登记已发生的收付。
              </p>
              <section className="metrics">
                {[
                  'CASH',
                  'AP',
                  'AR',
                  'inventory',
                  'SALES',
                  'COGS',
                  'gross',
                  'TRANSIT',
                  'DUE_IN',
                  'DUE_OUT',
                ].map((k) => (
                  <div className="box" key={k}>
                    <small>{names[k]}</small>
                    <strong>{format(board.totals![k])}</strong>
                  </div>
                ))}
              </section>
            </>
          )}
          <section className="box">
            <h2>业务办理</h2>
            {tab === 'purchase' && (
              <small>订单按 kg 计价，填报含税金额。仅支持同一供方承担、已确定的运费及不可抵扣税。</small>
            )}
            {tab === 'processing' && (
              <small>饲料收发和实盘按 kg，包装按枚。待检批请在库存与质检办理放行。</small>
            )}
            <div className="tools">
              {options.map(([key, label]) => (
                <button
                  key={key}
                  className={key === task ? 'main' : ''}
                  disabled={busy || !!intent}
                  onClick={() => start(key)}
                >
                  {label}
                </button>
              ))}
            </div>
            {!options.length && <p>当前仓库未授予办理权限</p>}
            {active && (
              <form key={task} onSubmit={submit}>
                <h3>
                  {active[1]} · {currency}
                </h3>
                <div className="formgrid">
                  {source === 'debt' && (
                    <fieldset className="span">
                      <legend>分配明细 · 同一往来单位、同类单据，未分配的留空</legend>
                      {!allowed.length && <p>本仓暂无可分配债项</p>}
                      {allowed.map((row) => (
                        <label key={row.id}>
                          {item(row.data.trade.party)?.data.name} · {label(row)}
                          <input name={'allocate-' + row.id} inputMode="decimal" placeholder="本次核销金额" />
                        </label>
                      ))}
                      <small>分配合计须等于下方本币金额，一笔收付只登记一个银行回执。</small>
                    </fieldset>
                  )}
                  {source && source !== 'debt' && (
                    <label className="span">
                      来源单据
                      <select required name="id" defaultValue="">
                        <option value="">选择原单</option>
                        {allowed.map((d) => (
                          <option value={d.id} key={d.id}>
                            {label(d)}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  {fields.map((k) => {
                    const opts = choices(k);
                    return (
                      <label key={k}>
                        {labels[k]}
                        {opts ? (
                          <select name={k} required defaultValue="">
                            <option value="">请选择</option>
                            {opts.map(([id, name]) => (
                              <option value={id} key={id}>
                                {name}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <input
                            name={k}
                            required={k !== 'zero'}
                            type={
                              k === 'production'
                                ? 'date'
                                : k === 'period'
                                  ? 'month'
                                  : k === 'file'
                                    ? 'file'
                                    : k === 'zero'
                                      ? 'checkbox'
                                      : ['qty', 'loss'].includes(k)
                                        ? 'number'
                                        : 'text'
                            }
                            defaultValue={['tax', 'freight', 'loss'].includes(k) ? '0' : undefined}
                          />
                        )}
                      </label>
                    );
                  })}
                  {fields.includes('project') && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={(event) => {
                        const form = event.currentTarget.form;
                        const selected = form && new FormData(form).get('project');
                        const project = snap.items.find((row) =>
                          row.id === selected && row.kind === 'project' && row.active &&
                          row.company === org && row.rights.includes('read'));
                        if (project) showHistory(project);
                        else say('请先选择有效的所属项目');
                      }}
                    >
                      查看项目档案
                    </button>
                  )}
                  <label className="span">
                    业务说明及核验依据
                    <textarea required name="proof" maxLength={120} />
                  </label>
                </div>
                <footer>
                  <button type="button" disabled={busy} onClick={() => start('')}>
                    取消
                  </button>
                  <button className="main" disabled={!ready || offline || busy || !!intent}>
                    确认{active[1]}
                  </button>
                </footer>
              </form>
            )}
          </section>
          <section className="box">
            <header>
              <h2>原单与进度 · {rows.length}</h2>
              <input
                type="search"
                aria-label="检索业务单"
                value={search}
                placeholder="单号、品目或往来方"
                onChange={(e) => find(e.target.value)}
              />
            </header>
            {rows.map((d) => {
              const v = d.data.trade,
                kind = d.kind.slice(2);
              return (
                <details className="task" key={d.id}>
                  <summary>
                    <b>{label(d)}</b>
                    <span>
                      {item(v.party)?.data.name} {v.amount && format(v.amount) + ' ' + currency}
                    </span>
                    <time>{when(d.changed_at)}</time>
                  </summary>
                  {d.data.allocations?.map((line) => (
                    <p key={line.debt}>
                      核销 {docs.find((o) => o.id === line.debt)?.code || '原债项'} · {format(line.amount)}{' '}
                      {currency}
                    </p>
                  ))}
                  <p>
                    版本 {d.version} · {d.data.proof}　{v.external} {v.due && '到期 ' + v.due}
                  </p>
                  <p>
                    {item(d.data.sku)?.data.name}{' '}
                    {d.data.qty !== undefined &&
                      (kind === 'issue' ||
                      [
                        'count',
                        'loss',
                        'transfer',
                        'transferOut',
                        'transferIn',
                        'request',
                        'order',
                        'receipt',
                        'purchaseBack',
                        'arrival',
                        'consume',
                        'fieldReceive',
                        'restore',
                        'custodyBack',
                      ].includes(kind)
                        ? d.data.qty / 1000 + ' kg'
                        : d.data.qty + ' 枚')}
                    　{docs.find((r) => r.id === d.data.ref)?.code}
                  </p>
                  {v.remaining && <p>剩余在途 {Number(v.remaining) / 1000} kg</p>}
                  {v.bookQty && <p>账面 {Number(v.bookQty) / 1000} kg</p>}
                  {v.sold && (
                    <p>
                      召回发起时涉及 {v.affected} 批 · 净签收 {v.sold} 枚 · 在途 {v.transit} 枚
                    </p>
                  )}
                  {d.data.file && <button onClick={() => evidence(d)}>下载追收凭据</button>}
                  {v.ticketCode && <p>通知对应原单 {v.ticketCode}</p>}
                  {kind === 'recovery' && (
                    <p>
                      实物追收已列包装损耗 {v.packagingLoss} 枚、库存损耗 {v.stockLoss}{' '}
                      枚。继续隔离，处置及退款须另行办理。
                    </p>
                  )}
                  {board.traces
                    .find((t) => t.code === d.code)
                    ?.sales.map((s) => (
                      <p key={s.code}>
                        {s.retail ? '小票' : '签收单'} {s.code} · {item(s.party)?.data.name} · 原量{' '}
                        {s.original} 枚 · 待追回 {s.qty} 枚 ·{' '}
                        {s.notice === 'APPROVED' ? '通知已核验' : s.notice ? '通知待复核' : '未登记通知'}
                      </p>
                    ))}
                  {v.exception && <p className="bad">{v.exception}</p>}
                  {v.accepted && (
                    <p>
                      合格 {Number(v.accepted) / 1000} kg，拒收 {Number(v.rejected) / 1000} kg，超收保管{' '}
                      {Number(v.extra) / 1000} kg
                    </p>
                  )}
                  {v.packs && (
                    <p>
                      整包 {v.packs}，在制 {v.wip} 枚，正常损耗 {v.loss} 枚
                    </p>
                  )}
                  {v.period && d.data.summary && (
                    <p>
                      {v.period} · 现金 {format(d.data.summary.CASH)} · 应收 {format(d.data.summary.AR)} ·
                      应付 {format(d.data.summary.AP)} · 存货 {format(d.data.summary.inventory)}
                    </p>
                  )}
                  {board.facts
                    ?.filter((f) => f.doc === d.id)
                    .map((f) => (
                      <p key={f.line}>
                        {f.day} · {names[f.debit]} / {names[f.credit]}　{format(f.amount)} {currency}
                      </p>
                    ))}
                </details>
              );
            })}
            {!rows.length && <p className="empty">当前范围内没有匹配单据</p>}
          </section>
        </>
      )}
    </div>
  );
}
