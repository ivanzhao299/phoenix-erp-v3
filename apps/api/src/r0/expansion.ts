import { ensure, field } from './core';
import { Action } from './catalog';
import { Operations, Doc } from './operations-store';
import { Business, balance, meta } from './trade-store';
import { funds, spendable } from './funds';
import { retail } from './retail';
import { hasRestoredSamples, monitor, monitorBoard } from './monitor';

import { group, groupVisible, groupPreview } from './group';
import { checkBooks, checkBoard } from './check-books';
import { fx, originalLeft, walletBalance } from './fx';
import { reports } from './insights';
import { capital, capitalBoard, capitalVisible } from './capital';
import { trialEnabled } from './core';

export function extensionAttachment(x: Operations, d: Doc) {
  return (
    extensionVisible(x, d) &&
    (meta(d).module !== '35' || capitalVisible(x, d, 'attachment')) &&
    [
      d.anchor,
      d.data.location,
      meta(d).project,
      meta(d).account,
      meta(d).wallet,
      meta(d).unitId,
      meta(d).shop,
    ].every((id) => {
      if (!id) return true;
      const r = x.c.index.get(id);
      return !!r && x.c.can(x.a, 'attachment', r);
    })
  );
}
export function extensionVisible(x: Operations, d: Doc) {
  if (d.data.allocations?.some((line) => line.project && !x.c.can(x.a, 'read', x.c.index.get(line.project)!)))
    return false;
  const { c, a } = x,
    v = meta(d),
    w = c.index.get(d.anchor);
  if (!w || !v || !c.can(a, 'read', w)) return false;
  if (d.kind === 't.edition')
    return (
      d.author === a.id &&
      c.can(a, v.module === '35' ? 'capitalSign' : 'biSign', w) &&
      c.items
        .filter(
          (i) =>
            i.company === w.company &&
            ['warehouse', 'project', 'customer', 'supplier', 'shareholder', 'cash', 'sku'].includes(i.kind),
        )
        .every((i) => c.can(a, 'read', i) && c.can(a, v.module === '35' ? 'capitalView' : 'bi', i))
    );
  if (v.module === '35') return capitalVisible(x, d);
  const can = (role: Action) => c.can(a, role, w);
  if (
    ![
      d.data.location,
      d.data.sku,
      d.data.target,
      v.party,
      v.wallet,
      v.unitId,
      v.module === '34' ? v.source : '',
      v.account,
      v.to,
      v.project,
      v.shop,
      v.shelf,
      v.sensor,
      v.clearing,
    ].every((id) => {
      if (!id) return true;
      const p = c.index.get(id);
      return !!p && c.can(a, 'read', p);
    })
  )
    return false;
  if (v.module === '34') {
    const src = c.index.get(v.source);
    const eligible: Action[] = ['checkView', 'checkReview'];
    if (d.author === a.id && d.kind === 't.pull') eligible.push('checkSync');
    if (d.author === a.id && d.kind === 't.linkCustomer') eligible.push('checkMap');
    return (
      !!src &&
      eligible.some(
        (role) =>
          can(role) &&
          c.can(a, role, src) &&
          c.items
            .filter((i) => i.company === w.company && ['warehouse', 'customer', 'project'].includes(i.kind))
            .every((i) => c.can(a, role, i) && c.can(a, 'read', i)),
      )
    );
  }
  if (v.module === '33') {
    if (d.kind.startsWith('t.group')) return groupVisible(x, d);
    return (
      (['fx', 'fxReview', 'fxPay'] as Action[]).some(can) &&
      (d.kind === 't.fxQuote' ||
        (can('treasury') && (!v.wallet || c.can(a, 'treasury', c.index.get(v.wallet)!))))
    );
  }
  if (v.module === '31') {
    const shop = c.index.get(v.shop)!;
    return (['pos', 'shopLead', 'dispatch'] as Action[]).some(
      (role) =>
        can(role) &&
        c.can(a, role, shop) &&
        (role !== 'dispatch' || ['t.restock', 't.restockOut', 't.restockIn'].includes(d.kind)),
    );
  }
  if (v.module === '36')
    return d.kind === 't.sensorBatch'
      ? can('telemetry') && d.author === a.id
      : can('monitor') || can('alarmReview');
  if (v.module !== '32') return false;
  const scoped = (role: Action) => can(role) && (!v.project || c.can(a, role, c.index.get(v.project)!));
  if (d.kind === 't.beneficiary' || v.type === 'claim')
    return (
      (d.author === a.id && scoped('claim')) ||
      scoped('claimReview') ||
      (scoped('pay') && can('treasury') && d.stage === 'POSTED' && d.kind !== 't.beneficiary')
    );
  if (v.type === 'expense')
    return (
      scoped('expense') ||
      scoped('expenseReview') ||
      (scoped('pay') && can('treasury') && d.stage === 'POSTED')
    );
  return can('funds') && can('treasury');
}
// Recovery changes the instance and retires the old authors. Only an explicit sealed
// edition can cross that boundary. reports() rechecks the entire scope and payload.
async function restoredEdition({ a, b, c, db, docs }: Operations) {
  if (typeof b.edition !== 'string' || typeof b.warehouse !== 'string') return false;
  const w = c.index.get(b.warehouse);
  if (!w || w.kind !== 'warehouse' || (b.company && w.company !== b.company) ||
      !c.can(a, 'read', w) || !c.can(a, 'bi', w)) return false;
  const issued = docs.find((d) => d.kind === 't.edition' && d.stage === 'ISSUED' &&
    d.id === b.edition && d.anchor === w.id && d.company === w.company &&
    d.data.trade?.module === '37' && d.data.trade.period === b.period);
  if (!issued) return false;
  const [row] = await db.query(
    `SELECT 1 FROM r0_installation i JOIN r3_trial t ON t.module='37' AND NOT t.enabled
     WHERE i.singleton AND i.database_name=current_database() AND i.instance<>t.instance
       AND EXISTS (SELECT 1 FROM r0_events e WHERE e.verb='recover-copy' AND e.outcome='OK' AND e.target=i.instance::text)
       AND EXISTS (SELECT 1 FROM r37_editions WHERE issue=$1 AND company=$2 AND seal=$3 AND topic='37')`,
    [issued.id, issued.company, issued.data.ref],
  );
  return !!row;
}

