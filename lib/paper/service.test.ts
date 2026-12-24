import { Prisma } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  transaction: {
    $queryRaw: vi.fn(), $executeRaw: vi.fn(),
    paperTrade: { findFirst: vi.fn(), findMany: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    paperTradeFill: { findFirst: vi.fn(), aggregate: vi.fn(), create: vi.fn() },
    paperAccount: { update: vi.fn() },
  },
  run: vi.fn(),
  trades: { findFirst: vi.fn(), updateMany: vi.fn() },
  fills: { findMany: vi.fn() },
  excursion: vi.fn(),
}));
vi.mock('@/lib/prisma', () => ({ prisma: { $transaction: db.run, paperTrade: db.trades, paperTradeFill: db.fills } }));
vi.mock('./market', () => ({ calculateHistoricalExcursion: db.excursion }));
vi.mock('./http', () => ({
  PaperApiError: class extends Error {
    constructor(message: string, public readonly status = 400) { super(message); }
  },
}));
import { executePaperFill, updateTradeExcursion } from './service';

const decimal = (value: string | number) => new Prisma.Decimal(value);
const filledAt = new Date('2026-10-01T12:00:00Z');
const trade = () => ({
  id: 'trade-one', userId: 'owner', accountId: 'account-one', side: 'LONG', status: 'OPEN',
  thesis: 'Synthetic thesis', invalidation: 'Synthetic invalidation', stop: decimal(99),
  historyClosedQty: decimal('0.25'), historyOpenQty: decimal('0.75'), historyMaxQty: decimal('100.1'), historyLastAt: filledAt,
  qty: decimal('0.75'), avgEntry: decimal(100), avgExit: decimal(110),
  realizedPnl: decimal('2.5'), fees: decimal(0), realizedR: null,
  plannedRisk: decimal(10), openedAt: new Date('2026-10-01T10:00:00Z'),
  account: { id: 'account-one', cash: decimal(1000) },
});
const reduction = { side: 'SELL' as const, type: 'REDUCE' as const, qty: '0.25', price: '120', filledAt };
const entry = { side: 'BUY' as const, type: 'ENTRY' as const, qty: '1', price: '100', filledAt };

beforeEach(() => {
  vi.resetAllMocks();
  db.run.mockImplementation(async (work: (transaction: typeof db.transaction) => Promise<unknown>) => work(db.transaction));
  db.transaction.$queryRaw.mockResolvedValue([{ allowed: true }]);
  db.transaction.paperTrade.findFirst.mockResolvedValue(trade());
  db.transaction.paperTradeFill.findFirst.mockResolvedValue({ filledAt });
  db.transaction.paperTradeFill.aggregate.mockResolvedValue({ _sum: { qty: decimal('0.25') } });
  db.transaction.paperTrade.findMany.mockResolvedValue([]);
  db.transaction.paperTrade.update.mockImplementation(async ({ data }) => ({ ...trade(), ...data }));
  db.fills.findMany.mockResolvedValue([]);
});

