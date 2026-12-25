import {
  CanActivate, ConflictException, ExecutionContext, Injectable, ServiceUnavailableException,
} from '@nestjs/common';
import type { Request, Response } from 'express';

export const EXPENSE_CONTRACT = 'expense-split-v1';
const sha = /^[a-f0-9]{40}$/;
const counts = new Map<string, number>();

// Request counts only. A header is a compatibility hint, never proof of identity or authorization.
export function expenseClientMetrics(): Array<[Record<string, string>, number]> {
  return Array.from(counts, ([key, n]) => {
    const [operation, client, action] = key.split('/');
    return [{ operation, client, action }, n];
  });
}

@Injectable()
export class ExpenseClientGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const http = context.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();
    res.setHeader('Cache-Control', 'private, no-store');
    const mode = process.env.EXPENSE_CLIENT_MODE ?? 'observe';
    const releases = (process.env.EXPENSE_CLIENT_REVISIONS ?? '').split(',').map(v => v.trim());
    const validList = releases.length <= 2 && releases.every(v => sha.test(v));
    const observe = mode === 'observe';
    if (!observe && (!['drain', 'enforce'].includes(mode) || !validList)) {
      throw new ServiceUnavailableException('费用版本切换配置无效');
    }
    const revision = req.get('x-phoenix-finance-revision') ?? '';
    const protocol = req.get('x-phoenix-finance-contract');
    const current = protocol === EXPENSE_CONTRACT && sha.test(revision)
      && (observe || releases.includes(revision));
    const client = current ? 'current' : (!protocol && !revision ? 'unmarked' : 'other');
    const probe = context.getHandler().name === 'clientContract';
    const read = !probe && (req.method === 'GET' || req.method === 'HEAD');
    const deny = !current && (mode === 'enforce' || (mode === 'drain' && !read));
    const key = [probe ? 'probe' : read ? 'read' : 'write', client, deny ? 'blocked' : 'allowed'].join('/');
    counts.set(key, (counts.get(key) ?? 0) + 1);
    if (deny) {
      throw new ConflictException({
        code: 'EXPENSE_CLIENT_RETIRED',
        message: '当前费用页面版本已停用，请保留输入并重新打开页面。',
      });
    }
    return true;
  }
}
