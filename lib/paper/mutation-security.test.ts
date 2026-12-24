import { Prisma } from '@prisma/client';
import { beforeEach, expect, it, vi } from 'vitest';
const db = vi.hoisted(() => ({
  run: vi.fn(), find: vi.fn(), update: vi.fn(), remove: vi.fn(), query: vi.fn(), execute: vi.fn(),
  equity: vi.fn(), quote: vi.fn(),
}));
vi.mock('@/lib/prisma', () => ({ prisma: { $transaction: db.run } }));
vi.mock('@/lib/auth/require-user', () => ({ requireUser: async () => ({ userId: 'owner' }) }));
vi.mock('@/lib/security/mutation', () => ({ withMutationProtection: (handler: unknown) => handler }));
vi.mock('@/lib/security/work-rate-limit', () => ({ workRateLimit: () => null }));
vi.mock('@/lib/paper/service', () => ({ bookEquity: db.equity }));
vi.mock('@/lib/paper/market', () => ({ getPaperQuote: db.quote, normalizeUsEquitySymbol: (symbol: string) => symbol }));
import { PATCH, DELETE } from '@/app/api/paper/trades/[id]/route';
import { clearPaperTradeDetails } from './read-trade';
const decimal = (value: number) => new Prisma.Decimal(value);
const trade = { id: 'trade', userId: 'owner', status: 'OPEN', side: 'LONG', qty: decimal(1), avgEntry: decimal(100),
  stop: decimal(99), account: { id: 'account', cash: decimal(1000) }, fills: [{ id: 'fill' }] };
const context = { params: Promise.resolve({ id: 'trade' }) };
const request = (method: string, body?: unknown) => new Request('http://localhost/api/paper/trades/trade', {
  method, ...(body ? { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } } : {}),
});
beforeEach(() => {
  vi.resetAllMocks();
  db.query.mockResolvedValue([{ allowed: true }]);
  db.find.mockResolvedValue(trade);
  db.update.mockResolvedValue({ count: 1 });
  db.equity.mockResolvedValue(decimal(1000));
  db.run.mockImplementation(work => work({ $queryRaw: db.query, $executeRaw: db.execute,
    paperTrade: { findFirst: db.find, updateMany: db.update, deleteMany: db.remove } }));
});

it('revalidates stop risk with fresh quantity when a concurrent ADD forces retry', async () => {
  let writes = 0;
  db.update.mockImplementation(async () => {
    if (++writes === 1) { db.find.mockResolvedValue({ ...trade, qty: decimal(2) }); throw { code: 'P2034' }; }
    return { count: 1 };
  });
  const response = await PATCH(request('PATCH', { stop: 90 }), context);
  expect(response.status).toBe(400);
  expect((await response.json()).error).toContain('exceeds');
  expect(db.run).toHaveBeenCalledTimes(2);
  expect(db.equity).toHaveBeenCalledTimes(2);
  expect(db.update).toHaveBeenCalledTimes(1);
  expect(db.run).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'Serializable', timeout: 10000 });
});

it('deletes only while status and empty ledger still satisfy the atomic predicate', async () => {
  db.find.mockResolvedValue({ id: 'trade' });
  db.remove.mockImplementation(async ({ where }) => {
    expect(where).toEqual({ id: 'trade', userId: 'owner', status: { in: ['PLANNED','CANCELLED'] }, fills: { none: {} } });
    // A rival fill committed before the DELETE predicate was evaluated.
    return { count: 0 };
  });
  expect((await DELETE(request('DELETE'), context)).status).toBe(409);
  db.remove.mockResolvedValue({ count: 1 });
  expect((await DELETE(request('DELETE'), context)).status).toBe(200);
});

it('clears optional legacy payload without fetching it, while rejecting financial changes', async () => {
  const result = await clearPaperTradeDetails('owner','trade', { clearDetails: true, postNotes: null, quantSnapshot: null });
  expect(result.detailUnavailable).toBe(true);
  expect(db.query).not.toHaveBeenCalled();
  expect(db.find).toHaveBeenCalledWith({ where: { id: 'trade', userId: 'owner' }, select: expect.not.objectContaining({ postNotes: true }) });
  await expect(clearPaperTradeDetails('owner','trade', { clearDetails: true, qty: 0 })).rejects.toThrow(/only accepts/);
  await expect(clearPaperTradeDetails('owner','trade', { clearDetails: true, postNotes: 'replacement' })).rejects.toThrow(/only accepts/);
});
