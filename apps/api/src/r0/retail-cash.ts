import { ensure, Fields, Item } from './core';
import { Doc } from './operations-store';
import { accountOf } from './reverse-settlement';
import { bankRef, spendable } from './trade-rules';
import { Business, meta } from './trade-store';

function destination(t: Business, r: Item) {
  const { c, a } = t.x;
  return r.kind === 'cash' && r.company === t.w.company && r.data.type === '现金' &&
    r.data.currency === t.currency && c.active(r) && c.can(a, 'read', r) &&
    !c.items.some(s => s.kind === 'shop' && [s.data.till, s.data.clearing].includes(r.id)) &&
    t.by('open').some(o => o.anchor === r.id && o.stage === 'POSTED');
}

export function depositAccounts(t: Business) {
  return t.x.c.items.filter(r => destination(t, r)).map(r => r.id);
}

export function transferView(t: Business, d: Doc, location: Item | undefined) {
  if (!['t.tillOut', 't.tillIn'].includes(d.kind)) return;
  const v = meta(d);
  const { a, c } = t.x;
  const dest = c.index.get(v.destination);
  return {
    external: v.external,
    destination: v.destinationName,
    canReceive: d.kind === 't.tillOut' && d.stage === 'SENT' && !!dest && !!location &&
      !t.x.users.some(u => u.id === d.author && u.person === a.person) &&
      c.can(a, 'treasury', location) && c.can(a, 'attachment', location) &&
      c.can(a, 'treasury', dest) && c.can(a, 'treasury', t.w),
  };
}

async function transferFile(t: Business, loc: Item) {
  const file = await t.x.file(loc);
  ensure(!t.docs.some(d => ['t.tillOut', 't.tillIn'].includes(d.kind) && d.data.file === file),
    '交存凭据已使用');
  return file;
}

export async function remit(t: Business, shop: Item, loc: Item, shift: Doc, base: Fields,
  proof: string, expected: string, receive: boolean) {
  const { x } = t;
  const { b, a } = x;
  const account = shop.data.till;
  const till = t.item(account, 'cash');
  ensure(till.data.currency === t.currency && meta(shift).account === account, '班次账户已变');
  if (!receive) {
    const dest = t.item(b.destination, 'cash');
    ensure(destination(t, dest), '请选择已核准的非门店本币现金账户');
    const amount = t.amount(b.amount);
    ensure(amount <= BigInt(expected) && amount <= spendable(t, account), '交存超出柜款或可用余额');
    const out = await t.create('tillOut', 'SENT', {
      ...base, shift: shift.id, account, destination: dest.id, destinationName: dest.data.name,
      destinationVersion: String(dest.version), amount: String(amount), external: bankRef(t),
    }, { proof, location: loc.id, file: await transferFile(t, loc), ref: shift.id, referenceVersion: shift.version });
    await t.post(out, 'CASH_TRANSIT', 'CASH', amount, { account });
    return out;
  }

  const out = t.visibleCurrent('tillOut', 'SENT');
  const v = meta(out);
  ensure(v.shop === shop.id && v.terminal === base.terminal && v.shift === shift.id &&
    out.data.ref === shift.id && out.data.referenceVersion === shift.version &&
    out.author === shift.author && v.account === account && v.currency === t.currency,
    '交存与当前班次不符');
  // A former cashier cannot act, but their already posted handoff must still be receivable.
  const [sender] = await x.db.query('SELECT person FROM r0_users WHERE id=$1', [out.author]);
  ensure(sender?.person && a.person && sender.person !== a.person, '需要不同自然人独立办理', 403);
  t.right('treasury');
  const dest = accountOf(t, v.destination, v.destinationVersion);
  ensure(destination(t, dest), '收款账户不再适用');
  const amount = t.amount(b.actual);
  ensure(String(amount) === v.amount, '实收与交存金额不符，保留在途待核');
  const received = await t.create('tillIn', 'POSTED', {
    ...v, ...base, external: bankRef(t),
  }, { proof, location: loc.id, file: await transferFile(t, loc), ref: out.id, referenceVersion: out.version });
  await t.post(received, 'CASH', 'CASH_TRANSIT', amount, { account: dest.id, debt: out.id });
  await x.change(out, 'CLOSED', { reviewer: a.id, receipt: received.id, signProof: proof });
  return received;
}
