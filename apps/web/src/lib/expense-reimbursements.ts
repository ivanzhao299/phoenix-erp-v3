// Never trust embedded reimbursement rows from older expense servers. The list endpoint
// applies its own menu and company scope, including when the expense itself is readable.
export async function linkedReimbursements<T>(
  request: <R>(url: string, options?: RequestInit) => Promise<R>,
  expense: { id: number; company_code: string },
  canRead: boolean,
  signal?: AbortSignal,
): Promise<T[]> {
  const linked: T[] = [];
  if (!canRead || !expense.company_code) return linked;
  const params = new URLSearchParams({
    expenseRequestId: String(expense.id), companyCode: expense.company_code, pageSize: '100',
  });
  for (let page = 1; !signal?.aborted; page++) {
    params.set('page', String(page));
    const result = await request<{ data: T[]; total: number }>(
      `/api/v2/finance/expenses/reimbursements?${params}`, { signal },
    );
    linked.push(...result.data);
    if (linked.length >= result.total || result.data.length < 100) break;
  }
  return linked;
}
