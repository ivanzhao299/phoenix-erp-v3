import { Config, input, select } from './commerce';
const amount = input('amount', '收付总金额', 'decimal');
const file = input('file', '凭据附件', 'file');
const external = input('external', '外部回执号');
const accounting = ['treasury', 'settle'];
const reverse = [...accounting, 'reverse'];
const books: Record<string, string> = { AP: '应付', AR: '应收', DUE_OUT: '应退客户', DUE_IN: '应收退款' };
export const settlements: Config = {
  collection: 'settlements',
  unit: '',
  create: 'open',
  secondary: 'month',
  title: {
    open: '账户期初',
    approveOpen: '核准期初',
    rejectOpen: '退回期初',
    receipt: '采购入库',
    signed: '销售签收',
    purchaseBack: '采购退货',
    return: '销售退货',
    discount: '销售折让',
    payment: '办理核销',
    approvePayment: '核准收付',
    decline: '退回申请',
    execute: '执行收付',
    voidPayment: '撤销未执行收付',
    reverseApply: '冲销申请',
    rejectReverse: '退回冲销',
    reversePayment: '执行冲销',
    month: '月结预览',
    sealMonth: '复核封存',
    rejectMonth: '退回月结',
    reopen: '反结申请',
    approveReopen: '复核反结',
    rejectReopen: '退回反结',
  },
  rights: {
    view: ['financeView'],
    open: ['treasury', 'attachment'],
    approveOpen: ['treasury'],
    rejectOpen: ['treasury'],
    payment: ['treasury'],
    approvePayment: ['treasury'],
    decline: ['treasury'],
    execute: ['treasury', 'pay', 'attachment'],
    voidPayment: ['treasury', 'reverse'],
    reverseApply: ['treasury', 'reverse'],
    rejectReverse: ['treasury', 'reverse'],
    reversePayment: ['treasury', 'pay', 'reverse', 'attachment'],
    month: [...accounting, 'attachment'],
    sealMonth: accounting,
    rejectMonth: accounting,
    reopen: reverse,
    approveReopen: reverse,
    rejectReopen: reverse,
  },
  form(task, { choices, docs }) {
    const accounts = choices('cash').filter((r) => r.rights.includes('treasury'));
    if (task === 'open')
      return [
        select(
          'account',
          '期初账户',
          accounts.filter(
            (r) =>
              r.rights.includes('attachment') &&
              !docs.some((d) => d.kind === 't.open' && d.stage !== 'VOID' && d.account === r.id),
          ),
        ),
        input('amount', '期初余额', 'decimal'),
        file,
      ];
    if (task === 'payment')
      return [
        select(
          'account',
          '收付账户',
          accounts.filter((r) =>
            docs.some((d) => d.kind === 't.open' && d.stage === 'POSTED' && d.account === r.id),
          ),
        ),
        amount,
      ];
    if (task === 'execute') return [amount, external, file];
    if (task === 'reversePayment') return [external, file];
    if (task === 'month')
      return [input('period', '关账月份（YYYY-MM）'), input('cash', '月末资金实核余额', 'decimal'), file];
    return [];
  },
  actions({ docs }, d) {
    if (d.stage === 'PENDING') {
      if (d.kind === 't.open') return ['approveOpen', 'rejectOpen'];
      if (d.kind === 't.payment') return ['approvePayment', 'decline'];
      if (d.kind === 't.reverseApply') return ['reversePayment', 'rejectReverse'];
      if (d.kind === 't.month') return ['sealMonth', 'rejectMonth'];
      if (d.kind === 't.reopen') return ['approveReopen', 'rejectReopen'];
    }
    if (
      d.stage === 'SEALED' &&
      d.kind === 't.month' &&
      !docs.some(
        (o) => o.kind === 't.month' && o.stage === 'SEALED' && (o.period || '') > (d.period || ''),
      ) &&
      !docs.some((o) => o.stage === 'PENDING' && o.ref === d.id)
    )
      return ['reopen'];
    if (d.kind === 't.payment' && d.stage === 'APPROVED') return ['execute', 'voidPayment'];
    if (
      d.kind === 't.payment' &&
      d.stage === 'POSTED' &&
      !docs.some((o) => o.ref === d.id && o.stage !== 'VOID')
    )
      return ['reverseApply'];
    return d.stage === 'POSTED' && BigInt(d.available || '0') > BigInt(0) ? ['payment'] : [];
  },
  describe(d, x, money) {
    const s = [
      d.book ? books[d.book] : '',
      d.account ? '账户 ' + x.name(d.account) : '',
      d.period || '',
      d.external || '',
      d.project ? x.name(d.project) : '',
    ];
    for (const [label, v] of [
      ['账户余额', d.balance],
      ['未清', d.open],
      ['可核销', d.available],
      ['资金', d.cash],
      ['存货', d.inventory],
      ['应收', d.ar],
      ['应付', d.ap],
      ['本月毛利', d.gross],
    ])
      if (v !== undefined) s.push(label + ' ' + money(v));
    for (const line of d.allocations || [])
      s.push((x.docs.find((o) => o.id === line.debt)?.code || '受限原单') + ' ' + money(line.amount));
    return s;
  },
};
export const recalls: Config = {
  collection: 'recalls',
  unit: '枚',
  create: 'recall',
  title: {
    recall: '来源召回',
    recallNotice: '通知单',
    notifyRecall: '登记通知',
    ackRecall: '复核通知',
    requestRecovery: '申请追收核结',
    verifyRecovery: '核准追收',
    recovery: '追收单',
  },
  rights: {
    recall: ['release'],
    notifyRecall: ['release', 'attachment'],
    ackRecall: ['release'],
    requestRecovery: ['release', 'attachment'],
    verifyRecovery: ['release'],
  },
  form(task, x, d) {
    if (task === 'recall')
      return [
        {
          key: 'lot',
          label: '来源批次',
          options: x.recallLots.map((l) => ({ value: l.id, label: l.code + ' · ' + x.name(l.sku) })),
        },
        input('external', '召回编号'),
      ];
    if (task === 'notifyRecall')
      return [
        {
          key: 'ticket',
          label: '原签收单',
          options: (d?.tickets || []).filter((t) => !t.notice).map((t) => ({ value: t.id, label: t.code })),
        },
        external,
        file,
      ];
    return task === 'requestRecovery' ? [external, file] : [];
  },
  actions({ docs }, d) {
    if (d.kind === 't.recall' && d.stage === 'POSTED') {
      if (d.tickets?.some((t) => !t.notice)) return ['notifyRecall'];
      if (
        d.tickets?.every((t) => t.notice === 'APPROVED' && t.qty === 0) &&
        !docs.some((o) => o.ref === d.id && o.kind === 't.recovery')
      )
        return ['requestRecovery'];
    }
    if (d.stage === 'PENDING') return d.kind === 't.recallNotice' ? ['ackRecall'] : ['verifyRecovery'];
    return [];
  },
  describe(d) {
    return [d.external || '', ...(d.tickets || []).map((t) => t.code + ' 未收回 ' + t.qty + ' 枚')];
  },
};
