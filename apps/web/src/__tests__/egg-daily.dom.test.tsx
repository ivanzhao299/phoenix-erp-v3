/** @vitest-environment jsdom */
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
const get = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api-client', () => ({ default: get }));
vi.mock('@/components/PageHeader', () => ({
  default: () => <header>鸡蛋库存日报</header>,
}));
vi.mock('@/contexts/LanguageContext', () => ({
  useLanguage: () => ({ t: (_: string, fallback: string) => fallback }),
}));
import Page from '@/app/(admin)/warehouse/egg-daily/page';

it('选择鸡场、显示已启用分档、钻取已出具版本，切场清理明细', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const col = {
    key: 'GRADE_1/RED',
    grade: 'GRADE_1',
    shell: 'RED',
    enabled: true,
    opening: 0,
    production: 180,
    otherIn: 0,
    out: 0,
    internal: 0,
    adjustment: 0,
    closing: 180,
    lifts: 1,
    age: 1,
  };
  get.mockImplementation(async (path: string) => {
    if (path.endsWith('/options'))
      return {
        data: {
          today: '2026-11-30',
          farms: [
            { code: 'A', name: '场甲' },
            { code: 'B', name: '场乙' },
          ],
        },
      };
    if (path.includes('/details?'))
      return {
        data: {
          rows: [
            {
              batch: 'BATCH-001',
              warehouse: '仓甲',
              quantity: 180,
              eggDate: '2026-11-30',
            },
          ],
          count: 1,
          offset: 0,
        },
      };
    if (path.includes('/attribution?'))
      return {
        data: {
          count: 1,
          rows: [{
            warehouse: path.includes('scope=farm') ? '待核仓甲' : '待归属仓乙',
            batch: 'UNASSIGNED-01', unit: null, opening: '5', change: '-5',
            balance: '0', activity: true, reason: 'NO_CANDIDATE',
            candidateCount: 0, latestAt: '2026-12-04T04:00:00Z', reference: 'IN-01',
          }],
        },
      };
    return {
      data: {
        date: '2026-11-30',
        farm: path.includes('farmCode=A') ? '场甲' : '场乙',
        version: 'v1',
        scope: '全场',
        asOf: '2026-11-30T13:00:00Z',
        closed: true,
        covered: true,
        columns: [col],
        total: col,
        issues: [],
        attribution: { farmCount: 1, companyCount: 1, version: 'attr-v1' },
      },
    };
  });
  try {
    await act(async () => root.render(<Page />));
    expect(host.querySelector('h2')?.textContent).toContain('场甲');
    expect(host.textContent).toContain('本场相关待核：1');
    const attributionButton = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('本场相关待核'))!;
    await act(async () => attributionButton.click());
    expect(host.textContent).toContain('待核仓甲');
    expect(get.mock.calls.at(-1)?.[0]).toContain('version=attr-v1');
    expect(get.mock.calls.at(-1)?.[0]).toContain('scope=farm');
    expect(host.textContent).toContain('本日有实物变动');
    const companyButton = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('公司可见仓待归属'))!;
    await act(async () => companyButton.click());
    expect(host.textContent).toContain('待归属仓乙');
    expect(host.textContent).not.toContain('待核仓甲');
    expect(get.mock.calls.at(-1)?.[0]).toContain('scope=company');
    const cell = host.querySelector<HTMLButtonElement>(
      'button[aria-label="1号蛋 · 红壳 日产蛋入库"]',
    )!;
    await act(async () => cell.click());
    expect(host.textContent).toContain('BATCH-001');
    expect(get.mock.calls.at(-1)?.[0]).toContain('version=v1');
    const farm = host.querySelector('select')!;
    await act(async () => {
      farm.value = 'B';
      farm.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(host.querySelector('h2')?.textContent).toContain('场乙');
    expect(host.textContent).not.toContain('BATCH-001');
    expect(host.textContent).not.toContain('待核仓甲');
    expect(host.textContent).not.toContain('待归属仓乙');
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
