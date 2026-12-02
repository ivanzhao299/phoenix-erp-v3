import type { EntityManager } from 'typeorm';
import { validateFeedPurchaseLines } from './feed-purchase-lines';

describe('feed purchase line validation', () => {
  const corn = { material_code: 'MAT-CORN', normalized_name: 'corn', status: 'ACTIVE', unit: 'kg' };
  const query = jest.fn();
  const manager = { query } as unknown as EntityManager;
  beforeEach(() => query.mockReset());

  it('passes the original material code and blocks a mismatched base unit', async () => {
    query.mockResolvedValue([corn]);
    await expect(validateFeedPurchaseLines(manager, [{ itemCode: 'MAT-CORN', unit: 'kg' }], true)).resolves.toBeUndefined();
    await expect(validateFeedPurchaseLines(manager, [{ itemCode: 'MAT-CORN', unit: 'bag' }], true)).rejects.toThrow('库存基本单位');
  });

  it('preserves drafts and requires the user to resolve a known feed item before formal submit', async () => {
    const lines = [{ itemName: 'Corn', unit: 'kg' }];
    await expect(validateFeedPurchaseLines(manager, lines)).resolves.toBeUndefined();
    expect(query).not.toHaveBeenCalled();
    query.mockResolvedValue([corn]);
    await expect(validateFeedPurchaseLines(manager, lines, true)).rejects.toThrow('缺少原物料码');
    expect(query).toHaveBeenCalledWith(expect.stringContaining('FOR SHARE'), [[], ['corn']]);
  });

  it('keeps other procurement code types within their existing contract', async () => {
    query.mockResolvedValue([]);
    await expect(validateFeedPurchaseLines(manager, [{ itemCode: 'SUPPLIER-SKU', unit: 'case' }])).resolves.toBeUndefined();
  });
});