export async function expansion(x: Operations, board = false) {
  const { b, a, c } = x;
  const module = field(b.module, '扩围业务');
  ensure(['31', '32', '33', '34', '35', '36', '37'].includes(module), '未选择扩围模块', 400);
  const on = await trialEnabled(x.db, module);
  if (!on && board) {
    const [trial] = await x.db.query(
      'SELECT 1 FROM r3_trial t JOIN r0_installation i ON t.instance=i.instance WHERE t.module=$1 AND i.database_name=current_database()',
      [module],
    );
    const history = x.docs.some((d) => d.data.trade?.module === module && extensionVisible(x, d));
    ensure(trial || history || (module === '36' && (await hasRestoredSamples(x))) || (module === '37' && (await restoredEdition(x))), '扩围模块未启用', 403);
  }
  if (!board) ensure(on, '模块已停用，仅可查看历史', 403);
  if (module === '36') return board ? monitorBoard(x, on) : monitor(x);
  const w = x.item(b.warehouse, 'warehouse');
  const t = await new Business(x, w).init();
  if (
    module === '37' ||
    (module === '35' &&
      (b.report === true || ['prepareReport', 'issueReport', 'rejectReport'].includes(String(b.task))))
  )
    return reports(t, on, extensionVisible, !board);
  if (module === '35') {
    if (board) return capitalBoard(t, on);
    t.requireOpen();
    return capital(t);
  }
  if (module === '34') return board ? checkBoard(t, on) : checkBooks(t);
  if (!board) {
    if (module === '33' && field(b.task, '外币动作').startsWith('group')) return group(t);
    t.requireOpen();
    if (module === '33') return fx(t);
    return module === '31' ? retail(t) : funds(t);
  }
  const docs = t.docs
    .filter(
      (d) =>
        d.kind.startsWith('t.') &&
        d.data.trade?.module === module &&
        extensionVisible(x, d) &&
        (d.anchor === w.id || meta(d).dest === w.id),
    )
    .map((d) => {
      const trade = { ...meta(d) },
        data = { ...d.data, trade };
      delete data.moves;
      delete trade.digest;
      if (!extensionAttachment(x, d)) delete data.file;
      if (d.kind === 't.fxDebt' && d.stage === 'POSTED') {
        const remaining = originalLeft(t, d);
        trade.leftForeign = String(remaining.foreign);
        trade.leftLocal = String(remaining.local);
      }
      if (module === '31' && !c.can(a, 'cost', w)) {
        delete trade.cost;
        if (['t.loss', 't.restockIn'].includes(d.kind)) delete trade.amount;
      }
      if (d.kind === 't.spend' && d.stage === 'POSTED') {
        const outstanding =
          BigInt(trade.amount) - t.by('disburse', d.id).reduce((v, p) => v + BigInt(meta(p).amount), 0n);
        trade.open = String(outstanding);
        if (trade.type === 'claim' && c.can(a, 'pay', w) && c.can(a, 'treasury', w)) {
          const profile = t.docs.find((p) => p.id === trade.profile);
          if (profile) trade.alias = meta(profile).alias;
        }
      }
      return { ...d, data };
    });
  if (module === '33') {
    const can = (k: Action) => c.can(a, k, w);
    const origins =
      can('fx') && can('treasury')
        ? t.docs
            .filter(
              (o) =>
                o.anchor === w.id &&
                ['t.signed', 't.receipt'].includes(o.kind) &&
                o.stage === 'POSTED' &&
                !t.by('fxDebt', o.id).length &&
                [meta(o).party, meta(o).project, o.data.sku, o.data.location].every(
                  (id) => !id || (!!c.index.get(id) && c.can(a, 'read', c.index.get(id)!)),
                ),
            )
            .map((o) => ({ id: o.id, version: o.version, code: o.code, amount: meta(o).amount }))
        : [];
    const wallets =
      can('treasury') && (['fx', 'fxReview', 'fxPay'] as Action[]).some(can)
        ? c.items
            .filter(
              (i) =>
                i.kind === 'fxWallet' &&
                i.company === w.company &&
                c.can(a, 'read', i) &&
                c.can(a, 'treasury', i),
            )
            .map((i) => {
              const pos = walletBalance(t, i.id);
              return { id: i.id, foreign: String(pos.foreign), local: String(pos.local) };
            })
        : [];
    const preview =
      can('groupMatch') || can('groupReview')
        ? groupPreview(t, b.period ? field(b.period, '期间') : t.day.slice(0, 7))
        : [];
    return {
      docs,
      origins,
      wallets,
      preview,
      enabled: on,
      day: t.day,
      digits: t.digits,
      currency: t.currency,
    };
  }
  const accounts =
    module === '32' && t.hasScope('treasury') && c.can(a, 'funds', w)
      ? c.items
          .filter((i) => i.kind === 'cash' && i.company === w.company)
          .map((i) => ({
            id: i.id,
            cash: String(
              balance(
                t.facts.filter((f) => f.account === i.id),
                'CASH',
              ),
            ),
            available: String(spendable(t, i.id)),
          }))
      : [];
  const shops =
    module === '31'
      ? c.items
          .filter(
            (r) =>
              r.kind === 'shop' &&
              r.data.warehouse === w.id &&
              c.active(r) &&
              c.can(a, 'read', r) &&
              (['pos', 'shopLead', 'dispatch'] as Action[]).some((k) => c.can(a, k, r)),
          )
          .map((r) => r.id)
      : [];
  const gates = await x.db.query('SELECT shop FROM r3_merchant WHERE shop=ANY($1::uuid[])', [shops]);
  return {
    docs,
    accounts,
    shops,
    enabled: on,
    electronic: gates.map((g: { shop: string }) => g.shop),
    day: t.day,
    currency: t.currency,
    digits: t.digits,
  };
}
