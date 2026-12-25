import { checkOpening, checkFirstSiteBuild, checkReservedHouse } from './first-site-policy';

describe('first site release controls', () => {
  const original = process.env.PHOENIX_FIRST_SITE_HOUSE;
  afterEach(() => {
    if (original === undefined) delete process.env.PHOENIX_FIRST_SITE_HOUSE;
    else process.env.PHOENIX_FIRST_SITE_HOUSE = original;
  });
  it('rejects mismatched modes in both directions and missing pilot evidence', () => {
    delete process.env.PHOENIX_FIRST_SITE_HOUSE;
    checkFirstSiteBuild('0');
    expect(() => checkFirstSiteBuild('1')).toThrow('FIRST_SITE_BUILD_MISMATCH');
    process.env.PHOENIX_FIRST_SITE_HOUSE = 'A';
    checkFirstSiteBuild('1');
    for (const value of [undefined,'0','true']) expect(() => checkFirstSiteBuild(value)).toThrow('FIRST_SITE_BUILD_MISMATCH');
  });
  it('requires the dedicated lane and the bound login together', async () => {
    const login = (writer: boolean) => ({ query: jest.fn().mockResolvedValue([{writer}]) });
    delete process.env.PHOENIX_FIRST_SITE_HOUSE;
    await expect(checkReservedHouse(login(true),'A','ordinary')).rejects.toThrow('FIRST_SITE_LEGACY_CLOSED');
    process.env.PHOENIX_FIRST_SITE_HOUSE = 'A';
    await expect(checkReservedHouse(login(false),'A','ordinary')).rejects.toThrow('FIRST_SITE_LEGACY_CLOSED');
    await expect(checkReservedHouse(login(true),'A','legacy')).rejects.toThrow('FIRST_SITE_LEGACY_CLOSED');
    await checkReservedHouse(login(true),'A','ordinary');
    const previous = process.env.PHOENIX_WEB_FIRST_SITE;
    try {
      process.env.PHOENIX_WEB_FIRST_SITE = '1';
      const unbound = {query: jest.fn().mockResolvedValue([])};
      await expect(checkReservedHouse(unbound,'A','ordinary')).rejects.toThrow('FIRST_SITE_RESERVATION_REQUIRED');
    } finally {
      if (previous === undefined) delete process.env.PHOENIX_WEB_FIRST_SITE;
      else process.env.PHOENIX_WEB_FIRST_SITE = previous;
    }
  });
});

describe('first-site opening is reconciliation only',()=>{
  const base={boundary:{houses:[{houseCode:'HOUSE-A'}]},openingLines:[],rawCounts:[],
    decisions:[{disposition:'CARRY_FORWARD'}],referenceDecisions:[{classification:'RESOLVED'}]};
  const check=(patch:Record<string,unknown>)=>checkOpening({...base,...patch} as unknown as Parameters<typeof checkOpening>[0],'HOUSE-A');
  it('allows an unchanged boundary with carry-forward and resolved references',()=>expect(()=>check({})).not.toThrow());
  it.each([
    {openingLines:[{quantity:1}]},{rawCounts:[{quantity:1}]},{boundary:{houses:[{houseCode:'HOUSE-B'}]}},
    {decisions:[{disposition:'ARCHIVED_TEST'}]},{referenceDecisions:[{classification:'TEST'}]},
    {boundary:{houses:[{houseCode:'HOUSE-A'},{houseCode:'HOUSE-B'}]}},
  ])('rejects an ineligible opening %j',patch=>expect(()=>check(patch)).toThrow('FIRST_SITE_RECONCILIATION_ONLY'));
});
