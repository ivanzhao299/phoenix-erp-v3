import { ensure } from './core';
import { Operations, Doc } from './operations-store';
export function safeSource(x: Operations, r: Doc) {
  const h = x.item(r.anchor, 'house', r.company),
    f = x.get(r.data.flock, 'flock', ['ACTIVE']);
  const sku = x.item(r.data.sku, 'sku', h.company);
  ensure(
    f.anchor === h.id &&
      f.data.safe &&
      f.data.safe <= r.data.start! &&
      f.data.safe <= x.now.toISOString() &&
      f.data.file &&
      sku.data.use === '原料蛋' &&
      x.item(sku.data.source, 'source', r.company).data.house === h.id,
    '缺少安全依据、来源失效或采集处于限制期',
  );
  return { h, sku };
}
