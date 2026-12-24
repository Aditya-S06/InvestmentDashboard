import { NextResponse } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  auth: vi.fn(),
  trades: { findFirst: vi.fn(), findMany: vi.fn(), updateMany: vi.fn(), create: vi.fn() },
  fills: { findFirst: vi.fn(), findMany: vi.fn() },
  execute: vi.fn(), excursion: vi.fn(),
}));
vi.mock('@/lib/auth/require-user', () => ({ requireUser: db.auth }));
vi.mock('@/lib/prisma', () => ({ prisma: { paperTrade: db.trades, paperTradeFill: db.fills, $queryRaw: db.fills.findMany } }));
vi.mock('@/lib/security/mutation', () => ({ withMutationProtection: (handler: unknown) => handler }));
vi.mock('@/lib/paper/read-trade', () => ({
  readPaperTradeForDisplay: (userId:string,id:string) => db.trades.findFirst({ where:{ id,userId } }),
  mutatePaperTrade: async (userId:string,id:string, validate: (tx:unknown,trade:unknown)=>Promise<unknown>) => {
    const trade = await db.trades.findFirst({ where:{id,userId},include:{account:true,fills:{take:1,select:{id:true}}} });
    const data = await validate({},trade);
    await db.trades.updateMany({where:{id,userId},data});
    return db.trades.findFirst({where:{id,userId}});
  },
}));
vi.mock('./market', () => ({ getPaperQuote: vi.fn(), normalizeUsEquitySymbol: (symbol: string) => symbol }));
vi.mock('./service', () => ({ executePaperFill: db.execute, updateTradeExcursion: db.excursion,
  getBookEquityForUser: vi.fn(), getOrCreatePaperAccount: vi.fn() }));
import { GET as fillsGet, POST as fillsPost } from '@/app/api/paper/trades/[id]/fills/route';
import { GET as listGet } from '@/app/api/paper/trades/route';
import { GET as detailGet, PATCH as detailPatch } from '@/app/api/paper/trades/[id]/route';
import { FILL_HISTORY_LIMITS, tradeSummarySelect } from './history';

const context = { params: Promise.resolve({ id: 'trade-one' }) };
const timestamp = new Date('2026-10-01T12:00:00Z');
const request = (query = '') => new Request('http://localhost/api/paper/trades/trade-one/fills' + query);
const row = (index: number) => ({ id: `fill-${String(index).padStart(4, '0')}`, side: 'BUY', type: 'ENTRY',
  qty: '0.1', price: '100', fee: '0', filledAt: timestamp });
const scalarTrade = { id: 'trade-one', status: 'OPEN', userId: 'owner', postNotes: 'Saved notes' };

beforeEach(() => {
  vi.resetAllMocks();
  db.auth.mockResolvedValue({ userId: 'owner' });
  db.trades.findFirst.mockResolvedValue(scalarTrade);
  db.trades.findMany.mockResolvedValue([]);
  db.fills.findMany.mockResolvedValue([]);
  db.execute.mockResolvedValue(scalarTrade);
});