describe('paper fill validation queries', () => {
  it('uses owner-scoped bounded reads inside the Serializable transaction and returns no fill collection', async () => {
    const result = await executePaperFill('owner', 'trade-one', reduction);
    expect(db.run).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 10_000 });
    expect(db.transaction.paperTrade.findFirst).toHaveBeenCalledWith({
      where: { id: 'trade-one', userId: 'owner' }, select: expect.objectContaining({ account: true, qty: true }),
    });
    expect(db.transaction.paperTradeFill.findFirst).not.toHaveBeenCalled();
    expect(db.transaction.paperTradeFill.aggregate).not.toHaveBeenCalled();
    expect(db.transaction.paperTrade.update).toHaveBeenCalledWith({
      where: { id: 'trade-one', userId: 'owner' }, data: expect.any(Object), select: { id: true },
    });
    expect(result.id).toBe('trade-one');
    expect(result).not.toHaveProperty('fills');
  });

  it('preserves fractional closed quantities and weighted exit accounting', async () => {
    await executePaperFill('owner', 'trade-one', reduction);
    const data = db.transaction.paperTrade.update.mock.calls[0][0].data;
    expect(data.qty.toFixed()).toBe('0.5');
    expect(data.avgExit.toFixed()).toBe('115');
    expect(data.realizedPnl.toFixed()).toBe('7.5');
    expect(db.transaction.paperAccount.update.mock.calls[0][0].data.cash.toFixed()).toBe('1030');
  });

  it('preserves full exit, fees, realized R, and closing timestamp', async () => {
    await executePaperFill('owner', 'trade-one', { ...reduction, type: 'EXIT', qty: '0.75', fee: '0.1' });
    const data = db.transaction.paperTrade.update.mock.calls[0][0].data;
    expect(data.status).toBe('CLOSED');
    expect(data.qty.toFixed()).toBe('0');
    expect(data.avgExit.toFixed()).toBe('117.5');
    expect(data.realizedPnl.toFixed()).toBe('17.4');
    expect(data.realizedR.toFixed()).toBe('1.74');
    expect(data.closedAt).toBe(filledAt);
  });

  it('accepts a first entry with no latest fill and a null closed-quantity sum', async () => {
    db.transaction.paperTrade.findFirst.mockResolvedValue({ ...trade(), status: 'PLANNED', qty: decimal(0), avgEntry: null, avgExit: null, realizedPnl: decimal(0), openedAt: null });
    db.transaction.paperTradeFill.findFirst.mockResolvedValue(null);
    db.transaction.paperTradeFill.aggregate.mockResolvedValue({ _sum: { qty: null } });
    await executePaperFill('owner', 'trade-one', entry);
    const data = db.transaction.paperTrade.update.mock.calls[0][0].data;
    expect(data.status).toBe('OPEN');
    expect(data.qty.toFixed()).toBe('1');
    expect(data.openedAt).toBe(filledAt);
    expect(db.transaction.paperTrade.findMany).toHaveBeenCalledWith({
      where: { userId: 'owner', accountId: 'account-one', status: 'OPEN' },
      select: { side: true, qty: true, avgEntry: true },
    });
  });

  it('rejects earlier fills before aggregation or writes and accepts equal timestamps', async () => {
    await expect(executePaperFill('owner', 'trade-one', { ...reduction, filledAt: new Date(filledAt.getTime() - 1) }))
      .rejects.toThrow('Fills must be recorded in chronological order');
    expect(db.transaction.paperTradeFill.aggregate).not.toHaveBeenCalled();
    expect(db.transaction.paperTradeFill.create).not.toHaveBeenCalled();
    await expect(executePaperFill('owner', 'trade-one', reduction)).resolves.toBeDefined();
  });

  it('rejects a missing or unowned trade before reading fills or writing', async () => {
    db.transaction.paperTrade.findFirst.mockResolvedValue(null);
    await expect(executePaperFill('other-owner', 'trade-one', reduction)).rejects.toMatchObject({ status: 404 });
    expect(db.transaction.paperTrade.findFirst).toHaveBeenCalledWith({
      where: { id: 'trade-one', userId: 'other-owner' }, select: expect.objectContaining({ account: true, qty: true }),
    });
    expect(db.transaction.paperTradeFill.findFirst).not.toHaveBeenCalled();
    expect(db.transaction.paperTradeFill.aggregate).not.toHaveBeenCalled();
    expect(db.transaction.paperTradeFill.create).not.toHaveBeenCalled();
  });

  it('keeps the opening risk limit and rejects before writes', async () => {
    db.transaction.paperTrade.findFirst.mockResolvedValue({ ...trade(), status: 'PLANNED', qty: decimal(0), avgEntry: null });
    await expect(executePaperFill('owner', 'trade-one', { ...entry, qty: '100' })).rejects.toThrow('exceeds');
    expect(db.transaction.paperTradeFill.create).not.toHaveBeenCalled();
    expect(db.transaction.paperAccount.update).not.toHaveBeenCalled();
  });

  it('keeps the available-cash check for long entries', async () => {
    db.transaction.paperTrade.findFirst.mockResolvedValue({ ...trade(), status: 'PLANNED', qty: decimal(0), avgEntry: null,
      stop: decimal('99.9'), account: { id: 'account-one', cash: decimal(50) } });
    await expect(executePaperFill('owner', 'trade-one', entry)).rejects.toThrow('enough available cash');
    expect(db.transaction.paperTradeFill.create).not.toHaveBeenCalled();
  });
});

