import { ForbiddenException } from '@nestjs/common';
import { AnalyticsController } from './analytics.controller';

describe('Historical shareholder dashboard', () => {
  it('blocks the unscoped aggregate before loading a shareholder balance', () => {
    const compute = jest.fn();
    const target = Object.assign(Object.create(AnalyticsController.prototype), {
      shareholders: { compute },
    }) as AnalyticsController;
    expect(() => target.shareholders_()).toThrow(ForbiddenException);
    expect(compute).not.toHaveBeenCalled();
  });
});
