'use client';
import { useCommandIntent } from './use-command-intent';
import { FormEvent, useEffect, useState } from 'react';
import { Fields, download, resolveIntent, request, useOffline, Row, Snapshot, when, title } from './client';

type DocumentRow = {
  id: string;
  author: string;
  code: string;
  stage: string;
  kind: string;
  version: number;
  data: {
    file?: string;
    qty?: number;
    day: string;
    proof?: string;
    reason?: string;
    ref?: string;
    trade: Fields;
  };
};
type Alert = {
  id: string;
  type: string;
  at: string;
  recovered: string;
  stage: string;
  notes: { code: string; proof: string; at: string }[];
};
type Card = {
  id: string;
  house: string;
  state: string;
  muted: boolean;
  value: string;
  last: string;
  count: number;
  alarms: Alert[];
  invalid: Fields[];
  hourly: Fields[];
};
type Board = {
  enabled: boolean;
  docs: DocumentRow[];
  accounts: Fields[];
  electronic: string[];
  cards: Card[];
  day: string;
  currency: string;
  digits: number;
};
type Stock = { docs: DocumentRow[]; lots: Fields[] };
type Action = [string, string, string, string, string?];
const menu: Record<string, Action[]> = {
  '31': [
    ['openShift', '开班', 'pos', 'float'],
    ['ticket', '开票暂占', 'pos', 'shelf lot qty tender electronic external'],
    ['checkout', '确认成交', 'pos', '', 'ticket:HELD,VERIFY'],
    ['voidTicket', '撤销原票', 'pos', '', 'ticket:HELD,VERIFY'],
    ['returnTicket', '申请原票退货', 'pos', 'qty external file', 'retail:POSTED'],
    ['authorizeBack', '复核入隔离', 'shopLead+post', '', 'shopReturn:PENDING'],
    ['payBack', '原路退款', 'pos+pay+treasury', 'external file', 'retailBack:POSTED'],
    ['countShift', '盲点交班', 'pos', 'actual optionalFile', 'shift:OPEN'],
    ['sealShift', '复点封班', 'shopLead', 'actual', 'shift:COUNTED,DIFFERENCE'],
    ['restock', '申请补货', 'pos', 'sku qty date external'],
    ['approveRestock', '核准补货', 'shopLead', '', 'restock:PENDING'],
    ['sendStock', '按批发运', 'dispatch', 'lot qty external', 'restock:APPROVED'],
    ['receiveStock', '签收补货', 'pos+receive', 'qty external', 'restockOut:POSTED'],
    ['recordExcess', '登记超收保管', 'pos+receive', 'qty external file', 'restockOut:CLOSED'],
    ['returnExcess', '复核全数退回', 'shopLead', 'external file', 'shopExcess:CUSTODY'],
    ['shopLoss', '申请报损', 'pos', 'lot qty file'],
    ['approveShopLoss', '复点报损', 'shopLead+post', 'qty', 'shrink:PENDING'],
  ],
  '32': [
    [
      'expense',
      '登记费用',
      'expense',
      'project party department category source date issuer voucher cap amount tax file draft',
    ],
    [
      'claim',
      '本人报销',
      'claim',
      'project department category source date issuer voucher cap amount tax file draft',
    ],
    ['profile', '登记本人收款档案', 'claim', 'alias file'],
    ['verifyProfile', '核验收款档案', 'claimReview', '', 'beneficiary:PENDING'],
    ['submitSpend', '提交草稿', 'expense|claim', '', 'spend:DRAFT'],
    ['reviewSpend', '核准金额', 'expenseReview|claimReview', 'amount reason', 'spend:PENDING'],
    ['rejectSpend', '退回申请', 'expenseReview|claimReview', '', 'spend:PENDING'],
    ['disburse', '费用付款', 'pay+treasury', 'account amount external file', 'spend:POSTED'],
    ['recoverSpend', '追回实付', 'pay+treasury+reverse', 'account amount external file', 'spend:POSTED'],
    ['wire', '发起调拨', 'funds+treasury', 'account to amount date'],
    ['approveWire', '批准占用', 'funds+treasury', '', 'wire:PENDING'],
    ['cancelWire', '撤销调拨', 'funds+treasury', '', 'wire:PENDING,APPROVED'],
    ['sendMoney', '确认转出', 'funds+treasury+pay', 'amount external file', 'wire:APPROVED'],
    ['receiveMoney', '确认到账', 'funds+treasury+pay', 'amount external file', 'wire:SENT'],
    ['refundMoney', '在途退回', 'funds+treasury+pay', 'amount external file', 'wire:SENT'],
    ['reverseApply', '原收付冲销申请', 'funds+treasury+reverse', '', 'payment:POSTED'],
    ['rejectReverse', '驳回冲销', 'funds+treasury+reverse', '', 'reverseApply:PENDING'],
    ['reversePayment', '复核执行冲销', 'funds+treasury+reverse+pay', 'external file', 'reverseApply:PENDING'],
  ],
  '36': [['ingest', '采集或补传', 'telemetry', 'sensor samples']],
};
const labels: Fields = {
  float: '期初备用金',
  shelf: '已核准价目',
  lot: '可用批次及库位',
  sku: '整包成品',
  qty: '数量（枚，按整包）',
  tender: '实收现金',
  electronic: '电子收款',
  actual: '现金实点',
  external: '业务或回执编号',
  file: '上传凭据',
  optionalFile: '差异凭据（有差异必传）',
  party: '收款供应商',
  project: '核算项目',
  amount: '金额',
  date: '业务日期',
  source: '合同、原单或行程事由',
  alias: '本人账户尾四位',
  cap: '票面总额',
  tax: '其中税额',
  issuer: '开具方',
  voucher: '票据编号',
  department: '部门或行程',
  category: '费用类别',
  reason: '部分拒绝理由（减额必填）',
  account: '资金账户',
  to: '到账账户',
  draft: '仅保存草稿',
  sensor: '设备及通道',
  samples: '原始样本（JSON 数组，最多 288 条）',
};
const kinds: Fields = {
  shift: '交班记录',
  ticket: '收银票',
  retail: '成交小票',
  voidTicket: '已撤销小票',
  shopReturn: '退货申请',
  retailBack: '隔离退回',
  retailRefund: '退款回执',
  restock: '补货申请',
  restockOut: '门店在途',
  restockIn: '门店签收',
  shopExcess: '超收隔离保管',
  excessBack: '超收退回',
  shrink: '损耗申请',
  loss: '已核损耗',
  beneficiary: '收款档案',
  wire: '资金调拨',
  sendMoney: '转出',
  receiveMoney: '到账',
  refundMoney: '退回',
  payment: '原收付',
  reverseApply: '冲销申请',
  reversePayment: '冲销回执',
  disburse: '实付',
  recoverSpend: '追回',
};
const states: Fields = {
  ...title,
  POSTED: '已记账',
  SENT: '在途',
  VOID: '作废',
  SEALED: '已封班',
  CUSTODY: '隔离保管',
  CLOSED: '已结清',
  DIFFERENCE: '差异待核',
  COUNTED: '待封班',
  HELD: '已暂占',
  VERIFY: '待查支付',
  OPEN: '待处理',
  HANDLED: '已处置',
  ACK: '已确认',
  SUPERSEDED: '已替换',
};
const name = (r?: Row) => r?.data.name || r?.code || '—';
const label = (d: DocumentRow) =>
  d.kind === 't.spend'
    ? d.data.trade.type === 'claim'
      ? '个人报销'
      : '经营费用'
    : kinds[d.kind.slice(2)] || d.code;
