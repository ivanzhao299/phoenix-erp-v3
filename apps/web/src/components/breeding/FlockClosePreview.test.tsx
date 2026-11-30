/** @vitest-environment jsdom */
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { useClosePreview } from './FlockClosePreview';

const read = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api-client', () => ({ default: read }));

it('only grants draft eligibility to the current successful preview, including when revisiting the same occupancy', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const requests: { path: string; resolve: (data: unknown) => void; reject: () => void }[] = [];
  read.mockImplementation((path: string) => {
    if (path.includes('/close-blockers?')) return Promise.resolve({ data: [] });
    return new Promise((resolve, reject) => requests.push({ path, resolve: data => resolve({ data }), reject: () => reject(new Error('offline')) }));
  });
  const valid = { quantity: 0, balanceVersion: 0, createBlockers: [], postCheck: { status: 'blocked', reasons: ['FLOCK_CLOSE_REPORT_REQUIRED'] } };
  function Form({ occupancy }: { occupancy: string }) {
    const { canDraft, preview } = useClosePreview(occupancy, '2026-11-30', 'REPORTED');
    return <button disabled={!canDraft} onClick={preview.reload}>{preview.loading ? 'loading' : preview.error ? 'error' : 'loaded'}</button>;
  }
  const render = (occupancy: string) => act(async () => root.render(<Form occupancy={occupancy} />));
  const button = () => host.querySelector('button')!;
  try {
    await render('A');
    await act(async () => requests[0].resolve(valid));
    expect(button().disabled).toBe(false);
    await render('B');
    await render('A');
    expect(button().disabled).toBe(true);
    expect(button().textContent).toBe('loading');
    await act(async () => requests[1].resolve(valid));
    expect(button().disabled).toBe(true);
    await act(async () => requests[2].resolve(valid));
    expect(button().disabled).toBe(false);
    await act(async () => button().click());
    expect(button().disabled).toBe(true);
    await act(async () => requests[3].reject());
    expect(button().textContent).toBe('error');
    expect(button().disabled).toBe(true);
    for (const [index, badData] of [ { ...valid, balanceVersion: null }, { ...valid, quantity: null },
      { ...valid, createBlockers: ['FLOCK_CLOSE_DUPLICATE'] }, { blockers: [] } ].entries()) {
      await render('case-' + index);
      await act(async () => requests[4 + index].resolve(badData));
      expect(button().disabled).toBe(true);
    }
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
