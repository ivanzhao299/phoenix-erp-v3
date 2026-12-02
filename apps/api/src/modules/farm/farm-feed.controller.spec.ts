import { FarmFeedController } from './farm-feed.controller';
import { FarmFeedService } from './farm-feed.service';
import { REQUIRE_MENU_KEY } from '../../common/guards/menu.guard';

describe('FarmFeedController ledger save payload compatibility', () => {
  const date = '2026-07-20';
  const env = process.env;
  beforeEach(() => {
    process.env = { ...env, FARM_FEED_HISTORY_READERS: '01', FARM_FEED_HISTORY_WRITERS: '02', FARM_FEED_CUTOVER_OPERATORS: '03' };
  });
  afterEach(() => { process.env = env; });

  function setup() {
    const feedService = {
      saveScopedDay: jest.fn().mockResolvedValue({ version: 1 }),
      saveLedger: jest.fn().mockResolvedValue({ code: 200, data: [] }),
      getHouses: jest.fn().mockResolvedValue([]),
      getControl: jest.fn().mockResolvedValue({ state: 'LEGACY', today: date }),
      getLedger: jest.fn().mockResolvedValue({ code: 200, data: [] }),
      getLedgerRange: jest.fn(),
      changeControl: jest.fn().mockResolvedValue({ state: 'FROZEN', version: 1 }),
    };
    return { controller: new FarmFeedController(feedService as unknown as FarmFeedService), ...feedService };
  }

  function request(userId: string, isGlobal = true) {
    return { dataScope: { isGlobal }, user: { userId, permissions: ['MENU_BREEDING:V,E', 'MENU_FARM_FEED:V,E'] } };
  }

  it('keeps both legacy payload keys for the named writer and isolates read authority', async () => {
    const { controller, saveLedger, getLedger } = setup();
    const items = [{ material_name: 'A' }];
    await expect(controller.saveLedger({ date, items }, request('02'))).resolves.toEqual({ code: 200, data: [] });
    await controller.saveLedger({ date, rows: items }, request('02'));
    expect(saveLedger).toHaveBeenNthCalledWith(2, date, items, '02');
    await expect(controller.saveLedger({ date, items }, request('01'))).rejects.toThrow('登记经办资格');
    await expect(controller.getLedger(date, request('02'))).rejects.toThrow('历史经办人');
    await controller.getLedger(date, request('01'));
    expect(getLedger).toHaveBeenCalledWith(date, false);
  });

  it('refuses unlisted global administrators and local users on both historical read routes', async () => {
    const { controller, getLedger, getLedgerRange } = setup();
    const admin = { ...request('04'), user: { userId: '04', roles: ['ROLE_ADMIN'], permissions: ['*'] } };
    await expect(controller.getLedger(date, admin)).rejects.toThrow('历史经办人');
    await expect(controller.getLedgerRange(date, date, request('01', false))).rejects.toThrow('历史经办人');
    expect(getLedger).not.toHaveBeenCalled();
    expect(getLedgerRange).not.toHaveBeenCalled();
  });

  it('removes legacy reads after test ledger retirement even for a previously authorized reader', async () => {
    const { controller, getControl, getLedger, getLedgerRange } = setup();
    getControl.mockResolvedValue({ state: 'OPEN', today: date, legacy_retired: true } as never);
    await expect(controller.scopedRollout(request('01'))).resolves.toMatchObject({
      data: { phase: 'ACTIVE', canReadLegacy: false, canWriteLegacy: false },
    });
    await expect(controller.getLedger(date, request('01'))).rejects.toMatchObject({ status: 410 });
    await expect(controller.getLedgerRange(date, date, request('01'))).rejects.toMatchObject({ status: 410 });
    expect(getLedger).not.toHaveBeenCalled();
    expect(getLedgerRange).not.toHaveBeenCalled();
  });

  it('requires a separately named cutover operator and a real session actor', async () => {
    const { controller, changeControl, saveScopedDay } = setup();
    await expect(controller.changeCutover({ action: 'FREEZE' }, request('02'))).rejects.toThrow('切换经办资格');
    await controller.changeCutover({ action: 'FREEZE' }, request('03'));
    expect(changeControl).toHaveBeenCalledWith({ action: 'FREEZE' }, '03');
    await expect(controller.saveScopedDay({}, { user: { username: 'username-only' } })).rejects.toThrow('会话经办人');
    expect(saveScopedDay).not.toHaveBeenCalled();
  });

  it('returns cutover state to a named operator with global scope and performs no write', async () => {
    const { controller, getControl, changeControl } = setup();
    const scoped = request('03', false);
    const impersonated = { ...request('03'), user: { ...request('03').user, impersonatedBy: '01' } };
    for (const caller of [request('02'), scoped, impersonated]) {
      await expect(controller.getCutover(caller)).rejects.toThrow('切换经办资格');
    }
    expect(getControl).not.toHaveBeenCalled();
    const control = { state: 'FROZEN', version: 3, today: date };
    getControl.mockResolvedValueOnce(control);
    await expect(controller.getCutover(request('03'))).resolves.toEqual({ code: 200, data: control });
    getControl.mockResolvedValueOnce(null);
    await expect(controller.getCutover(request('03'))).resolves.toEqual({ code: 200, data: null });
    expect(changeControl).not.toHaveBeenCalled();
    expect(Reflect.getMetadata(REQUIRE_MENU_KEY, FarmFeedController.prototype.getCutover)).toMatchObject({
      menu: 'MENU_BREEDING', perm: 'E',
    });
  });

  it('guards local henhouse creation with the create action, not the edit action', () => {
    const requirement = Reflect.getMetadata(
      REQUIRE_MENU_KEY,
      FarmFeedController.prototype.createHouse,
    );

    expect(requirement).toEqual({
      menu: 'MENU_FARM_MASTER',
      perm: 'C',
      altMenus: ['MENU_FARM_DATA'],
      denialMessage: undefined,
    });
  });

  it('returns the full active house list for an administrator global scope', async () => {
    const { controller, getHouses } = setup();

    await controller.getHouses({
      user: { roles: ['ROLE_ADMIN'], storeCode: 'ALL' },
      dataScope: { isGlobal: true },
    });

    expect(getHouses).toHaveBeenCalledWith();
  });

  it('passes a single-farm user scope through to the house query', async () => {
    const { controller, getHouses } = setup();

    await controller.getHouses({
      user: { roles: ['ROLE_FARM_MGR'], storeCode: 'LPH_MENGSAI' },
      dataScope: {
        isGlobal: false,
        allowedFarmCodes: ['LPH_MENGSAI'],
        allowedSiteCodes: [],
        allowedCompanyCodes: ['COMP-LAO-AGRI'],
      },
    });

    expect(getHouses).toHaveBeenCalledWith(
      ['LPH_MENGSAI'],
      [],
      ['COMP-LAO-AGRI'],
    );
  });

  it('fails closed without querying houses when a non-global user has no scope', async () => {
    const { controller, getHouses } = setup();

    await expect(controller.getHouses({
      user: { roles: ['ROLE_FARM_MGR'], storeCode: 'ALL' },
      dataScope: {
        isGlobal: false,
        allowedFarmCodes: [],
        allowedSiteCodes: [],
        allowedCompanyCodes: [],
      },
    })).resolves.toEqual({ code: 200, data: [] });

    expect(getHouses).not.toHaveBeenCalled();
  });
});
