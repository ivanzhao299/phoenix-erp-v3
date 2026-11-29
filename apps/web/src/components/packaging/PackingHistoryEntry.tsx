'use client';

import { usePathname, useSearchParams } from 'next/navigation';
import PackingHistoryList from './PackingHistoryList';
import PackingRecordDetail from './PackingRecordDetail';

type EntryMode = 'history' | 'label' | 'handover';

export default function PackingHistoryEntry({ mode }: { mode: EntryMode }) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const packingCode = searchParams.get('packingCode');

  if (mode === 'history' || !packingCode) return <PackingHistoryList terminal mode={mode} />;

  const backParams = new URLSearchParams(searchParams.toString());
  backParams.delete('packingCode');
  const search = backParams.toString();
  const backHref = search ? `${pathname}?${search}` : pathname;

  return <PackingRecordDetail packingCode={packingCode} mode={mode} backHref={backHref} />;
}
