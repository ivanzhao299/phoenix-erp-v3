import { EggDailyService } from './egg-daily.service';

describe('EggDailyService commit time scheduler', () => {
  it('does not even probe the database when background work is fenced', async () => {
    const query = jest.fn();
    const runScheduled = jest.fn().mockResolvedValue(undefined);
    const service = new EggDailyService({ query } as never, {} as never, { runScheduled } as never);
    await service.persistCommitTimes();
    expect(runScheduled).toHaveBeenCalledWith('wms.egg-daily-commit-times', 'LOCAL', expect.any(Function));
    expect(query).not.toHaveBeenCalled();
  });

  it('runs the existing commit time recovery only after LOCAL admission', async () => {
    const query = jest.fn().mockResolvedValueOnce([{ ready: true }]).mockResolvedValueOnce([]);
    const runScheduled = jest.fn(async (_name: string, _kind: string, admitted: () => Promise<void>) => admitted());
    const service = new EggDailyService({ query } as never, {} as never, { runScheduled } as never);
    await service.persistCommitTimes();
    expect(query).toHaveBeenNthCalledWith(1, "SELECT to_regprocedure('egg_daily_resolve_commits()') IS NOT NULL AS ready");
    expect(query).toHaveBeenNthCalledWith(2, 'SELECT egg_daily_resolve_commits()');
  });
});