const allowed = (r: Row, rule: string) =>
  rule.split('|').some((choice) => choice.split('+').every((right) => r.rights.includes(right)));
export async function upload(company: string, file: File) {
  if (file.size > 2097152) throw Error('凭据不能超过 2 MB');
  const content = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = () => reject(Error('读取失败'));
    reader.readAsDataURL(file);
  });
  return (await request('upload', { company, content })).id;
}
export function ExtensionDesk({
  snap,
  company,
  tab,
  report,
}: {
  snap: Snapshot;
  company: string;
  tab: string;
  report: (e: unknown) => void;
}) {
  const moduleId = tab === 'retailDesk' ? '31' : tab === 'expenseDesk' ? '32' : '36';
  const type = moduleId === '31' ? 'shop' : moduleId === '32' ? 'warehouse' : 'company';
  const items = snap.items.filter((r) => r.active && (!company || r.company === company || r.id === company));
  const roots = items.filter(
    (r) => r.kind === type && (moduleId === '36' || menu[moduleId].some((m) => allowed(r, m[2]))),
  );
  const [value, choose] = useState('');
  const root = roots.find((r) => r.id === value) || roots[0];
  if (!root) return <p className="box">请先在主数据中心核准{title[type]}并确认操作范围。</p>;
  return (
    <div className="pilot extension">
      <div className="tools">
        <label>
          {title[type]}
          <select value={root.id} onChange={(e) => choose(e.target.value)}>
            {roots.map((r) => (
              <option key={r.id} value={r.id}>
                {name(r)} · {r.code}
              </option>
            ))}
          </select>
        </label>
      </div>
      <Panel key={root.id} root={root} snap={snap} moduleId={moduleId} report={report} />
    </div>
  );
}
function Panel({
  root,
  snap,
  moduleId,
  report,
}: {
  root: Row;
  snap: Snapshot;
  moduleId: string;
  report: (e: unknown) => void;
}) {
  const shop = moduleId === '31' ? root : undefined;
  const company = moduleId === '36' ? root.id : root.company;
  const warehouse = shop?.data.warehouse || root.id;
  const rows = snap.items.filter((r) => r.company === company);
  const item = (id?: string) => rows.find((r) => r.id === id);
  const scope = item(warehouse) || root;
  const key = 'r3-intent-' + snap.me.id + '-' + moduleId + '-' + (warehouse || company);
  const { ready, pending, clear, send: submitCommand } = useCommandIntent(key, report);
  const [desk, setDesk] = useState<Board>(),
    [stock, setStock] = useState<Stock>(),
    [supply, setSupply] = useState<Stock>();
  const [task, start] = useState(''),
    [msg, say] = useState(''),
    [busy, lock] = useState(false),
    [refresh, reload] = useState(0);
  const online = !useOffline();
  const [filter, find] = useState('');
  useEffect(() => {
    let live = true;
    async function read() {
      const [board, local, source] = await Promise.all([
        request<Board>('extensionBoard', { module: moduleId, company, warehouse }),
        moduleId !== '36' ? request<Stock>('tradeBoard', { warehouse }) : undefined,
        shop &&
        scope.rights.includes('dispatch') &&
        snap.items.some((r) => r.id === shop.data.supply && r.rights.includes('dispatch'))
          ? request<Stock>('tradeBoard', { warehouse: shop.data.supply })
          : undefined,
      ]);
      if (live) {
        setDesk(board);
        setStock(local);
        setSupply(source);
      }
    }
    read().catch((e) => {
      if (live) {
        setDesk(undefined);
        setStock(undefined);
        setSupply(undefined);
        start('');
        say('读取失败，请刷新并核对当前授权');
        report(e);
      }
    });
    return () => {
      live = false;
    };
  }, [moduleId, warehouse, company, shop, scope, key, refresh, snap, report]);
  const docs = (desk?.docs || []).filter((d) => !shop || d.data.trade.shop === shop.id);
  const fmt = (v?: string) => {
    if (v === undefined || v === '') return '—';
    const n = BigInt(v),
      k = Number(desk?.digits || 0),
      s = (n < BigInt(0) ? -n : n).toString().padStart(k + 1, '0');
    return (n < BigInt(0) ? '-' : '') + (k ? s.slice(0, -k) + '.' + s.slice(-k) : s);
  };
  const has = (rule: string) =>
    moduleId === '36' ? desk?.cards.some((c) => allowed(item(c.house) || root, rule)) : allowed(scope, rule);
  const actions = menu[moduleId].filter((a) => has(a[2]));
  const active = actions.find((a) => a[0] === task);
  const [kind, stages] = active?.[4]?.split(':') || [];
  const originals = (kind === 'payment' ? stock?.docs || [] : docs).filter(
    (d) =>
      d.kind === 't.' + kind &&
      stages?.split(',').includes(d.stage) &&
      (task !== 'disburse' || Number(d.data.trade.open) > 0) &&
      (task !== 'payBack' || !docs.some((o) => o.kind === 't.retailRefund' && o.data.ref === d.id)) &&
      (task !== 'submitSpend' || d.author === snap.me.id),
  );
  const fields = active?.[3].split(' ').filter(Boolean) || [];
  const shift = docs.find((d) => d.kind === 't.shift' && ['OPEN', 'COUNTED', 'DIFFERENCE'].includes(d.stage));
  const update = () => {
    setDesk(undefined);
    reload((i) => i + 1);
  };
  async function evidence(d: DocumentRow) {
    try {
      const r = await request('file', { id: d.data.file, document: d.id });
      download(
        new Blob([Uint8Array.from(atob(r.bytes), (c) => c.charCodeAt(0))], { type: r.mime }),
        d.code + '.' + r.mime.split('/')[1],
      );
    } catch (e) {
      update();
      report(e);
    }
  }
  async function lookup() {
    if (!navigator.onLine || busy) return;
    try {
      const receipt = await resolveIntent(pending);
      const leaseOnly = moduleId === '36' && receipt.stage === 'OPEN';
      say(leaseOnly
        ? '仅确认了采集租约，样本尚未提交。请核对设备与样本后重新采集，系统会重新申请租约。'
        : receipt.message);
      if (receipt.resolved) {
        await clear();
        if (!leaseOnly) start('');
      }
      update();
    } catch (e) {
      report(e);
    }
  }
  function send(data: Record<string, unknown>, attachment?: File) {
    return submitCommand(async () => ({
      op: 'extension',
      warehouse,
      module: moduleId,
      shop: shop?.id,
      terminal: shop?.data.terminal,
      ...data,
      ...(attachment ? { file: await upload(company, attachment) } : {}),
    }));
  }
  async function submit(e: FormEvent<HTMLFormElement>, action = task, extra: Fields = {}) {
    e.preventDefault();
    if (!ready || !navigator.onLine || pending || busy || !online || !desk?.enabled) return;
    const fd = new FormData(e.currentTarget),
      d = originals.find((o) => o.id === fd.get('id'));
    lock(true);
    say('');
    try {
      const data: Record<string, unknown> = {
        task: action,
        proof: fd.get('proof'),
        ...extra,
        id: d?.id,
        version: d?.version,
      };
      let attachment: File | undefined;
      if (action === task)
        for (const field of fields) {
          const v = fd.get(field);
          if (v instanceof File) {
            if (v.size) attachment = v;
          } else if (field === 'lot') [data.lot, data.location] = String(v).split('|');
          else if (field === 'draft') data.draft = !!v;
          else if (field === 'samples') data.samples = JSON.parse(String(v));
          else data[field] = field === 'qty' ? Number(v) : v;
        }
      if (action === 'ingest') {
        const lease = await send({ task: 'lease', sensor: data.sensor });
        data.id = lease.id;
        data.version = lease.version;
      }
      const r = await send(data, attachment);
      say('回执 ' + r.code + ' · ' + (states[r.stage] || r.stage));
      start('');
      update();
    } catch (e) {
      say(e instanceof Error ? e.message : '提交结果未知，请检查回执');
      report(e);
    } finally {
      lock(false);
    }
  }
  function choices(k: string): string[][] | undefined {
    if (k === 'lot')
      return ((task === 'sendStock' ? supply : stock)?.lots || [])
        .filter((l) => Number(l.saleable) > 0 && (task === 'sendStock' || l.location === shop?.data.location))
        .map((l) => [
          l.lot + '|' + l.location,
          name(item(l.sku)) + ' · ' + l.code + ' / ' + l.saleable + ' 枚 · ' + l.expires,
        ]);
    const type = (
      {
        sku: 'sku',
        shelf: 'shelf',
        project: 'project',
        party: 'supplier',
        to: 'cash',
        account: 'cash',
        sensor: 'sensor',
      } as Fields
    )[k];
    if (type)
      return rows
        .filter(
          (r) =>
            r.active &&
            r.kind === type &&
            (k !== 'shelf' || r.data.shop === shop?.id) &&
            (k !== 'sku' || r.data.use === '包装成品') &&
            (k !== 'sensor' || allowed(item(r.data.house) || root, 'telemetry')),
        )
        .map((r) => [
          r.id,
          name(r) + (k === 'shelf' ? ' · ' + r.data.retailPrice + ' / 枚' : ' · ' + r.code),
        ]);
  }
  const locked = !ready || !!pending || busy || !online || !desk?.enabled;
  const records = docs.filter((d) =>
    [label(d), d.code, d.data.trade.external, d.data.trade.voucher].join(' ').includes(filter.trim()),
  );
  const alarmTasks: Fields = { OPEN: 'ack', ACK: 'handle', HANDLED: 'closeAlert' };
  const verbs: Fields = { ack: '确认预警', handle: '登记处置', closeAlert: '复核关闭' };
  return (
    <>
      <div className="tools">
        <span className="tag">{online ? '在线' : '离线 · 暂停提交'}</span>
        {shop && (
          <b>
            终端 {shop.data.terminal} ·{' '}
            {shift ? shift.code + ' ' + (shift.stage === 'OPEN' ? '在班' : states[shift.stage]) : '未开班'}
          </b>
        )}
        <button onClick={update} disabled={busy}>
          刷新记录
        </button>
        {pending && (
          <button onClick={lookup} disabled={busy || !online}>
            查询上笔回执
          </button>
        )}
      </div>
      {msg && (
        <p role="status" className="note">
          {msg}
        </p>
      )}
      {desk && !desk.enabled && <p className="note">该模块已停用，仅提供历史记录。请先核清未结责任。</p>}
      {desk && shop && (
        <>
          <section className="metrics">
            {[
              ['可售（枚）', stock?.lots.reduce((s, l) => s + Number(l.saleable), 0)],
              ['待核支付', docs.filter((d) => ['HELD', 'VERIFY'].includes(d.stage)).length],
              [
                '待退款',
                docs.filter(
                  (d) =>
                    d.kind === 't.retailBack' &&
                    !docs.some((o) => o.kind === 't.retailRefund' && o.data.ref === d.id),
                ).length,
              ],
              ['待复点', docs.filter((d) => d.stage === 'DIFFERENCE').length],
            ].map(([k, v]) => (
              <div key={k} className="box">
                <small>{k}</small>
                <strong>{v}</strong>
              </div>
            ))}
          </section>
          <p>
            {desk.electronic.includes(shop.id)
              ? '已绑定收款渠道，电子款以核验回执为准'
              : '仅现金演练 · 暂未核准电子渠道'}
            　{desk.currency}
          </p>
        </>
      )}
      {!!desk?.accounts?.length && (
        <div className="box">
          <h3>账户余额 · {desk?.currency}</h3>
          <div className="facts">
            {desk?.accounts.map((a) => (
              <span key={a.id}>
                {name(item(a.id))}　{fmt(a.cash)}
                <small>可用 {fmt(a.available)}</small>
              </span>
            ))}
          </div>
        </div>
      )}
      {desk?.enabled && (
        <div className="tools">
          {actions.map(([id, text]) => (
            <button
              key={id}
              disabled={busy}
              className={id === task ? 'main' : ''}
              onClick={() => start(id === task ? '' : id)}
            >
              {text}
            </button>
          ))}
        </div>
      )}
      {active && (
        <form className="box" key={task} onSubmit={(e) => submit(e)}>
          <h3>
            {active[1]} · {name(root)}
          </h3>
          <div className="formgrid">
            {kind && (
              <label className="span">
                原始记录
                <select required name="id">
                  <option value="">{originals.length ? '选择凭据和版本' : '暂无可办理记录'}</option>
                  {originals.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.code} · {label(d)} · {d.data.qty ? d.data.qty + ' 枚 ' : ''}
                      {d.data.trade.amount ? fmt(d.data.trade.amount) : ''} v{d.version}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {fields.map((k) => {
              const list = choices(k);
              return (
                <label key={k} className={k === 'samples' ? 'span' : ''}>
                  {k === 'date' && shop ? '期望到货日' : labels[k]}
                  {list ? (
                    <select name={k} required>
                      <option value="">请选择</option>
                      {list.map(([id, text]) => (
                        <option key={id} value={id}>
                          {text}
                        </option>
                      ))}
                    </select>
                  ) : k === 'samples' ? (
                    <textarea
                      required
                      name={k}
                      rows={5}
                      placeholder='[{"event":"读数编号","at":"带时区的采样时刻","value":"26.5","unit":"℃"}]'
                    />
                  ) : k === 'file' || k === 'optionalFile' ? (
                    <input
                      type="file"
                      name={k}
                      required={k === 'file'}
                      accept="image/png,image/jpeg,application/pdf"
                    />
                  ) : k === 'draft' ? (
                    <input type="checkbox" name={k} />
                  ) : (
                    <input
                      name={k}
                      required={k !== 'reason'}
                      type={k === 'date' ? 'date' : k === 'qty' ? 'number' : 'text'}
                      inputMode={
                        ['amount', 'actual', 'tender', 'electronic', 'cap', 'tax', 'float'].includes(k)
                          ? 'decimal'
                          : undefined
                      }
                      defaultValue={k === 'date' ? desk?.day : ['tax', 'electronic'].includes(k) ? '0' : ''}
                    />
                  )}
                </label>
              );
            })}
            <label className="span">
              操作说明与核验依据
              <input required name="proof" />
            </label>
          </div>
          <button className="main" disabled={locked || (!!kind && !originals.length)}>
            确认{active[1]}
          </button>
        </form>
      )}
      {desk?.cards?.length === 0 && (
        <p className="box">暂无已授权的监测设备，请在主数据中心核对设备和鸡舍。</p>
      )}
      {desk?.cards?.map((c) => {
        const sensor = item(c.id),
          house = item(c.house);
        return (
          <section className="box" key={c.id}>
            <header>
              <h3>
                {name(sensor)} · {name(house)}
              </h3>
              <span className="tag">
                {c.state}
                {c.muted ? ' · 静默' : ''}
              </span>
            </header>
            <div className="facts">
              <span>
                最后有效值 <b>{c.value === null ? '—' : Number(c.value) + ' ' + sensor?.data.measure}</b>　
                {when(c.last)}
              </span>
              <span>有效样本 {c.count}</span>
              <span>隔离 {c.invalid.length}</span>
              <span>待处理 {c.alarms.filter((o) => o.stage !== 'CLOSED').length}</span>
            </div>
            <details>
              <summary>小时统计（UTC）与质量记录</summary>
              {c.hourly.map((h) => (
                <p key={h.hour}>
                  {h.hour.slice(0, 13).replace('T', ' ')} 时 · 有效 {h.samples} · 缺失 {h.missing} · 最低{' '}
                  {h.minimum == null ? '—' : Number(h.minimum)} · 最高{' '}
                  {h.maximum == null ? '—' : Number(h.maximum)} · 均值{' '}
                  {h.average == null ? '—' : Number(h.average)}
                </p>
              ))}
              {c.invalid.map((r, i) => (
                <p key={i}>
                  {when(r.at)} · {r.quality}
                </p>
              ))}
            </details>
            {c.alarms.map((r) => {
              const verb = alarmTasks[r.stage];
              return (
                <details key={r.id} className="task">
                  <summary>
                    {r.type} · {when(r.at)}　{r.stage === 'OPEN' ? '待确认' : states[r.stage]} ·{' '}
                    {r.recovered ? '已恢复' : '未恢复'}
                  </summary>
                  {r.notes.map((n) => (
                    <p key={n.code}>
                      {when(n.at)} · {n.proof}
                    </p>
                  ))}
                  {verb && house && allowed(house, verb === 'closeAlert' ? 'alarmReview' : 'monitor') && (
                    <form onSubmit={(e) => submit(e, verb, { alarm: r.id, sensor: c.id })}>
                      <label>
                        值班处置记录
                        <input required name="proof" />
                      </label>
                      <button disabled={locked || (!r.recovered && verb === 'closeAlert')}>
                        {verbs[verb]}
                      </button>
                    </form>
                  )}
                </details>
              );
            })}
          </section>
        );
      })}
      {desk && moduleId !== '36' && (
        <section className="box">
          <div className="tools">
            <h3>原单与回执</h3>
            <input
              aria-label="查找业务记录"
              placeholder="单号、类型或业务编号"
              value={filter}
              onChange={(e) => find(e.target.value)}
            />
          </div>
          {!records.length && <p>该范围暂无匹配记录</p>}
          {records.map((d) => {
            const v = d.data.trade;
            return (
              <details className="task" key={d.id}>
                <summary>
                  {label(d)} · {d.code}　
                  {d.kind === 't.shift' && d.stage === 'OPEN' ? '在班' : states[d.stage] || d.stage}　
                  {d.data.qty ? d.data.qty + ' 枚 ' : ''}
                  {v.amount && fmt(v.amount)}
                </summary>
                <div className="facts">
                  <span>
                    {d.data.day} · v{d.version}
                  </span>
                  {[
                    ['external', '业务编号'],
                    ['voucher', '票据'],
                    ['alias', '收款尾号'],
                    ['issuer', '开具方'],
                    ['source', '来源'],
                    ['department', '部门或行程'],
                    ['category', '类别'],
                    ['date', '归属或计划日'],
                  ]
                    .filter(([k]) => v[k])
                    .map(([k, text]) => (
                      <span key={k}>
                        {text} {v[k]}
                      </span>
                    ))}
                  {[
                    ['float', '备用金'],
                    ['cash', '现金净额'],
                    ['electronic', '电子款'],
                    ['change', '找零'],
                    ['actual', '实点'],
                    ['difference', '差异'],
                    ['expected', '应交'],
                    ['requested', '原申请'],
                    ['denied', '未核准'],
                    ['open', '待支付'],
                    ['remaining', '在途'],
                  ]
                    .filter(([k]) => v[k])
                    .map(([k, text]) => (
                      <span key={k}>
                        {text} {fmt(v[k])}
                      </span>
                    ))}
                  {v.account && <span>账户 {name(item(v.account))}</span>}
                  {v.to && <span>目标 {name(item(v.to))}</span>}
                  {d.data.ref && (
                    <span>原单 {docs.find((o) => o.id === d.data.ref)?.code || '见来源台账'}</span>
                  )}
                </div>
                <p>
                  {d.data.proof}　{d.data.reason}
                </p>
                {d.data.file && <button onClick={() => evidence(d)}>核对凭据原件</button>}
                {d.kind === 't.retail' && (
                  <button
                    onClick={(e) => {
                      const slip = e.currentTarget.closest('details')!;
                      slip.classList.add('printing');
                      try {
                        window.print();
                      } finally {
                        slip.classList.remove('printing');
                      }
                    }}
                  >
                    补打成交小票
                  </button>
                )}
              </details>
            );
          })}
        </section>
      )}
    </>
  );
}
