import { useState } from 'react';
import { Choice, money, TrialPanel, type Source, type TrialProps } from './trial-panel';
import { download, request } from './client';

type Bill = Source & {
  type?: string;
  day: string;
  project?: string;
  alias?: string;
  amount?: string;
  open?: string;
  file?: string;
  account?: string;
  party?: string;
  category?: string;
  voucher?: string;
  issuer?: string;
  undone: boolean;
  pending: boolean;
  own: boolean;
};
type Board = { enabled: boolean; digits: number; currency: string; day: string; docs: Bill[] };
const labels: Record<string, string> = {
  't.beneficiary': '个人收款档案',
  't.spend': '费用申请',
  't.disburse': '费用付款',
  't.expenseUndo': '冲销申请',
  't.recoverSpend': '付款退回',
  't.cancelSpend': '费用冲销',
  PENDING: '待审核',
  DRAFT: '草稿',
  POSTED: '已入账',
  VOID: '已驳回或作废',
  APPROVED: '已通过',
  ACTIVE: '已生效',
  SUPERSEDED: '已替换',
};
export function ExpenseDesk(props: TrialProps) {
  const { snap, company, report } = props;
  const [selected, choose] = useState('');
  const warehouses = snap.items.filter(
    (r) =>
      r.active &&
      r.kind === 'warehouse' &&
      (!company || company === r.company) &&
      ['claim', 'claimReview', 'expense', 'expenseReview', 'pay'].some((k) => r.rights.includes(k)),
  );
  const w = warehouses.find((r) => r.id === selected) || warehouses[0];
  if (!w) return <p>没有获授权的费用仓库。</p>;
  const lists = (kind: string, action = 'read') =>
    snap.items.filter(
      (r) => r.kind === kind && r.company === w.company && r.active && r.rights.includes(action),
    );
  const has = (...roles: string[]) => roles.every((k) => w.rights.includes(k));
  const name = (id?: string) => snap.items.find((r) => r.id === id)?.data.name || '受限档案';
  async function receipt(d: Bill) {
    try {
      const f = await request('file', { id: d.file, document: d.id });
      download(
        new Blob([Uint8Array.from(atob(f.bytes), (v) => v.charCodeAt(0))], { type: f.mime }),
        d.code + '.' + f.mime.split('/')[1],
      );
    } catch (e) {
      report(e);
    }
  }
  return (
    <>
      <label>
        办理仓库
        <select value={w.id} onChange={(e) => choose(e.target.value)}>
          {warehouses.map((r) => (
            <option value={r.id} key={r.id}>
              {r.data.name} · {r.code}
            </option>
          ))}
        </select>
      </label>
      <TrialPanel<Board> key={w.id} {...props} company={w.company} scope={{ warehouse: w.id }} op="expense">
        {({ docs, day, enabled, currency, digits }, edit) => {
          const price = (v?: string) => money(v, digits);
          function apply(personal: boolean, draft = false) {
            const task = personal ? 'claim' : 'expense';
            edit({
              task,
              label: (draft ? '保存草稿 · ' : '') + (personal ? '个人报销' : '供应商费用'),
              fileScope: w.id,
              body: { draft },
              form: (
                <>
                  <Choice
                    label="费用项目"
                    name="project"
                    rows={lists('project', task).filter((r) => r.rights.includes('attachment'))}
                  />
                  {!personal && <Choice label="供应商" name="party" rows={lists('supplier')} />}
                  <label>
                    归属日期
                    <input name="date" type="date" defaultValue={day} max={day} required />
                  </label>
                  <label>
                    费用类别
                    <input name="category" required />
                  </label>
                  <label>
                    部门或行程
                    <input name="department" required />
                  </label>
                  <label>
                    业务来源
                    <input name="source" required />
                  </label>
                  <label>
                    开具方
                    <input name="issuer" required />
                  </label>
                  <label>
                    票据号
                    <input name="voucher" required />
                  </label>
                  <label>
                    票据总额（{currency}）<input name="cap" inputMode="decimal" required />
                  </label>
                  <label>
                    申请金额
                    <input name="amount" inputMode="decimal" required />
                  </label>
                  <label>
                    其中税额
                    <input name="tax" defaultValue="0" inputMode="decimal" required />
                  </label>
                </>
              ),
            });
          }
          return (
            <>
              {enabled && (
                <div className="tiles">
                  {has('claim', 'attachment') && (
                    <>
                      <button
                        onClick={() =>
                          edit({
                            label: '登记收款档案',
                            task: 'profile',
                            fileScope: w.id,
                            form: (
                              <label>
                                本人收款账户后四位
                                <input
                                  name="alias"
                                  required
                                  pattern="[0-9]{4}"
                                  maxLength={4}
                                  inputMode="numeric"
                                />
                              </label>
                            ),
                          })
                        }
                      >
                        登记收款档案
                      </button>
                      <button onClick={() => apply(true)}>个人报销</button>
                      <button onClick={() => apply(true, true)}>报销草稿</button>
                    </>
                  )}
                  {has('expense', 'attachment') && (
                    <>
                      <button onClick={() => apply(false)}>供应商费用</button>
                      <button onClick={() => apply(false, true)}>费用草稿</button>
                    </>
                  )}
                </div>
              )}
              <h2>费用与付款记录 · {currency}</h2>
              {!docs.length && <p className="empty">尚无可查看的单据。</p>}
              {docs.map((d) => {
                const personal = d.type === 'claim',
                  review = has(personal ? 'claimReview' : 'expenseReview'),
                  canUndo = has('reverse', 'pay', 'treasury'),
                  draft = d.stage === 'DRAFT';
                const act = (task: string, label: string) => (
                  <button onClick={() => edit({ task, label, doc: d })}>{label}</button>
                );
                return (
                  <article key={d.id} className="box">
                    <header>
                      <strong>
                        {personal && d.kind === 't.spend' ? '个人报销' : labels[d.kind]} · {d.code}
                      </strong>
                      <span className="tag">
                        {d.undone ? '已冲销' : d.pending ? '冲销待审' : labels[d.stage]}
                      </span>
                    </header>
                    <p>
                      {d.day}　{d.project && name(d.project)}　{d.party && name(d.party)}　
                      {d.alias && '尾号 ' + d.alias}
                    </p>
                    {d.category && (
                      <p>
                        {d.category} · {d.issuer} · {d.voucher}
                      </p>
                    )}
                    {d.amount && (
                      <p>
                        金额 <strong>{price(d.amount)}</strong>
                        {d.open !== undefined && '　未付 ' + price(d.open)}
                      </p>
                    )}
                    {d.file && <button onClick={() => void receipt(d)}>查看凭证</button>}
                    {enabled && !d.undone && !d.pending && (
                      <div className="tiles">
                        {d.kind === 't.beneficiary' &&
                          d.stage === 'PENDING' &&
                          !d.own &&
                          has('claimReview') && (
                            <>
                              {act('verifyProfile', '核准档案')}
                              {act('rejectProfile', '退回档案')}
                            </>
                          )}
                        {d.kind === 't.spend' && draft && d.own && act('submitSpend', '提交草稿')}
                        {d.kind === 't.spend' && draft && (d.own || review) && act('voidDraft', '作废草稿')}
                        {d.kind === 't.spend' && d.stage === 'PENDING' && !d.own && review && (
                          <>
                            <button
                              onClick={() =>
                                edit({
                                  label: '核准费用',
                                  task: 'reviewSpend',
                                  doc: d,
                                  form: (
                                    <>
                                      <label>
                                        核准金额
                                        <input
                                          name="amount"
                                          required
                                          inputMode="decimal"
                                          defaultValue={price(d.amount)}
                                          readOnly={!personal}
                                        />
                                      </label>
                                      {personal && (
                                        <label>
                                          核减理由
                                          <input name="reason" />
                                        </label>
                                      )}
                                    </>
                                  ),
                                })
                              }
                            >
                              核准费用
                            </button>
                            {act('rejectSpend', '退回申请')}
                          </>
                        )}
                        {d.kind === 't.spend' &&
                          d.stage === 'POSTED' &&
                          !d.own &&
                          has('pay', 'treasury', 'attachment') &&
                          Number(d.open) > 0 && (
                            <button
                              onClick={() =>
                                edit({
                                  label: '登记付款',
                                  task: 'disburse',
                                  doc: d,
                                  fileScope: 'account',
                                  form: (
                                    <>
                                      <Choice
                                        label="付款账户"
                                        name="account"
                                        rows={lists('cash', 'treasury')}
                                      />
                                      <label>
                                        付款金额
                                        <input
                                          name="amount"
                                          inputMode="decimal"
                                          required
                                          defaultValue={price(d.open)}
                                        />
                                      </label>
                                      <label>
                                        付款回执
                                        <input name="external" required />
                                      </label>
                                    </>
                                  ),
                                })
                              }
                            >
                              登记付款
                            </button>
                          )}
                        {canUndo &&
                          d.stage === 'POSTED' &&
                          d.kind === 't.disburse' &&
                          act('undoPayment', '申请退回付款')}
                        {canUndo &&
                          d.stage === 'POSTED' &&
                          d.kind === 't.spend' &&
                          d.open === d.amount &&
                          act('undoExpense', '申请冲销费用')}
                        {canUndo && !d.own && d.kind === 't.expenseUndo' && d.stage === 'PENDING' && (
                          <>
                            <button
                              onClick={() =>
                                edit({
                                  task: 'confirmUndo',
                                  label: '核准冲销',
                                  doc: d,
                                  fileScope: d.account || w.id,
                                  form: d.account ? (
                                    <label>
                                      退款回执
                                      <input name="external" required />
                                    </label>
                                  ) : null,
                                })
                              }
                            >
                              核准冲销
                            </button>
                            {act('rejectUndo', '退回冲销')}
                          </>
                        )}
                      </div>
                    )}
                  </article>
                );
              })}
            </>
          );
        }}
      </TrialPanel>
    </>
  );
}
