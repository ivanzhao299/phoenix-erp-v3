import { useEffect, useState, FormEvent } from 'react';
import { pendingRequest, reserveRequest, releaseRequest } from './intent-store';
import { resolveIntent, request, useOffline, Snapshot, Fields, title, when, download } from './client';

type Line = {
  report: string;
  sku: string;
  production: string;
  sent: number;
  accepted: number;
  extra: number;
  returned: number;
};
type Doc = {
  actions?: string[];
  owners?: { id: string; label: string }[];
  id: string;
  company: string;
  kind: string;
  stage: string;
  version: number;
  code: string;
  anchor: string;
  author: string;
  authorLabel: string;
  changed_at: string;
  remaining?: number;
  posted?: number;
  held?: number;
  extra?: number;
  data: {
    lines?: Line[];
    openingLots?: { sku: string; qty: number; production: string }[];
    measures?: { id: string; value: number }[];
    returnRequest?: { amounts: number[]; proof: string; reference: string };
    summary?: {
      closing: number;
      byUnit?: Record<string, number>;
      net: string;
      other_day: string;
      pending: { code: string; stage: string; custody: string }[];
    };
    [key: string]: unknown;
  };
};
type Batch = {
  lot: string;
  location: string;
  warehouse: string;
  company: string;
  line: number;
  status: string;
  qty: string;
  available: number;
  expires: string;
  expired: boolean;
  restricted: boolean;
  saleable: number;
  cost_state: string;
  origin: { unit: string; parent?: string; wip?: boolean; name: string; code: string; sku: string };
  production: string;
};
type Checks = { name: string; ok: boolean }[];
type Admission = {
  id: string;
  code: string;
  edition: number;
  version: number;
  stage: string;
  day: string;
  changedAt: string;
  maker: string;
  business?: string;
  finance?: string;
  checks: Checks;
  digest: string;
  intact: boolean;
  current: boolean;
  signed: boolean;
  businessAllowed: boolean;
  financeAllowed: boolean;
};
type Checklist = {
  warehouse: string;
  day: string;
  ready: boolean;
  digest: string;
  checks: Checks;
  eligible: boolean;
  canRecord: boolean;
  entries: Admission[];
};
type Board = {
  checklist: Checklist[];
  docs: Doc[];
  batches: Batch[];
  nextLedger: string | null;
  ledger: (Batch & { code: string; inventory: string; seq: string; reversal?: string })[];
  houses: { id: string; day: string; status: string }[];
  runs: Fields[];
};
const names: Fields = {
  ...title,
  flock: '鸡群',
  event: '存栏事件',
  cleaning: '清洗验收',
  report: '生产日报',
  correction: '报产更正',
  opening: '库存期初',
  inspection: '检验与处置',
  ncr: '不合格报告',
  NCR_ASSIGNED: '待纠正',
  NCR_REVIEW: '待复核',
  NCR_CLOSED: '已结案',
  openNcr: '登记不合格报告',
  assignNcr: '改派纠正人',
  correctNcr: '提交纠正',
  returnNcr: '退回纠正',
  closeNcr: '复核结案',
  close: '数量日结',
  reversal: '冲销申请',
  ACTIVE: '在养',
  CLEAN: '待清洗',
  CLOSED: '已清栏',
  REJECTED: '已退回',
  CONFIRMED: '已确认',
  POSTED: '已入账',
  APPLIED: '已办理',
  SENT: '已发出',
  RECEIVED: '已签收',
  SIGNED: '已核签',
  SEALED: '已封存',
  REVERSED: '已冲销',
  AVAILABLE: '已放行',
  QUARANTINE: '待检',
  DAMAGED: '破损',
  RESERVED: '已预留',
  FROZEN: '已冻结',
  openFlock: '登记期初鸡群',
  approveFlock: '核准入舍',
  rejectFlock: '退回入舍申请',
  flockEvent: '登记存栏变动',
  approveEvent: '复核存栏',
  clean: '登记清洗',
  approveCleaning: '验收清栏',
  submitReport: '提交日报',
  confirmReport: '确认报产',
  correct: '申请更正',
  approveCorrection: '核准更正',
  approveOpening: '核准期初',
  lock: '冻结签收量',
  withdraw: '撤回',
  reject: '退回交接',
  returnExtra: '申请退交保管量',
  confirmExtra: '签收退交',
  declineExtra: '驳回退交',
  approveReverse: '复核冲销',
  preview: '预览日结',
  seal: '封存库存日',
  recordAdmission: '登记准入评估',
  signAdmissionBusiness: '准入业务签认',
  signAdmissionFinance: '准入财务签认',
  HELD: '缺项待重评',
  BUSINESS_SIGNED: '待财务签认',
};
const labels: Fields = {
  house: '产蛋舍',
  target: '转入舍',
  qty: '数量',
  age: '入舍日龄',
  at: '发生时间',
  safe: '经核定的限制截止',
  origin: '入群来源',
  reason: '原因或核验依据',
  assignee: '纠正人',
  assignmentReason: '改派依据',
  correction: '纠正措施',
  returnReason: '退回意见',
  proof: '凭据编号及说明',
  start: '采集开始',
  end: '采集结束',
  shift: '班次',
  total: '合计枚数',
  broken: '破损枚数',
  abnormal: '异常枚数',
  location: '待检库位',
  sku: '原料蛋 SKU',
  file: '依据附件',
  day: '业务日',
  warehouse: '仓库',
  production: '生产日',
  sample: '抽样枚数',
  value: '实测值',
  type: '类别',
  ref: '关联原单',
  receipt: '签收凭据',
  received: '签收时间',
  signed: '核签时间',
  signProof: '核签依据',
  basis: '补充依据',
  standard: '检验标准',
  standardVersion: '标准版本',
  flock: '鸡群',
  lot: '批次',
  digest: '日结摘要',
  closed: '清栏时间',
  parent: '原群',
};
const forms: Record<string, string[]> = {
  openNcr: ['assignee', 'reason'],
  assignNcr: ['assignee', 'reason'],
  correctNcr: ['reason', 'proof'],
  returnNcr: ['reason'],
  closeNcr: ['reason'],
  openFlock: ['house', 'qty', 'age', 'at', 'origin', 'safe', 'reason', 'file'],
  flockEvent: ['type', 'qty', 'at', 'target?', 'safe?', 'reason'],
  clean: ['reason'],
  report: ['sku', 'shift', 'start', 'end', 'qty', 'broken', 'abnormal', 'total', 'reason?', 'proof?'],
  correct: ['qty', 'reason'],
  opening: ['location', 'qty', 'sku?', 'production?', 'proof', 'file'],
  dispatch: ['location', 'proof'],
  receive: ['proof'],
  sign: ['reason'],
  returnExtra: ['reason'],
  confirmExtra: ['reason'],
  declineExtra: ['reason'],
  reverse: ['reason'],
  reject: ['reason'],
  rejectFlock: ['reason'],
  inspect: ['type', 'qty', 'sample?', 'value?', 'proof', 'file'],
  release: ['reason'],
  preview: ['warehouse', 'day'],
  seal: ['reason'],
  recordAdmission: ['reason'],
  signAdmissionBusiness: ['reason'],
  signAdmissionFinance: ['reason'],
};
const flow: Record<string, [string, string][]> = {
  'flock.PENDING': [
    ['approveFlock', 'confirm'],
    ['rejectFlock', 'confirm'],
  ],
  'flock.ACTIVE': [
    ['report', 'record'],
    ['flockEvent', 'breed'],
  ],
  'flock.CLEAN': [['clean', 'breed']],
  'event.PENDING': [['approveEvent', 'confirm']],
  'cleaning.PENDING': [['approveCleaning', 'confirm']],
  'report.DRAFT': [['submitReport', 'record']],
  'report.PENDING': [['confirmReport', 'confirm']],
  'report.CONFIRMED': [['correct', 'record']],
  'correction.PENDING': [['approveCorrection', 'confirm']],
  'opening.PENDING': [['approveOpening', 'confirm']],
  'handover.SENT': [
    ['receive', 'receive'],
    ['withdraw', 'dispatch'],
    ['reject', 'receive'],
  ],
  'handover.RECEIVED': [
    ['lock', 'receive'],
    ['reject', 'receive'],
  ],
  'handover.FROZEN': [
    ['sign', 'sign'],
    ['reject', 'sign'],
  ],
  'handover.SIGNED': [
    ['post', 'post'],
    ['reject', 'receive'],
  ],
  'handover.POSTED': [['reverse', 'reverse']],
  'reversal.PENDING': [['approveReverse', 'reverse']],
  'inspection.PENDING': [['release', 'release']],
  'close.PENDING': [['seal', 'close']],
};
type Job = { op: string; doc?: Doc; batch?: Batch; assessment?: Checklist; entry?: Admission };
export function OperationsDesk({
  snap,
  tab,
  company,
  report,
}: {
  snap: Snapshot;
  tab: string;
  company: string;
  report: (e: unknown) => void;
}) {
  const [data, setData] = useState<Board>(),
    [job, setJob] = useState<Job>(),
    [extra, setExtra] = useState(0),
    [busy, setBusy] = useState(false),
    [info, setInfo] = useState(''),
    [search, setSearch] = useState('');
  const offline = useOffline();
  const [intent, setIntent] = useState(''),
    [failure, setFailure] = useState('');
  const [cursor, setCursor] = useState<{ company: string; seq: string }>();
  const beforeSeq = cursor?.company === company ? cursor?.seq : undefined;
  const key = 'pilot-request-' + snap.me.id;
  useEffect(() => {
    let live = true;
    void Promise.all([request<Board>('opsBoard', { beforeSeq, company }), pendingRequest(key)])
      .then(([r, pending]) => {
        if (live) {
          setData(r);
          setIntent(pending);
        }
      })
      .catch(report);
    return () => {
      live = false;
    };
  }, [key, report, beforeSeq, company]);
  const items = snap.items.filter((i) => !company || i.company === company || i.id === company);
  const item = (id: unknown) => items.find((i) => i.id === id);
  const docs = (data?.docs || []).filter((d) => !company || d.company === company);
  const batches = (data?.batches || []).filter((d) => !company || d.company === company);
  const label = (id: unknown) => item(id)?.data.name || docs.find((d) => d.id === id)?.code || String(id);
  const has = (id: string, right: string) => item(id)?.rights.includes(right);
  const any = (kind: string, right: string) =>
    items.some((r) => r.kind === kind && r.active && r.rights.includes(right));
  const launch = (op: string, doc?: Doc, batch?: Batch) => {
    setJob({ op, doc, batch });
    setInfo('');
    setFailure('');
  };
  function evaluate(assessment: Checklist, entry?: Admission) {
    setJob({
      assessment,
      entry,
      op: !entry
        ? 'recordAdmission'
        : entry.businessAllowed
          ? 'signAdmissionBusiness'
          : 'signAdmissionFinance',
    });
    setInfo('');
    setFailure('');
  }
  const op = job?.op || '',
    doc = job?.doc,
    batch = job?.batch;
  const context = doc?.company || batch?.company || company;
  const reports = docs.filter(
    (d) =>
      d.kind === 'report' && d.stage === 'CONFIRMED' && Number(d.remaining) > 0 && has(d.anchor, 'dispatch'),
  );
  function values(k: string) {
    if (k === 'assignee') return (doc?.owners || []).map(({ id, label }) => [id, label]);
    if (k === 'type') {
      const group = op === 'inspect' ? 'R1_INSPECTION' : 'R1_FLOCK_EVENT';
      return snap.items
        .filter((r) => r.kind === 'dict' && r.active && r.data.system === '1' && r.data.group === group)
        .map((r) => [r.data.value, r.data.name]);
    }
    return items
      .filter(
        (i) =>
          i.kind === (k === 'target' ? 'house' : k) &&
          i.active &&
          (!context || i.company === context) &&
          (k !== 'sku' ||
            (i.data.use === '原料蛋' &&
              (op !== 'report' || item(i.data.source)?.data.house === doc?.anchor))) &&
          (k !== 'location' || item(i.data.zone)?.data.purpose === '待检') &&
          (k !== 'target' || i.id !== doc?.anchor),
      )
      .map((i) => [i.id, i.data.name + ' · ' + i.code]);
  }
  async function refresh() {
    setCursor(undefined);
    setData(await request<Board>('opsBoard', { company }));
  }
  async function lookup() {
    if (!navigator.onLine || busy) return;
    try {
      const receipt = await resolveIntent(intent);
      setInfo(receipt.message);
      if (receipt.resolved) {
        setIntent(await releaseRequest(key, intent));
        setJob(undefined);
      }
      await refresh();
    } catch (e) {
      report(e);
    }
  }
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy || !navigator.onLine || intent) return;
    let reserved = '';
    let sent = false;
    let uploading = false;
    const fd = new FormData(e.currentTarget);
    setBusy(true);
    setFailure('');
    const action: Record<string, unknown> = {
      op,
      id: doc?.id,
      version: doc?.version,
      location: batch?.location,
      lot: batch?.lot,
    };
    try {
      if (job?.assessment) {
        action.warehouse = job.assessment.warehouse;
        action.digest = job.assessment.digest;
        action.previous = job.assessment.entries[0]?.id ?? null;
        action.id = job.entry?.id;
        action.version = job.entry?.version;
      }
      if (op === 'inspect')
        action.measures = Object.fromEntries(
          Array.from(fd.entries())
            .filter(([k, v]) => k.startsWith('measure-') && v !== '')
            .map(([k, v]) => [k.slice(8), Number(v)]),
        );
      if (op === 'opening')
        action.openingLots = fd.getAll('extraSku').map((sku, i) => ({
          sku,
          production: fd.getAll('extraDate')[i],
          qty: Number(fd.getAll('extraQty')[i]),
        }));
      if (op === 'report') action.flock = doc!.id;
      for (const spec of forms[op] || []) {
        const k = spec.replace('?', ''),
          value = fd.get(k);
        if (!value || k === 'file') continue;
        action[k] = ['age', 'qty', 'sample', 'value', 'total', 'broken', 'abnormal'].includes(k)
          ? Number(value)
          : ['start', 'end', 'at', 'safe'].includes(k)
            ? new Date(String(value)).toISOString()
            : value;
      }
      if (op === 'report') action.draft = fd.get('draft') === 'on';
      if (op === 'dispatch')
        action.lines = reports
          .filter((d) => Number(fd.get(d.id)) > 0)
          .map((d) => ({ report: d.id, version: d.version, qty: Number(fd.get(d.id)) }));
      if (['receive', 'returnExtra'].includes(op))
        action.actual = doc!.data.lines!.map((_, i) => Number(fd.get('actual' + i)));
      const id = crypto.randomUUID();
      const pending = await reserveRequest(key, id);
      setIntent(pending);
      if (pending !== id) {
        setFailure('另一个页面有未确认的请求，请先查回执');
        return;
      }
      reserved = id;
      const file = fd.get('file');
      if (file instanceof File && file.size) {
        if (file.size > 2097152) throw Error('附件不得超过 2 MB');
        const content = await new Promise<string>((resolve, reject) => {
          const r = new FileReader();
          r.onload = () => resolve(String(r.result).split(',')[1]);
          r.onerror = () => reject(Error('无法读取附件'));
          r.readAsDataURL(file);
        });
        const upload = {
          company: context || item(action.house || action.location)?.company,
          anchor: action.house || action.location,
          content,
        };
        // Only the digest and a separate opaque request ID survive a lost upload response.
        // A different user, scope, action or file cannot consume the pending upload.
        const bytes = new TextEncoder().encode(JSON.stringify([snap.me.id, op, upload]));
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
        const slot = 'pilot-upload-' + Array.from(digest, (n) => n.toString(16).padStart(2, '0')).join('');
        const uploadId = await reserveRequest(slot, crypto.randomUUID());
        uploading = true;
        action.file = (await request('upload', { ...upload, key: uploadId })).id;
        await releaseRequest(slot, uploadId);
        uploading = false;
      }
      sent = true;
      const res = await request('ops', { ...action, key: id });
      setIntent(await releaseRequest(key, id));
      reserved = '';
      setInfo(res.code + ' · ' + names[res.stage]);
      setJob(undefined);
      await refresh();
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (reserved && (!sent || (status && status >= 400 && status < 500))) {
        setIntent(await releaseRequest(key, reserved).catch(() => reserved));
      }
      setFailure(
        uploading && !status
          ? '附件响应未确认，单据尚未提交。请重新选择相同附件重试。'
          : error instanceof Error
            ? error.message
            : '请查回执',
      );
      if ((error as { status?: number }).status === 401) report(error);
    } finally {
      setBusy(false);
    }
  }
  async function attachment(d: Doc) {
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
  if (!data) return <p>正在核对场站数据…</p>;
  const production = tab === 'production',
    stock = tab === 'inventory';
  const scope = production
    ? ['flock', 'event', 'cleaning', 'report', 'correction']
    : stock
      ? ['opening', 'inspection', 'ncr', 'close']
      : ['handover', 'reversal'];
  const matches = (d: unknown) => JSON.stringify(d).toLowerCase().includes(search.trim().toLowerCase());
  const shown = docs.filter(
    (d) =>
      scope.includes(d.kind) &&
      matches([
        d,
        label(d.anchor),
        names[d.stage],
        names[d.kind],
        label(d.data.sku),
        label(d.data.location),
        label(d.data.flock),
      ]),
  );
  const inspections = shown.filter((d) => d.kind === 'inspection');
  const nonconformances = shown.filter((d) => d.kind === 'ncr');
  async function exportInspections(ncr = false) {
    if (busy || offline) return;
    setBusy(true);
    try {
      const report = await request(ncr ? 'ncrExport' : 'inspectionExport', {
        selection: (ncr ? nonconformances : inspections).map((d) => d.id),
      });
      download(
        new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }),
        ncr ? '不合格报告.json' : '检验与处置.json',
      );
    } catch (error) {
      setFailure((error as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const total = (condition: (b: Batch) => boolean) =>
    batches.filter((b) => b.origin.unit === '枚' && condition(b)).reduce((n, b) => n + Number(b.qty), 0);
  return (
    <div className="pilot">
      <div className="tools">
        {production && any('house', 'breed') && (
          <button className="main" onClick={() => launch('openFlock')}>
            登记期初鸡群
          </button>
        )}
        {tab === 'handover' && any('warehouse', 'dispatch') && (
          <button className="main" onClick={() => launch('dispatch')}>
            新建交接
          </button>
        )}
        {stock &&
          inspections.length > 0 &&
          inspections.every((d) => has(d.anchor, 'inspect') && has(d.anchor, 'export')) && (
            <button
              disabled={
                busy ||
                offline ||
                inspections.length > 500 ||
                new Set(inspections.map((d) => d.company)).size > 1
              }
              onClick={() => void exportInspections()}
              title="按当前筛选导出一家公司的检验记录，每次最多 500 条"
            >
              导出检验记录（{inspections.length}）
            </button>
          )}
        {stock && nonconformances.length > 0 && (
          <>
            <span>
              不合格报告 {nonconformances.length} 份，在办{' '}
              {nonconformances.filter((d) => d.stage !== 'NCR_CLOSED').length} 份
            </span>
            {nonconformances.every((d) => has(d.anchor, 'inspect') && has(d.anchor, 'export')) && (
              <button
                disabled={
                  busy ||
                  offline ||
                  nonconformances.length > 500 ||
                  new Set(nonconformances.map((d) => d.company)).size !== 1
                }
                onClick={() => void exportInspections(true)}
                title="按筛选导出一家公司的报告摘要，每次最多 500 条"
              >
                导出不合格报告
              </button>
            )}
          </>
        )}
        {stock && any('warehouse', 'stock') && (
          <button
            className="main"
            onClick={() => {
              setExtra(0);
              launch('opening');
            }}
          >
            库存实盘
          </button>
        )}
        {stock && any('warehouse', 'close') && <button onClick={() => launch('preview')}>预览日结</button>}
        <button onClick={() => refresh().catch(report)}>刷新</button>
        <input
          aria-label="筛选场站作业"
          placeholder="单号、日期、批次或状态"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>
      {info && (
        <p className="note" role="status">
          {info}
        </p>
      )}
      {offline && (
        <p role="alert" className="bad">
          网络已断开，已暂停提交。恢复后请先查未确认的回执。
        </p>
      )}
      {intent && (
        <p className="note">
          请求号 {intent}{' '}
          <button disabled={offline || busy} onClick={lookup}>
            查回执
          </button>
        </p>
      )}
      {failure && (
        <p role="alert" className="bad">
          {failure}
        </p>
      )}
      {job && (
        <form
          className="box"
          onSubmit={submit}
          key={op + (job.assessment?.digest || doc?.id || batch?.lot || '')}
        >
          <header>
            <h2>
              {names[op]}　
              {job.assessment ? label(job.assessment.warehouse) : doc?.code || batch?.origin.name}
            </h2>
            <button type="button" onClick={() => setJob(undefined)}>
              取消
            </button>
          </header>
          {job.assessment ? (
            <>
              <p>
                {job.assessment.day} ·{' '}
                {job.entry?.code || (job.assessment.ready ? '冻结本次评估' : '仅记录缺项')}
              </p>
              <p>
                评估摘要 <code style={{ overflowWrap: 'anywhere' }}>{job.assessment.digest}</code>
              </p>
              {job.assessment.checks.map((r) => (
                <p key={r.name}>
                  {r.ok ? '已满足' : '待核对'} · {r.name}
                </p>
              ))}
              <small>业务与财务由不同人员签认，制单人不能签认。签认不授予上线权限。</small>
            </>
          ) : (
            <small>
              发生时间按设备时区输入，生产日与库存日由场站规则计算。数量单位为
              {['openFlock', 'flockEvent'].includes(op) ? '羽' : '枚'}。
            </small>
          )}
          {(op === 'openNcr' || op === 'assignNcr') && !doc?.owners?.length && (
            <p role="alert">暂无本仓和库位均获授权的独立纠正人，请先核对人员授权。</p>
          )}
          {op === 'opening' && <p>空仓填 0。有期初须选原料蛋和生产日，并提供实盘和来源凭据。</p>}
          {op === 'inspect' && (
            <p>
              放行需按已批准标准填写实测值和抽样枚数。
              {items
                .filter(
                  (i) => i.kind === 'standard' && i.active && item(i.data.sku)?.code === batch?.origin.sku,
                )
                .map(
                  (i) =>
                    i.data.indicator +
                    ' ' +
                    i.data.minimum +
                    ' – ' +
                    i.data.maximum +
                    ' ' +
                    i.data.unit +
                    '，至少 ' +
                    i.data.samples +
                    ' 枚',
                )}
            </p>
          )}
          <div className="formgrid">
            {op === 'opening' && (
              <div className="span">
                <button type="button" disabled={extra >= 99} onClick={() => setExtra(extra + 1)}>
                  增加同库位期初批次
                </button>
                {!!extra && (
                  <button type="button" onClick={() => setExtra(extra - 1)}>
                    移除末批
                  </button>
                )}
                {Array.from({ length: extra }, (_, i) => (
                  <div className="formgrid" key={i}>
                    <label>
                      附加批次 {i + 1}
                      <select name="extraSku" required defaultValue="">
                        <option value="">选择原料</option>
                        {values('sku').map(([id, name]) => (
                          <option key={id} value={id}>
                            {name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      生产日
                      <input name="extraDate" type="date" required />
                    </label>
                    <label>
                      数量（枚）
                      <input name="extraQty" required min={1} type="number" />
                    </label>
                  </div>
                ))}
              </div>
            )}
            {op === 'inspect' &&
              items
                .filter(
                  (i) =>
                    i.kind === 'criterion' &&
                    i.active &&
                    item(item(i.data.standard)?.data.sku)?.code === batch?.origin.sku,
                )
                .map((i) => (
                  <label key={i.id}>
                    {i.data.indicator} · 放行时必填（{i.data.minimum}–{i.data.maximum} {i.data.unit}）
                    <input type="number" step="any" name={'measure-' + i.id} />
                  </label>
                ))}
            {(forms[op] || []).map((spec) => {
              const k = spec.replace('?', ''),
                required = !spec.endsWith('?');
              const type = ['age', 'qty', 'broken', 'abnormal', 'total', 'sample', 'value'].includes(k)
                ? 'number'
                : ['at', 'safe', 'start', 'end'].includes(k)
                  ? 'datetime-local'
                  : ['day', 'production'].includes(k)
                    ? 'date'
                    : k === 'file'
                      ? 'file'
                      : 'text';
              return (
                <label key={k}>
                  {k === 'reason' && op === 'correctNcr'
                    ? '纠正措施'
                    : k === 'qty' && op === 'report'
                      ? '正常蛋枚数'
                      : labels[k]}
                  {required ? ' *' : ''}
                  {['sku', 'house', 'location', 'target', 'type', 'warehouse', 'assignee'].includes(k) ? (
                    <select required={required} name={k} defaultValue="">
                      <option value="">请选择</option>
                      {values(k).map(([id, name]) => (
                        <option key={id} value={id}>
                          {name}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      type={type}
                      name={k}
                      required={required}
                      min={type === 'number' ? 0 : undefined}
                      step={k === 'value' ? 'any' : undefined}
                      accept={type === 'file' ? 'image/png,image/jpeg,application/pdf' : undefined}
                    />
                  )}
                </label>
              );
            })}
            {op === 'dispatch' &&
              reports.map((d) => (
                <label key={d.id}>
                  {d.code} · {label(d.anchor)} / {label(d.data.sku)} · 余 {d.remaining} 枚
                  <input name={d.id} type="number" min="0" max={d.remaining} />
                </label>
              ))}
            {op === 'dispatch' && !reports.length && <p>暂无已确认的可交日报</p>}
            {['receive', 'returnExtra'].includes(op) &&
              doc?.data.lines?.map((l, i) => (
                <label key={i}>
                  {label(l.sku)} ·{' '}
                  {op === 'receive'
                    ? '实收枚数（发出 ' + l.sent + '）'
                    : '退交枚数（保管 ' + (l.extra - l.returned) + '）'}
                  <input type="number" name={'actual' + i} min="0" required />
                </label>
              ))}
          </div>
          {op === 'report' && (
            <label>
              <input type="checkbox" name="draft" /> 暂存为草稿
            </label>
          )}
          <button className="main" disabled={offline || busy || !!intent}>
            确认办理
          </button>
        </form>
      )}
      {production && (
        <div className="tiles">
          {data.houses
            .filter((h) => item(h.id))
            .map((h) => (
              <div className="box" key={h.id}>
                <small>{h.day}</small>
                <strong>{label(h.id)}</strong>　<span className="tag">{h.status}</span>
              </div>
            ))}
        </div>
      )}
      {stock && (
        <>
          <div className="metrics">
            {[
              ['实存', total(() => true)],
              ['待检', total((b) => b.status === 'QUARANTINE')],
              [
                '可用原料',
                batches
                  .filter((b) => b.origin.unit === '枚' && !b.origin.parent)
                  .reduce((n, b) => n + b.available, 0),
              ],
              ['可售', batches.reduce((n, b) => n + b.saleable, 0)],
            ].map(([k, n]) => (
              <div key={k} className="box">
                <small>{k} · 枚</small>
                <strong>{n}</strong>
              </div>
            ))}
          </div>
          {data.checklist
            .filter((c) => item(c.warehouse))
            .map((c) => (
              <details className="box" key={c.warehouse}>
                <summary>
                  新场准入核对 · {label(c.warehouse)} ·{' '}
                  {c.eligible ? '双签有效' : c.ready ? '检查通过，待双签' : '仍有缺项'}
                </summary>
                {c.checks.map((r) => (
                  <p key={r.name}>
                    {r.ok ? '已满足' : '待核对'} · {r.name}
                  </p>
                ))}
                <small>仅反映当前配置与单据，不代表验收或上线批准。</small>
                {c.canRecord && (
                  <button disabled={busy || offline || !!intent} onClick={() => evaluate(c)}>
                    {c.ready ? '冻结准入评估' : '登记缺项评估'}
                  </button>
                )}
                {c.entries.map((entry) => (
                  <details key={entry.id}>
                    <summary>
                      第 {entry.edition} 次 · {entry.code} ·{' '}
                      {!entry.intact
                        ? '原始依据校验失败'
                        : entry.current
                          ? entry.signed
                            ? '双签有效'
                            : entry.stage === 'FROZEN'
                              ? '待业务签认'
                              : names[entry.stage]
                          : '历史评估，已失效'}
                    </summary>
                    <p>
                      库存日 {entry.day} · 版本 {entry.version} · {when(entry.changedAt)}
                    </p>
                    <p>
                      制单 {entry.maker} · 业务 {entry.business || '未签'} · 财务 {entry.finance || '未签'}
                    </p>
                    <p>
                      原摘要 <code style={{ overflowWrap: 'anywhere' }}>{entry.digest}</code>
                    </p>
                    {entry.checks.map((r) => (
                      <p key={r.name}>
                        {r.ok ? '已满足' : '待核对'} · {r.name}
                      </p>
                    ))}
                    {(entry.businessAllowed || entry.financeAllowed) && (
                      <button disabled={busy || offline || !!intent} onClick={() => evaluate(c, entry)}>
                        {entry.businessAllowed ? '准入业务签认' : '准入财务签认'}
                      </button>
                    )}
                  </details>
                ))}
              </details>
            ))}
          <section className="box">
            <h2>库存分段</h2>
            <small>蛋品汇总以枚计。饲料分批按克列示，原料蛋不可直售。</small>
            {batches
              .filter((b) => matches([b, label(b.location), names[b.status], label(b.warehouse)]))
              .map((b) => (
                <div key={b.lot + b.status + b.location} className="line">
                  <div>
                    <strong>
                      {b.origin.name} · {b.qty} {b.origin.unit} ·{' '}
                      {b.origin.wip ? '在制' : b.cost_state === 'CONFIRMED' ? '已计价' : '待计价'}
                    </strong>
                    <small>
                      {b.origin.code} / {b.line}　{label(b.warehouse)} · {label(b.location)}
                    </small>
                  </div>
                  <div>
                    {names[b.status]}
                    {b.restricted ? ' · 受限' : ''}
                    <small>
                      {b.expired ? '已到期' : '到期日'} {b.expires}
                    </small>
                  </div>
                  {!b.origin.wip && b.origin.unit === '枚' && has(b.location, 'inspect') && (
                    <button onClick={() => launch('inspect', undefined, b)}>送检或处置</button>
                  )}
                </div>
              ))}
          </section>
          <details className="box">
            <summary>
              出入库流水 · 搜索仅限本页 {data.ledger.filter((e) => item(e.warehouse)).length} 笔
            </summary>
            {data.ledger
              .filter((e) => item(e.warehouse) && matches([e, label(e.warehouse), label(e.location)]))
              .map((e) => (
                <div key={e.seq} className="line">
                  <div>
                    {e.code} · {e.origin.name}　{Number(e.qty) > 0 ? '+' : ''}
                    {e.qty} {e.origin.unit} · {names[e.status]}
                    <small>
                      生产日 {e.production}　库存日 {e.inventory}　原批 {e.origin.code}/{e.line}　流水 {e.seq}{' '}
                      {e.reversal ? '冲销 ' + e.reversal : ''}
                    </small>
                  </div>
                </div>
              ))}
            {data.nextLedger && (
              <button type="button" onClick={() => setCursor({ company, seq: data.nextLedger! })}>
                较早流水
              </button>
            )}
            {beforeSeq && (
              <button type="button" onClick={() => setCursor(undefined)}>
                最新流水
              </button>
            )}
            {data.runs
              .filter((r) => item(r.warehouse))
              .map((r) => (
                <p key={r.day + r.warehouse}>
                  {r.day} {label(r.warehouse)} ·{' '}
                  {r.mode === 'SIMULATION' ? '模拟演练' : r.mode === 'TIMER' ? '定时' : '补跑'} ·{' '}
                  {when(r.at_time)}
                </p>
              ))}
          </details>
        </>
      )}
      <section className="box">
        <h2>
          {production ? '舍群与日报' : stock ? '实盘、质检与日结' : '交接与冲销'} · {shown.length}
        </h2>
        {!shown.length && <p className="empty">当前范围暂无记录</p>}
        {shown.map((d) => (
          <details className="task" key={d.id}>
            <summary>
              <span className="tag">{names[d.stage]}</span>{' '}
              <b>
                {d.code}　{names[d.kind]} · {label(d.anchor)}
              </b>{' '}
              {d.data.openingLots?.map((r, i) => (
                <small key={i}>
                  {label(r.sku)} · {r.production} · {r.qty} 枚
                </small>
              ))}
              {d.data.measures?.map((m) => (
                <small key={m.id}>
                  {label(m.id)} · {m.value}
                </small>
              ))}
              {d.data.qty !== undefined &&
                String(d.data.qty) + (d.kind === 'flock' || d.kind === 'event' ? ' 羽' : ' 枚')}{' '}
              <time>{when(d.changed_at)}</time>
            </summary>
            <p>
              经办 {d.authorLabel}　版本 {d.version}
            </p>
            {d.kind === 'report' && (
              <p>
                未交 {d.remaining} · 占用 {d.held} · 净入库 {d.posted} · 待退保管 {d.extra}
              </p>
            )}
            <div className="facts">
              {Object.entries(d.data)
                .filter(([k, v]) => labels[k] && k !== 'file' && v !== '' && typeof v !== 'object')
                .map(([k, v]) => (
                  <span key={k}>
                    {labels[k]}　{label(v)}
                  </span>
                ))}
            </div>
            {d.data.lines?.map((l, i) => (
              <p key={i}>
                {label(l.report)} · {label(l.sku)}　生产日 {l.production}　发出 {l.sent} · 接收 {l.accepted} ·
                待退 {l.extra - l.returned}
              </p>
            ))}
            {d.data.summary && (
              <p>
                期末 {d.data.summary.closing} 枚
                {d.data.summary.byUnit?.g !== undefined && <>、{d.data.summary.byUnit.g} g</>}　蛋品当日净变动{' '}
                {d.data.summary.net} 枚　跨日净交接 {d.data.summary.other_day} 枚
                {d.data.summary.pending.map((p) => (
                  <small key={p.code}>
                    {p.code} · {names[p.stage]} · 待核保管 {p.custody} 枚
                  </small>
                ))}
              </p>
            )}
            <div className="tools">
              {d.kind === 'ncr' && <small>结案只记录复核结论。退回复检或销毁须另办库存处置。</small>}
              {d.actions?.map((id) => (
                <button
                  key={id}
                  onClick={() => {
                    launch(id, d);
                    window.scrollTo(0, 0);
                  }}
                >
                  {names[id]}
                </button>
              ))}
              {!!d.data.file && <button onClick={() => attachment(d)}>查看依据</button>}
              {(flow[d.kind + '.' + d.stage] || [])
                .filter(([, right]) => has(d.anchor, right))
                .map(([id]) => (
                  <button
                    key={id}
                    onClick={() => {
                      launch(id, d);
                      window.scrollTo(0, 0);
                    }}
                  >
                    {names[id]}
                  </button>
                ))}
              {d.data.returnRequest && (
                <div>
                  <p>
                    待签收退交 · 分行枚数 {d.data.returnRequest.amounts.join(' / ')} ·{' '}
                    {d.data.returnRequest.proof}
                  </p>
                  {has(d.anchor, 'dispatch') && (
                    <>
                      <button onClick={() => launch('confirmExtra', d)}>签收退交</button>
                      <button onClick={() => launch('declineExtra', d)}>驳回退交</button>
                    </>
                  )}
                </div>
              )}
              {!d.data.returnRequest &&
                d.data.lines?.some((l) => l.extra > l.returned) &&
                has(d.anchor, 'receive') && (
                  <button onClick={() => launch('returnExtra', d)}>退交保管量</button>
                )}
            </div>
          </details>
        ))}
      </section>
    </div>
  );
}
