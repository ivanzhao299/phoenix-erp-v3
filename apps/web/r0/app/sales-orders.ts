import { Config, input, select } from './commerce';
const qty = input('qty', '办理数量（枚，须整包装）', 'integer');
export const salesOrders: Config = {
  collection: 'salesOrders',
  unit: '枚',
  create: 'sale',
  title: {
    return: '销售退货',
    discount: '销售折让',
    adjust: '冲减申请',
    approveReturn: '核准冲减',
    rejectAdjustment: '退回冲减',
    sale: '销售订单',
    approveSale: '核准销售',
    rejectSale: '退回订单',
    reserve: '预留库存',
    cancel: '释放预留',
    load: '装车',
    cancelLoad: '撤销装车',
    ship: '确认发运',
    signed: '签收',
    back: '拒收隔离',
  },
  rights: {
    return: ['sell', 'attachment'],
    discount: ['sell', 'attachment'],
    approveReturn: ['treasury'],
    rejectAdjustment: ['treasury'],
    sale: ['sell'],
    approveSale: ['sell', 'confirm'],
    rejectSale: ['sell', 'confirm'],
    reserve: ['post'],
    cancel: ['post'],
    load: ['post'],
    cancelLoad: ['deliver'],
    ship: ['deliver'],
    signed: ['deliver', 'attachment'],
    back: ['deliver', 'attachment', 'post'],
  },
  form(task, { choices, item, name, batches }, d) {
    if (task === 'return' || task === 'discount')
      return [
        task === 'return' ? qty : input('amount', '折让金额', 'decimal'),
        input('external', '退单或折让凭据号'),
        input('file', '凭据附件', 'file'),
      ];
    if (task === 'sale')
      return [
        select(
          'priceId',
          '客户与价目',
          choices('price').filter(
            (i) => i.rights.includes('sell') && item(i.data.customer) && item(i.data.sku),
          ),
          (i) =>
            name(i.data.customer) +
            ' · ' +
            name(i.data.sku) +
            ' · ' +
            i.data.channel +
            ' · ' +
            i.data.unitPrice +
            '/枚 · ' +
            item(item(i.data.sku)?.data.pack)?.data.pieces +
            ' 枚/包',
        ),
        qty,
        input('external', '客户订单号'),
      ];
    if (task === 'reserve')
      return [
        {
          key: 'batch',
          label: '可售成品批',
          options: batches
            .filter((b) => b.sku === d?.sku && item(b.location)?.rights.includes('post'))
            .sort((a, b) => a.expires.localeCompare(b.expires))
            .map((b) => ({
              value: b.lot + '@' + b.location,
              label:
                b.origin.code +
                ' · ' +
                name(b.location) +
                ' · 可售 ' +
                b.saleable +
                ' 枚 · ' +
                b.expires +
                ' 到期',
            })),
        },
        qty,
      ];
    if (task === 'cancel') return [qty];
    if (task === 'load')
      return [
        qty,
        select('driver', '司机', choices('driver')),
        select('vehicle', '车辆', choices('vehicle')),
        input('external', '车次号'),
      ];
    if (task === 'signed' || task === 'back')
      return [qty, input('external', '签收或拒收凭据号'), input('file', '签收凭据', 'file')];
    return [];
  },
  actions({ item }, d) {
    if (d.kind === 't.signed') return ['return', 'discount'];
    if (d.kind === 't.adjust' && d.stage === 'PENDING') return ['approveReturn', 'rejectAdjustment'];
    if (d.remaining === 0) return [];
    const has = (right: string) => item(d.location)?.rights.includes(right);
    if (d.kind === 't.ship')
      return has('attachment') && has('deliver') ? (has('post') ? ['signed', 'back'] : ['signed']) : [];
    if (d.kind === 't.sale')
      return d.stage === 'PENDING'
        ? ['approveSale', 'rejectSale']
        : d.stage === 'APPROVED'
          ? ['reserve']
          : [];
    if (d.kind === 't.reserve' && has('post')) return ['load', 'cancel'];
    if (d.kind === 't.load' && d.stage === 'PENDING' && has('deliver')) return ['ship', 'cancelLoad'];

    return [];
  },
  describe(d, { name }, money) {
    const lines: string[] = [];
    if (d.external) lines.push(d.external);
    if (d.pieces) lines.push(d.pieces + ' 枚/包');
    if (d.driver && d.vehicle) lines.push(name(d.driver), name(d.vehicle));
    if (d.price) lines.push('单价 ' + money(d.price));
    if (d.exception) lines.push(d.exception);
    return lines;
  },
};
