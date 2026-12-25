import { crudApi } from './api-client';

const table = 'qa_non_conformance';
function requireSuccess(result: {code?: number}) {
  if (result?.code !== 200) throw new Error('处置结果未确认');
}

export async function closeNonconformance(id: number) {
  requireSuccess(await crudApi.update(table, id, { status: 'CLOSED' }));
}

export async function saveNonconformance(fields: Record<string, unknown>, id: number | undefined, createNumber: () => string) {
  const payload = { ...fields };
  delete payload.status;
  if (id !== undefined) {
    // A concurrent closure must survive an edit from an older drawer.
    requireSuccess(await crudApi.update(table, id, payload));
  } else {
    requireSuccess(await crudApi.create(table, { ...payload, nc_no: createNumber(), status: 'OPEN' }));
  }
}
