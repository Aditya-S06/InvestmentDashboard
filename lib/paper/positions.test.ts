import { Prisma } from '@prisma/client';
import { beforeEach, expect, it, vi } from 'vitest';
const db = vi.hoisted(() => ({ find: vi.fn(), run: vi.fn(), account: vi.fn(), quote: vi.fn(), rate: vi.fn() }));
vi.mock('@/lib/auth/require-user', () => ({ requireUser: async () => ({ userId: 'owner' }) }));
vi.mock('@/lib/prisma', () => ({ prisma: { $transaction: db.run } }));
vi.mock('@/lib/security/work-rate-limit', () => ({ workRateLimit: db.rate }));
vi.mock('@/lib/paper/service', () => ({ getOrCreatePaperAccount: async () => ({ id: 'account', cash: new Prisma.Decimal(1000) }) }));
vi.mock('@/lib/paper/market', () => ({ getPaperQuotes: db.quote }));
import { GET } from '@/app/api/paper/positions/route';
import { ProcessBusyError } from '@/lib/security/process-admission';
beforeEach(() => {
  vi.resetAllMocks(); db.rate.mockReturnValue(null);
  db.account.mockResolvedValue({ id:'account', cash:new Prisma.Decimal(1000) });
  db.run.mockImplementation(work => work({ $executeRaw: vi.fn(), paperTrade:{ findMany: db.find }, paperAccount:{findUnique:db.account} }));
});

it('projects financial columns and values every position in the returned book', async () => {
  db.find.mockResolvedValue([
    { id: 'a', symbol: 'AAPL', side: 'LONG', qty: new Prisma.Decimal(2), avgEntry: new Prisma.Decimal(100), stop: new Prisma.Decimal(99) },
    { id: 'b', symbol: 'MSFT', side: 'SHORT', qty: new Prisma.Decimal(1), avgEntry: new Prisma.Decimal(50), stop: new Prisma.Decimal(51) },
  ]);
  db.quote.mockResolvedValue({ AAPL: { price: 110 }, MSFT: { price: 40 } });
  const response = await GET();
  expect(response.status).toBe(200);
  expect(db.run).toHaveBeenCalledWith(expect.any(Function), { isolationLevel:'RepeatableRead',timeout:10000 });
  expect((await response.json()).summary).toMatchObject({ equity: '1180', grossExposure: '260', unrealizedPnl: '30', openPositionCount: 2, marketDataComplete: true });
  const selection = db.find.mock.calls[0][0];
  expect(selection).toMatchObject({ take: 501, where: { userId: 'owner', accountId: 'account', status: 'OPEN' } });
  expect(selection.select).not.toHaveProperty('postNotes');
  expect(selection.select).not.toHaveProperty('quantSnapshot');
});
it('rejects over-budget books before quotes and returns no partial totals', async () => {
  db.find.mockResolvedValue(Array.from({ length: 501 }, () => ({ symbol: 'AAPL' })));
  const response = await GET();
  expect(response.status).toBe(413);
  expect(await response.json()).not.toHaveProperty('summary');
  expect(db.quote).not.toHaveBeenCalled();
});
it('maps shared helper saturation to 503 with retry guidance', async () => {
  db.find.mockResolvedValue([]);
  db.quote.mockRejectedValue(new ProcessBusyError());
  const response = await GET();
  expect(response.status).toBe(503);
  expect(response.headers.get('Retry-After')).toBe('3');
});
