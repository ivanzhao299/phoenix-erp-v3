import { Config, input, select } from './commerce';
const kg = input('kg', '数量（kg）', 'decimal'),
  file = input('file', '凭据附件', 'file');
export const purchases: Config = {
  collection: 'purchases',
  unit: 'g',
  create: 'request',
  title: {
    purchaseBack: '采购退货',
    adjust: '冲减申请',
    approvePurchaseBack: '核准退货',
    rejectPurchaseBack: '退回冲减',
    request: '采购申请',
    approveRequest: '核准申请',
    rejectRequest: '退回申请',
    order: '下采购单',
    approveOrder: '核准订单',
    rejectOrder: '退回订单',
    arrival: '到货登记',
    inspectBuy: '到货质检',
    accept: '验收入库',
    returnCustody: '退交保管量',
    custodyBack: '退交单',
    receipt: '采购入库',
  },
  rights: {
    purchaseBack: ['buy', 'attachment'],
    approvePurchaseBack: ['treasury', 'post'],
    rejectPurchaseBack: ['treasury'],
    request: ['buy'],
    approveRequest: ['confirm'],
    rejectRequest: ['confirm'],
    order: ['buy', 'attachment'],
    approveOrder: ['confirm', 'buy'],
    rejectOrder: ['confirm', 'buy'],
    arrival: ['receive'],
    inspectBuy: ['inspect', 'attachment'],
    accept: ['accept', 'post'],
    returnCustody: ['receive'],
  },
  form(task, { choices, item, name, w }) {
    if (task === 'purchaseBack') return [kg, input('external', '退货凭据号'), file];
    if (task === 'request')
      return [
        select('project', '所属项目', choices('project')),
        select(
          'sku',
          '采购品目',
          choices('sku').filter(
            (i) => i.data.use === '采购及生产领用' && item(i.data.material)?.data.type === '饲料',
          ),
          (i) => {
            const m = item(i.data.material)!;
            return i.data.name + ' · ' + i.code + ' · 每' + m.data.purchaseUnit + ' ' + m.data.ratio + ' kg';
          },
        ),
        input('quantity', '申请数量（按采购单位）', 'decimal'),
      ];
    if (task === 'order')
      return [
        select('party', '供应商', choices('supplier')),
        kg,
        input('price', '含税单价（每 kg）', 'decimal'),
        input('gross', '含税货款', 'decimal'),
        input('tax', '其中税额', 'decimal'),
        input('freight', '运费', 'decimal'),
        file,
      ];
    if (task === 'arrival')
      return [
        select(
          'location',
          '原料库位',
          choices('location').filter((i) => {
            const zone = item(i.data.zone);
            return (
              zone?.data.warehouse === w.id && zone.data.purpose === '原料' && i.rights.includes('receive')
            );
          }),
          (i) => name(i.data.zone) + ' · ' + i.data.name + ' · ' + i.code,
        ),
        kg,
        input('production', '生产日', 'date'),
        input('external', '到货单号'),
      ];
    if (task === 'inspectBuy') return [input('kg', '合格数量（kg，不含超收）', 'decimal'), file];
    if (task === 'returnCustody') return [input('external', '退交单号')];
    return [];
  },
  actions({ docs, item }, d) {
    if (d.kind === 't.receipt') return ['purchaseBack'];
    if (d.kind === 't.adjust' && d.stage === 'PENDING') return ['approvePurchaseBack', 'rejectPurchaseBack'];
    if (d.remaining === 0) return [];
    if (d.kind === 't.request')
      return d.stage === 'PENDING'
        ? ['approveRequest', 'rejectRequest']
        : d.stage === 'APPROVED'
          ? ['order']
          : [];
    if (d.kind === 't.order')
      return d.stage === 'PENDING'
        ? ['approveOrder', 'rejectOrder']
        : d.stage === 'APPROVED'
          ? ['arrival']
          : [];
    if (d.kind !== 't.arrival') return [];
    if (d.stage === 'CUSTODY')
      return ['inspect', 'attachment'].every((k) => item(d.location)?.rights.includes(k))
        ? ['inspectBuy']
        : [];
    if (d.stage === 'CHECKED') return ['accept'];
    return d.stage === 'POSTED' &&
      Number(d.accepted) < d.qty &&
      !docs.some((r) => r.ref === d.id && r.kind === 't.custodyBack')
      ? ['returnCustody']
      : [];
  },
  describe(d, { name }, money) {
    const lines: string[] = [];
    if (d.project) lines.push(name(d.project));
    if (d.quantity) lines.push(d.quantity + d.unit + ' × ' + d.ratio + ' kg');
    if (d.price)
      lines.push(
        '每 kg ' + d.price,
        '含税 ' + money(d.gross!),
        '税额 ' + money(d.tax!),
        '运费 ' + money(d.freight!),
      );
    if (d.production)
      lines.push('生产 ' + d.production, '应收 ' + d.expected + ' g', '超收 ' + d.extra + ' g');
    if (d.accepted)
      lines.push('合格 ' + d.accepted + ' g', '保管退交 ' + (d.qty - Number(d.accepted)) + ' g');
    return lines;
  },
};
