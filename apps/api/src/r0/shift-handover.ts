import { ensure } from './core';
import type { Doc } from './operations-store';
import { meta } from './trade-store';

// OP numbers come from the database sequence. A recount changes changed_at,
// so timestamps and lexical ordering cannot identify the previous shift.
export function shiftHistory(rows: Doc[]) {
  const shifts = rows.filter((d) => d.kind === 't.shift');
  const sequence = (d: Doc) => BigInt(d.code.slice(3));
  ensure(shifts.every((d) => /^OP-[1-9]\d*$/.test(d.code)), '班次单号异常');
  return shifts.sort((a, b) => sequence(a) < sequence(b) ? -1 : sequence(a) > sequence(b) ? 1 : 0);
}

export function checkHandover(previous: Doc, shop: string, terminal: string, till: string, opening: string) {
  const v = meta(previous);
  ensure(v.account === till, '交接收银账户与上班不符');
  ensure(
    previous.stage === 'SEALED' && previous.data.reviewer && previous.data.reviewer !== previous.author &&
      v.shop === shop && v.terminal === terminal &&
      v.actual === v.expected && v.difference === '0' && opening === v.actual,
    '上班复点、门店或实收备用金不符，请先核清交接',
  );
}