describe('owner-scoped fill pages', () => {
  it('defaults to 25 rows and fetches only one extra row to detect another page', async () => {
    const rows = Array.from({ length: 26 }, (_, index) => row(index));
    db.fills.findMany.mockResolvedValue(rows);
    const response = await fillsGet(request(), context);
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.items).toHaveLength(25);
    expect(data.nextCursor).toBe(rows[24].id);
    expect(db.trades.findFirst).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'trade-one', userId: 'owner' }, select: { id: true },
    });
    const query = db.fills.findMany.mock.calls[0][0];
    expect(query.text).toContain('trade."userId" = $');
    expect(query.values).toEqual(['trade-one', 'owner', 26]);

  });

  it('uses strict timestamp/creation/id keyset predicates for equal timestamps', async () => {
    db.fills.findFirst.mockResolvedValue({ id: 'fill-0002', filledAt: timestamp, createdAt: timestamp });
    db.fills.findMany.mockResolvedValue([row(1), row(0)]);
    const response = await fillsGet(request('?limit=2&cursor=fill-0002'), context);
    expect(await response.json()).toMatchObject({ items: [{ id: 'fill-0001' }, { id: 'fill-0000' }], nextCursor: null });
    expect(db.fills.findFirst).toHaveBeenCalledWith({
      where: { tradeId: 'trade-one', trade: { userId: 'owner' }, id: 'fill-0002' },
      select: { id: true, filledAt: true, createdAt: true },
    });
    const query = db.fills.findMany.mock.calls[0][0];
    expect(query.text).toContain('(fill."filledAt", fill."createdAt", fill.id) <');
    expect(query.values).toEqual(['trade-one', 'owner', timestamp, timestamp, 'fill-0002', 3]);

  });

  it.each(['0', '-1', '1.5', '101', 'Infinity', 'abc', ''])('rejects invalid limit %s before database work', async limit => {
    expect((await fillsGet(request('?limit=' + limit), context)).status).toBe(400);
    expect(db.trades.findFirst).not.toHaveBeenCalled();
    expect(db.fills.findMany).not.toHaveBeenCalled();
  });

  it('enforces the maximum page size and returns an explicit empty final page', async () => {
    expect(await (await fillsGet(request('?limit=100'), context)).json()).toEqual({ items: [], nextCursor: null });
    expect(db.fills.findMany.mock.calls[0][0].values.at(-1)).toBe(FILL_HISTORY_LIMITS.maxPage + 1);
  });

  it.each(['', 'a'.repeat(129), 'bad%2Fcursor'])('rejects malformed cursor %s before database work', async cursor => {
    expect((await fillsGet(request('?cursor=' + cursor), context)).status).toBe(400);
    expect(db.trades.findFirst).not.toHaveBeenCalled();
  });

  it('rejects missing, deleted, other-trade, and other-owner cursors without querying a page', async () => {
    db.fills.findFirst.mockResolvedValue(null);
    const response = await fillsGet(request('?cursor=foreign-fill'), context);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid fill cursor' });
    expect(db.fills.findFirst.mock.calls[0][0].where).toEqual({
      id: 'foreign-fill', tradeId: 'trade-one', trade: { userId: 'owner' },
    });
    expect(db.fills.findMany).not.toHaveBeenCalled();
  });

  it('denies anonymous and unowned trade reads before querying fill records', async () => {
    db.auth.mockResolvedValueOnce(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }));
    expect((await fillsGet(request(), context)).status).toBe(401);
    expect(db.trades.findFirst).not.toHaveBeenCalled();
    db.trades.findFirst.mockResolvedValue(null);
    expect((await fillsGet(request(), context)).status).toBe(404);
    expect(db.fills.findFirst).not.toHaveBeenCalled();
    expect(db.fills.findMany).not.toHaveBeenCalled();
  });
});

describe('trade responses separate fill history', () => {
  it('lists scalar summaries without fills, free-form notes, or JSON snapshots', async () => {
    db.trades.findMany.mockResolvedValue(Array.from({ length: 3 }, (_, index) => ({ id: `trade-${index}` })));
    const response = await listGet(new Request('http://localhost/api/paper/trades?limit=2'));
    expect(await response.json()).toEqual({ items: [{ id: 'trade-0' }, { id: 'trade-1' }], nextCursor: 'trade-1' });
    expect(db.trades.findMany).toHaveBeenCalledWith({
      where: { userId: 'owner' }, select: tradeSummarySelect,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 3,
    });
    for (const field of ['fills', 'thesis', 'invalidation', 'postNotes', 'regimeSnapshot', 'quantSnapshot']) {
      expect(tradeSummarySelect).not.toHaveProperty(field);
    }
  });

  it('detail keeps notes and ownership while omitting relation hydration', async () => {
    expect(await (await detailGet(request(), context)).json()).toEqual(scalarTrade);
    expect(db.trades.findFirst).toHaveBeenCalledExactlyOnceWith({ where: { id: 'trade-one', userId: 'owner' } });
  });

  it('patch loads at most one fill for cancellation eligibility and returns no collection', async () => {
    db.trades.findFirst.mockResolvedValueOnce({ ...scalarTrade, fills: [] }).mockResolvedValueOnce(scalarTrade);
    const response = await detailPatch(new Request(request().url, { method: 'PATCH', body: JSON.stringify({ postNotes: 'Saved notes' }) }), context);
    expect(response.status).toBe(200);
    expect(await response.json()).not.toHaveProperty('fills');
    expect(db.trades.findFirst.mock.calls[0][0].include.fills).toEqual({ take: 1, select: { id: true } });
    expect(db.trades.findFirst.mock.calls[1][0]).toEqual({ where: { id: 'trade-one', userId: 'owner' } });
  });

  it('still rejects cancellation of a filled planned trade', async () => {
    db.trades.findFirst.mockResolvedValue({ ...scalarTrade, status: 'PLANNED', fills: [{ id: 'fill-one' }] });
    const response = await detailPatch(new Request(request().url, { method: 'PATCH', body: JSON.stringify({ status: 'CANCELLED' }) }), context);
    expect(response.status).toBe(400);
    expect(db.trades.updateMany).not.toHaveBeenCalled();
  });

  it('fill mutations preserve status and return the updated scalar trade', async () => {
    const response = await fillsPost(new Request(request().url, { method: 'POST', body: JSON.stringify({ side: 'BUY', type: 'ADD', qty: '1', price: '100' }) }), context);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual(scalarTrade);
    expect(db.excursion).not.toHaveBeenCalled();
    expect(db.fills.findMany).not.toHaveBeenCalled();
  });
});
