import { ServiceUnavailableException } from '@nestjs/common';
import { HealthController } from './health.controller';

describe('HealthController readiness', () => {
  it('never returns key material from the public configuration probe', async () => {
    const controller = new HealthController({ query: jest.fn().mockResolvedValue([]) } as any);
    const before = process.env;
    try {
      process.env = { ...before, JWT_SECRET: 'synthetic-current-K4zQ', JWT_SECRET_PREV: 'synthetic-prior-X7wP' };
      const health = await controller.getHealth();
      expect(health.jwt).toEqual({
        loaded: true,
        rotation_active: true,
        expires_in: process.env.JWT_EXPIRES_IN || '24h',
        clock_tolerance_sec: 60,
      });
      expect(JSON.stringify(health)).not.toMatch(/K4zQ|X7wP/);
    } finally {
      process.env = before;
    }
  });

  it('returns READY when the database responds', async () => {
    const controller = new HealthController({ query: jest.fn().mockResolvedValue([{ '?column?': 1 }]) } as any);
    await expect(controller.getReadiness()).resolves.toMatchObject({ status: 'READY', db: 'connected' });
  });

  it('returns HTTP 503 when the database is unavailable', async () => {
    const controller = new HealthController({ query: jest.fn().mockRejectedValue(new Error('connection refused')) } as any);
    await expect(controller.getReadiness()).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
