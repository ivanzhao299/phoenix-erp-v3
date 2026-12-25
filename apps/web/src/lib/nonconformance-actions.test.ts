import { beforeEach, expect, it, vi } from 'vitest';
import { closeNonconformance, saveNonconformance } from './nonconformance-actions';

const api = vi.hoisted(() => ({ create: vi.fn(), update: vi.fn() }));
vi.mock('./api-client', () => ({ crudApi: api }));
beforeEach(() => vi.resetAllMocks());

it('only creates a number and OPEN status on creation', async () => {
  api.create.mockResolvedValue({code:200});
  await saveNonconformance({qty:2}, undefined, () => 'NCR-1');
  expect(api.create).toHaveBeenCalledWith('qa_non_conformance',{qty:2,status:'OPEN',nc_no:'NCR-1'});
});

it('does not reopen a record closed after the edit drawer was opened', async () => {
  api.update.mockResolvedValue({code:200});
  const number = vi.fn();
  await saveNonconformance({qty:1,status:'OPEN'}, 17, number);
  expect(api.update).toHaveBeenCalledWith('qa_non_conformance',17,{qty:1});
  expect(number).not.toHaveBeenCalled();
});

it('propagates transport errors and unsuccessful business receipts', async () => {
  api.update.mockResolvedValueOnce({code:409}).mockRejectedValueOnce(new Error('failed'));
  await expect(closeNonconformance(17)).rejects.toThrow();
  await expect(saveNonconformance({qty:1},17,vi.fn())).rejects.toThrow('failed');
  expect(api.update).toHaveBeenNthCalledWith(1,'qa_non_conformance',17,{status:'CLOSED'});
});
