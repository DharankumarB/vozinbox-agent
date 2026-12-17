import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => vi.unstubAllEnvs());

describe('background worker authorization', () => {
  it('rejects missing or incorrect bearer credentials on the Gmail sync worker', async () => {
    vi.stubEnv('CRON_SECRET', 'expected-secret');
    const { GET } = await import('@/app/api/cron/sync/route');
    const response = await GET(new Request('https://app.example/api/cron/sync?secret=expected-secret'));
    expect(response.status).toBe(403);
  });

  it('rejects requests without the configured bearer secret on the AI worker', async () => {
    vi.stubEnv('CRON_SECRET', 'expected-secret');
    const { GET } = await import('@/app/api/cron/analysis/route');
    const response = await GET(new Request('https://app.example/api/cron/analysis', {
      headers: { authorization: 'Bearer wrong-secret' },
    }));
    expect(response.status).toBe(403);
  });
});
