import type { DataSource } from 'typeorm';
import { ensure, field } from './records';
import { captureWorker } from './book-capture';
import { bookScope, type Batch, type BookScope } from './books-comparison';

type Page = Batch['pages'][number];
type ReadPage = (request: Readonly<{
  scope: BookScope; page: number; cursor: string; signal: AbortSignal;
}>) => Promise<{ count: number; total: string; data: Page }>;

// Only a registered, read-only adapter supplies readPage. The command API has no
// endpoint, request headers, method or raw-page parameters for this operation.
export function bookPoll(db: DataSource, authorized: BookScope, readPage: ReadPage) {
  const scope = Object.freeze(bookScope(authorized));
  const worker = captureWorker(db, scope);
  async function page(run: string, number: number, cursor: string, timeout: number) {
    const started = performance.now();
    const [row] = await db.query('SELECT r34.page_budget($1,$2) AS ms', [scope, run]);
    const ms = Math.floor(Math.min(timeout, row.ms - (performance.now() - started)));
    ensure(Number.isSafeInteger(ms) && ms > 0, '无可用分页时间');
    const controller = new AbortController();
    let clock: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = performance.now() + ms;
      const expired = new Promise<never>((_, reject) => {
        clock = setTimeout(() => {
          controller.abort();
          reject(new Error('分页读取超时'));
        }, ms);
      });
      const result = await Promise.race([
        readPage(Object.freeze({ scope, page: number, cursor, signal: controller.signal })), expired,
      ]);
      ensure(performance.now() < deadline && performance.now() - started < row.ms, '分页租约失效');
      return result;
    } finally {
      clearTimeout(clock);
    }
  }
  return async function poll(seconds: number, timeoutMs: number) {
    ensure(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 60000, '分页超时无效');
    const run = await worker.acquire(seconds);
    const pages: Page[] = [];
    const visited = new Set<string>();
    let cursor = '', size = 0, count = 0, total = '';
    try {
      for (let i = 1; i <= 100; i++) {
        const reply = await page(run, i, cursor, timeoutMs);
        const p = reply.data;
        if (i === 1) {
          count = reply.count;
          total = reply.total;
        }
        ensure(Number.isSafeInteger(count) && count >= 0 && count <= 10000 && count === reply.count &&
          typeof total === 'string' && total.length <= 33 && total === reply.total &&
          JSON.stringify(bookScope(p)) === JSON.stringify(scope) &&
          typeof p.version === 'string' && /^[1-9]\d{0,27}$/.test(p.version) &&
          p.page === i && Number.isSafeInteger(p.pages) && i <= p.pages && p.pages <= 100 &&
          (!pages.length || (p.pages === pages[0].pages && p.version === pages[0].version)) &&
          p.cursor === cursor && Array.isArray(p.rows) && size + p.rows.length <= count,
        '分页口径或控制数变化');
        visited.add(cursor);
        size += p.rows.length;
        // Copy only normalized fields. The adapter may reuse buffers across requests.
        pages.push({ ...scope, page: i, pages: p.pages, version: p.version, cursor, next: p.next,
          rows: p.rows.map(({id, customer, label, amount, subject, department}) =>
            ({id, customer, label, amount, subject, department})) });
        if (p.pages === i) {
          ensure(p.next === '' && size === count, '尾页或行数不完整');
          break;
        }
        // Cursors are opaque values for the adapter. Never follow a supplied URL.
        ensure(field(p.next, '后续游标') === p.next && !/^(?:[a-z][a-z\d+.-]*:)?\/\//i.test(p.next) &&
          !visited.has(p.next), '后续游标无效');
        cursor = p.next;
      }
    } catch {
      // Never pass upstream response bodies or exceptions to callers. A lost
      // lease or revoked binding must still fail at the publication boundary.
      return worker.finish(run);
    }
    return worker.finish(run, { count, total, version: pages[0].version, pages });
  };
}