describe('bounded excursion history', () => {
  it('uses maintained maximum quantity without reading the ledger', async () => {
    const closed = { ...trade(), status: 'CLOSED', qty: decimal(0), closedAt: filledAt };
    db.transaction.paperTrade.findFirst.mockResolvedValue(closed);
    db.excursion.mockResolvedValue({ mfe: decimal(5), mae: decimal(-1), exitEfficiency: decimal('0.5') });
    expect(await updateTradeExcursion('owner', 'trade-one')).toBe(closed);
    expect(db.excursion.mock.calls[0][0].qty.toFixed()).toBe('100.1');
    expect(db.fills.findMany).not.toHaveBeenCalled();
    for (const [query] of db.transaction.paperTrade.findFirst.mock.calls) expect(query).not.toHaveProperty('include');
  });

  it('handles missing provider data without reading fills', async () => {
    const closed = { ...trade(), status: 'CLOSED', closedAt: filledAt };
    db.transaction.paperTrade.findFirst.mockResolvedValue(closed);
    db.fills.findMany.mockResolvedValueOnce(Array.from({ length: 200 }, (_, index) => ({
      id: `fill-${index}`, filledAt, createdAt: filledAt, type: 'ADD', qty: decimal('0.1'),
    }))).mockResolvedValueOnce([]);
    db.excursion.mockResolvedValue(null);
    expect(await updateTradeExcursion('owner', 'trade-one')).toBe(closed);
    expect(db.fills.findMany).not.toHaveBeenCalled();
    expect(db.trades.updateMany).not.toHaveBeenCalled();
  });

  it('does not scan another owner or a trade without a usable closed interval', async () => {
    db.transaction.paperTrade.findFirst.mockResolvedValue(null);
    expect(await updateTradeExcursion('other-owner', 'trade-one')).toBeNull();
    expect(db.transaction.paperTrade.findFirst).toHaveBeenCalledWith({ where: { id: 'trade-one', userId: 'other-owner' } });
    db.transaction.paperTrade.findFirst.mockResolvedValue(trade());
    await updateTradeExcursion('owner', 'trade-one');
    expect(db.fills.findMany).not.toHaveBeenCalled();
  });
});

it('rejects an oversized legacy trade before fill hydration or any account/ledger write', async () => {
  db.transaction.$queryRaw.mockResolvedValue([{ allowed: false }]);
  await expect(executePaperFill('owner','trade-one',entry)).rejects.toMatchObject({ status:413 });
  expect(db.transaction.paperTrade.findFirst).not.toHaveBeenCalled();
  expect(db.transaction.paperTradeFill.create).not.toHaveBeenCalled();
  expect(db.transaction.paperAccount.update).not.toHaveBeenCalled();
});
it('rejects a newly oversized opening result within the write transaction', async () => {
  db.transaction.paperTrade.findFirst.mockResolvedValue({ ...trade(), status: 'PLANNED', qty: decimal(0), avgEntry: null });
  db.transaction.$queryRaw.mockResolvedValueOnce([{ allowed:true }]).mockResolvedValueOnce([{ allowed:false }]);
  await expect(executePaperFill('owner','trade-one',entry)).rejects.toMatchObject({ status:413 });
  expect(db.transaction.paperTrade.update).toHaveBeenCalledWith(expect.objectContaining({ select:{ id:true } }));
  expect(db.transaction.paperTrade.findFirst).toHaveBeenCalledTimes(1);
});

it.each(['REDUCE', 'EXIT'] as const)('permits %s of oversized legacy notes without reading them', async type => {
  db.transaction.$queryRaw.mockResolvedValue([{ allowed: false }]);
  const legacy = { ...trade(), thesis: undefined, invalidation: undefined };
  db.transaction.paperTrade.findFirst.mockResolvedValue(legacy);
  const result = await executePaperFill('owner', 'trade-one', { ...reduction, type, qty: type === 'EXIT' ? '0.75' : '0.25' });
  expect(result).toMatchObject({ id: 'trade-one', detailUnavailable: true });
  expect(db.transaction.paperTradeFill.create).toHaveBeenCalledOnce();
  for (const [query] of db.transaction.paperTrade.findFirst.mock.calls) {
    expect(query.select).toBeDefined();
    expect(query.select).not.toHaveProperty('thesis');
    expect(query.select).not.toHaveProperty('postNotes');
  }
});
