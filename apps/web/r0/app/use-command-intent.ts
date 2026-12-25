import { useEffect, useState } from 'react';
import { request } from './client';
import { pendingRequest, releaseRequest, reserveRequest } from './intent-store';

// Only the opaque command id is persistent. The authenticated account, business
// area and warehouse determine which pending request can be offered for lookup.
export function useCommandIntent(scope: string, report: (error: unknown) => void) {
  const [record, setRecord] = useState({ scope: '', id: '' });
  const ready = record.scope === scope;
  const pending = ready ? record.id : '';
  const remember = (id: string) => setRecord({ scope, id });
  useEffect(() => {
    let live = true;
    pendingRequest(scope).then((id) => {
      if (live) setRecord({ scope, id });
    }).catch((error) => {
      if (live) {
        setRecord({ scope: '', id: '' });
        report(error);
      }
    });
    return () => { live = false; };
  }, [scope, report]);

  async function clear(id = pending) {
    if (id) remember(await releaseRequest(scope, id));
  }

  async function send(prepare: () => Promise<Record<string, unknown>>) {
    if (!ready) throw Error('待查请求号尚未读取，请检查浏览器存储后刷新');
    const token = crypto.randomUUID();
    const saved = await reserveRequest(scope, token);
    remember(saved);
    if (saved !== token) throw Error('另一个页面有未确认的请求，请先查回执');
    let sent = false;
    try {
      const data = await prepare();
      sent = true;
      const result = await request('ops', { ...data, key: token });
      await clear(token);
      return result;
    } catch (error) {
      const status = Number((error as { status?: number })?.status);
      // A lost response leaves the key reserved until the server confirms or retires it.
      if (!sent || (status >= 400 && status < 500)) await clear(token).catch(() => remember(token));
      throw error;
    }
  }
  return { ready, pending, clear, send };
}
