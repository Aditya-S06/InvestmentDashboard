import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import { resetWorkRateLimitsForTests, workRateLimit, WORK_RATE_LIMITS } from '@/lib/security/work-rate-limit';

const db = vi.hoisted(() => ({
  $transaction:vi.fn(),$queryRaw:vi.fn(),$executeRaw:vi.fn(),
  personalTrade: { aggregate: vi.fn() },
  personalReview: { upsert: vi.fn() },
  paperTrade: { groupBy: vi.fn() },
  journalReview: { upsert: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn() },
}));
vi.mock('@/lib/prisma', () => ({ prisma: db }));
vi.mock('@/lib/security/mutation', () => ({ withMutationProtection: (handler: unknown) => handler }));
vi.mock('@/lib/paper/service', () => ({ getOrCreatePaperAccount: async () => ({ id: 'account' }) }));
vi.mock('@/lib/journal/http', () => ({
  requireJournalUser: async () => 'owner',
  readJsonObject: (request: Request) => request.json(),
  requiredDate: (value: string) => new Date(value),
  optionalString: () => null,
  journalJson: (value: unknown, status = 200) => Response.json(value, { status }),
  journalError: (error: unknown) => { throw error; },
}));
vi.mock('@/lib/paper/http', () => ({
  requirePaperUser: async () => 'owner',
  readJsonObject: (request: Request) => request.json(),
  optionalDate: (value: string) => new Date(value),
  optionalString: (value: unknown) => value ?? null,
  paperJson: (value: unknown, status = 200) => Response.json(value, { status }),
  paperError: (error: unknown) => { throw error; },
}));
import { POST as journalPost } from '@/app/api/journal/reviews/route';
import { GET as paperGet, POST as paperPost, PATCH as paperPatch } from '@/app/api/paper/reviews/route';

const start = new Date('2026-10-23T00:00:00Z');
const request = (body: object) => new Request('http://localhost/api/reviews', {
  method: 'POST', body: JSON.stringify(body),
});
const input = { periodStart: '2026-10-23T18:30:00Z', reviewType: 'DAY' };

beforeEach(() => {
  resetWorkRateLimitsForTests();
  vi.resetAllMocks();
  db.$transaction.mockImplementation(work=>work(db));
  db.$queryRaw.mockResolvedValue([{ allowed:true }]);
  db.journalReview.findFirst.mockResolvedValue({ id: 'review' });
  db.journalReview.updateMany.mockResolvedValue({ count:1 });
  db.personalReview.upsert.mockImplementation(async ({ create }) => create);
  db.journalReview.upsert.mockImplementation(async ({ create }) => ({ ...create,id:'review' }));
});

describe('bounded review aggregation', () => {
  it('rejects review list reads before database work when the read budget is empty', async () => {
    for (let i = 0; i < WORK_RATE_LIMITS.paperRead.perMinute; i++) workRateLimit('owner', 'paperRead');
    expect((await paperGet(new Request('http://localhost/api/paper/reviews'))).status).toBe(429);
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.journalReview.findFirst).not.toHaveBeenCalled();
  });
  it('rejects both review types and refresh before database work when their shared user budget is empty', async () => {
    for (let i = 0; i < WORK_RATE_LIMITS.review.perMinute; i++) workRateLimit('owner', 'review');
    expect((await journalPost(request(input))).status).toBe(429);
    expect((await paperPost(request(input))).status).toBe(429);
    expect((await paperPatch(request({ id: 'review', refreshSnapshot: true }))).status).toBe(429);
    expect(db.personalTrade.aggregate).not.toHaveBeenCalled();
    expect(db.paperTrade.groupBy).not.toHaveBeenCalled();
    expect(db.journalReview.findFirst).not.toHaveBeenCalled();
  });
  it.each(['DAY', 'WEEK'])('journal %s preserves precise sums and counts all rows including null P&L', async (reviewType) => {
    const sum = new Prisma.Decimal('90071992547409.91');
    db.personalTrade.aggregate.mockResolvedValue({ _sum: { realizedPnl: sum }, _count: { _all: 1000000 } });
    await journalPost(request({ ...input, reviewType }));
    expect(db.personalTrade.aggregate).toHaveBeenCalledWith({
      where: { userId: 'owner', status: 'CLOSED', closedAt: {
        gte: start, lt: new Date(reviewType === 'DAY' ? '2026-10-24T00:00:00Z' : '2026-10-30T00:00:00Z'),
      } }, _sum: { realizedPnl: true }, _count: { _all: true },
    });
    const { create, update } = db.personalReview.upsert.mock.calls[0][0];
    for (const data of [create, update]) {
      expect(data.netPnl).toBe(sum);
      expect(data.tradeCount).toBe(1000000);
    }
  });

  it('journal empty or all-null sums become zero without losing the count', async () => {
    db.personalTrade.aggregate.mockResolvedValue({ _sum: { realizedPnl: null }, _count: { _all: 3 } });
    await journalPost(request(input));
    expect(db.personalReview.upsert.mock.calls[0][0].create).toMatchObject({ netPnl: 0, tradeCount: 3 });
  });

  it.each(['POST', 'PATCH'])('paper %s uses a single bounded grouped snapshot', async (method) => {
    db.paperTrade.groupBy.mockResolvedValue([
      { planFollowed: true, _sum: { realizedPnl: new Prisma.Decimal('90071992547409.91') }, _count: { _all: 1 } },
      { planFollowed: false, _sum: { realizedPnl: new Prisma.Decimal('-0.02') }, _count: { _all: 2 } },
      { planFollowed: null, _sum: { realizedPnl: new Prisma.Decimal('0.01') }, _count: { _all: 1000000 } },
    ]);
    db.journalReview.findFirst.mockResolvedValue({ id: 'review', reviewType: 'WEEK', periodStart: start });
    if (method === 'POST') await paperPost(request({ ...input, reviewType: 'WEEK' }));
    else await paperPatch(request({ id: 'review', refreshSnapshot: true }));
    expect(db.paperTrade.groupBy).toHaveBeenCalledExactlyOnceWith({
      by: ['planFollowed'],
      where: { userId: 'owner', status: 'CLOSED', closedAt: { gte: start, lt: new Date('2026-10-30T00:00:00Z') } },
      _sum: { realizedPnl: true }, _count: { _all: true },
    });
    const data = method === 'POST' ? db.journalReview.upsert.mock.calls[0][0].create : db.journalReview.updateMany.mock.calls[0][0].data;
    expect(data.netPnl.toString()).toBe('90071992547409.9');
    expect(data.tradeCount).toBe(1000003);
    expect(data.adherenceSnapshot).toEqual({ followed: 1, graded: 3, percent: '33.3333' });
  });

  it.each([{ groups: [] }, { groups: [{ planFollowed: null, _sum: { realizedPnl: null }, _count: { _all: 2 } }] }])('paper ungraded populations keep null adherence', async ({ groups }) => {
    db.paperTrade.groupBy.mockResolvedValue(groups);
    await paperPost(request(input));
    const data = db.journalReview.upsert.mock.calls[0][0].create;
    expect(data.netPnl.toString()).toBe('0');
    expect(data.ruleAdherencePct).toBeNull();
    expect(data.adherenceSnapshot).toEqual({ followed: 0, graded: 0, percent: null });
  });
});
