import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetWorkRateLimitsForTests, workRateLimit, WORK_RATE_LIMITS } from './work-rate-limit';

beforeEach(() => { resetWorkRateLimitsForTests(); vi.spyOn(performance, 'now').mockReturnValue(0); });
afterEach(() => vi.restoreAllMocks());

describe('bounded work rate limits', () => {
  it('shares a user budget across requests and returns an exact refill delay', async () => {
    for (let i = 0; i < WORK_RATE_LIMITS.review.perMinute; i++) expect(workRateLimit('owner', 'review')).toBeNull();
    const denied = workRateLimit('owner', 'review')!;
    expect(denied.status).toBe(429);
    expect(denied.headers.get('Retry-After')).toBe('5');
    expect(denied.headers.get('Cache-Control')).toBe('no-store');
    expect(workRateLimit('other', 'review')).toBeNull();
    expect(workRateLimit('owner', 'checkpoint')).toBeNull();
    vi.mocked(performance.now).mockReturnValue(4999);
    expect(workRateLimit('owner', 'review')?.status).toBe(429);
    vi.mocked(performance.now).mockReturnValue(5000);
    expect(workRateLimit('owner', 'review')).toBeNull();
  });

  it('caps shared work without charging a rejected user and refills after idle time', () => {
    for (let i = 0; i < WORK_RATE_LIMITS.review.sharedPerMinute; i++) expect(workRateLimit(`user-${i}`, 'review')).toBeNull();
    expect(workRateLimit('new-user', 'review')?.status).toBe(503);
    vi.mocked(performance.now).mockReturnValue(60_000);
    for (let i = 0; i < WORK_RATE_LIMITS.review.perMinute; i++) expect(workRateLimit('new-user', 'review')).toBeNull();
    expect(workRateLimit('new-user', 'review')?.status).toBe(429);
  });

  it('bounds retained users without evicting active budgets', () => {
    // Desk summary's shared allowance permits >4096 distinct users over 50s.
    for (let i = 0; i < 4096; i++) {
      vi.mocked(performance.now).mockReturnValue(i * 12);
      expect(workRateLimit(`user-${i}`, 'deskSummary')).toBeNull();
    }
    expect(workRateLimit('extra', 'deskSummary')?.status).toBe(503);
    expect(workRateLimit('user-0', 'deskSummary')).toBeNull();
    vi.mocked(performance.now).mockReturnValue(120_000);
    expect(workRateLimit('extra', 'deskSummary')).toBeNull();
  }, 15000);
});
