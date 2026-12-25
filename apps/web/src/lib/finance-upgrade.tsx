'use client';

import { useEffect, useState } from 'react';

const revision = process.env.NEXT_PUBLIC_FINANCE_REVISION;
const contract = 'expense-split-v1';
const lastReload = 'phoenix_finance_reload_at';
let writes = 0;

async function probe() {
  const response = await fetch('/finance2/client-revision', {
    method: 'HEAD', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000),
  });
  const remote = response.headers.get('X-Phoenix-Finance-Revision');
  if (response.status !== 204 || !remote || !/^[a-f0-9]{40}$/.test(remote)) throw Error('版本暂不可用');
  return { remote, compatible: response.headers.get('X-Phoenix-Finance-Contract') === contract };
}

// Never retry a write. A newer compatible bundle can wait until this draft is saved.
export async function expenseFetch(input: string, options: RequestInit) {
  const headers = new Headers(options.headers);
  if (input.startsWith('/api/v2/finance/expenses') && revision) {
    headers.set('X-Phoenix-Finance-Revision', revision);
    headers.set('X-Phoenix-Finance-Contract', contract);
  }
  if (!options.method || options.method.toUpperCase() === 'GET') {
    // Pre-split APIs embed reimbursement data in summary and detail. Don't request them on rollback.
    if (/^\/api\/v2\/finance\/expenses\/(summary|[0-9]+)(?:\?|$)/.test(input)) {
      const api = await fetch('/api/v2/finance/expenses/client-contract/read', {
        headers, cache: 'no-store', redirect: 'error',
        signal: AbortSignal.any([AbortSignal.timeout(5000), ...(options.signal ? [options.signal] : [])]),
      });
      const info = api.status === 200 ? await api.json().catch(() => null) : null;
      if (!revision || info?.contract !== contract) throw Error('费用服务版本或权限发生变化，停止读取。');
    }
    return fetch(input, { ...options, headers, cache: 'no-store', redirect: 'error' });
  }
  writes++;
  try {
    const result = await probe().catch(() => null);
    if (!result?.compatible) throw Error('无法确认费用接口版本，未发送申请，当前输入已保留。');
    const api = await fetch('/api/v2/finance/expenses/client-contract', {
      headers, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000),
    }).catch(() => null);
    const info = api?.status === 200 ? await api.json().catch(() => null) : null;
    if (!revision || info?.contract !== contract) {
      throw Error('费用服务版本或权限发生变化，未发送申请，当前输入已保留。');
    }
    const response = await fetch(input, { ...options, headers, redirect: 'error' });
    if (response.status === 409) {
      const problem = await response.clone().json().catch(() => null);
      if (problem?.code === 'EXPENSE_CLIENT_RETIRED') throw Error(problem.message);
    }
    return response;
  } finally {
    writes--;
  }
}

// Older installations may have a root worker. Do not register a new one or purge other applications.
async function retireOldPages() {
  if ('caches' in window) {
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => /^phoenix-v3-sw-[\w-]+-runtime$/.test(k)).map(k => caches.delete(k)));
  }
  if ('serviceWorker' in navigator) {
    const registration = await navigator.serviceWorker.getRegistration('/');
    if (registration?.active?.scriptURL === location.origin + '/sw.js') await registration.update();
  }
}

export function FinanceUpgrade({ busy = false }: { busy?: boolean }) {
  const [notice, setNotice] = useState('');
  useEffect(() => {
    void retireOldPages().catch(() => undefined);
  }, []);
  useEffect(() => {
    let closed = false;
    let checking = false;
    const check = async () => {
      if (checking || closed || document.visibilityState !== 'visible' || !navigator.onLine) return;
      checking = true;
      try {
        const result = await probe();
        if (closed || document.visibilityState !== 'visible') return;
        if (result.remote === revision && result.compatible) {
          setNotice('');
          return;
        }
        if (busy || writes) {
          setNotice('财务页面有更新，当前输入已保留，编辑期间不会自动刷新。');
          return;
        }
        // A mixed-version load balancer or an old cached document must not cause a reload loop.
        const now = Date.now();
        if (now - Number(sessionStorage.getItem(lastReload) || 0) < 120000) {
          setNotice('财务页面版本正在切换，稍后自动重试。');
          return;
        }
        sessionStorage.setItem(lastReload, String(now));
        window.location.reload();
      } catch {
        // Offline, unauthenticated or malformed responses are never upgrade instructions.
      } finally {
        checking = false;
      }
    };
    void check();
    const timer = window.setInterval(check, 60000);
    document.addEventListener('visibilitychange', check);
    window.addEventListener('online', check);
    window.addEventListener('pageshow', check);
    return () => {
      closed = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('online', check);
      window.removeEventListener('pageshow', check);
    };
  }, [busy]);
  return notice ? <div role="status" className="px-4 py-2 text-sm">{notice}</div> : null;
}
