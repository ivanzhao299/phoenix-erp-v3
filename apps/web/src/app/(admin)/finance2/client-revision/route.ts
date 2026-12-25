export const dynamic = 'force-dynamic';

export function HEAD() {
  return new Response(null, {
    status: 204,
    headers: {
      'Cache-Control': 'private, no-store',
      'X-Phoenix-Finance-Revision': process.env.NEXT_PUBLIC_FINANCE_REVISION ?? '',
      'X-Phoenix-Finance-Contract': 'expense-split-v1',
    },
  });
}
