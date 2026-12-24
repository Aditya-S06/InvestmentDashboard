import 'server-only';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { PaperApiError } from './error';
import { assertPaperJsonDepth, PAPER_LIMITS } from './limits';
import { retryPaperConflict } from './transaction';

/** Fixed-size accounting columns only; legacy narrative/JSON must not block exits. */
export const financialTradeSelect = {
  id: true, userId: true, accountId: true, symbol: true, side: true, status: true,
  qty: true, avgEntry: true, avgExit: true, fees: true, realizedPnl: true, realizedR: true,
  stop: true, target: true, plannedEntry: true, plannedStop: true, plannedShares: true,
  plannedRisk: true, plannedRiskPct: true, plannedTarget: true, openedAt: true, closedAt: true,
  historyClosedQty: true, historyOpenQty: true, historyMaxQty: true, historyLastAt: true,
  mfe: true, mae: true, exitEfficiency: true, planFollowed: true, rating: true,
  createdAt: true, updatedAt: true,
} satisfies Prisma.PaperTradeSelect;

export async function readFinancialTrade(tx: Prisma.TransactionClient, userId: string, id: string) {
  return tx.paperTrade.findFirst({ where: { id, userId }, select: financialTradeSelect });
}

export async function readPaperTradeForDisplay(userId: string, id: string) {
  return prisma.$transaction(tx => readPaperTradeDisplayInTransaction(tx, userId, id),
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 10000 });
}

export async function readPaperTradeDisplayInTransaction(tx: Prisma.TransactionClient, userId: string, id: string) {
  try { return await readPaperTradeInTransaction(tx, userId, id); }
  catch (error) {
    if (!(error instanceof PaperApiError) || error.status !== 413) throw error;
    const trade = await readFinancialTrade(tx, userId, id);
    return trade ? { ...trade, detailUnavailable: true } : null;
  }
}

/** Explicit clearing only: no old narrative is loaded and no accounting fields can change. */
export async function clearPaperTradeDetails(userId: string, id: string, body: Record<string, unknown>) {
  const textFields = new Set(['preNotes', 'managementNotes', 'postNotes', 'setupTag', 'strategyTag']);
  const jsonFields = new Set(['regimeSnapshot', 'quantSnapshot']);
  const arrayFields = new Set(['emotionTags', 'mistakeTags']);
  const data: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body)) {
    if (key === 'clearDetails' && value === true) continue;
    if (textFields.has(key) && (value === null || value === '')) data[key] = null;
    else if (jsonFields.has(key) && value === null) data[key] = Prisma.DbNull;
    else if (arrayFields.has(key) && Array.isArray(value) && value.length === 0) data[key] = [];
    else throw new PaperApiError('Detail cleanup only accepts empty optional fields');
  }
  if (!Object.keys(data).length) throw new PaperApiError('At least one optional field is required');
  return retryPaperConflict(() => prisma.$transaction(async tx => {
    const result = await tx.paperTrade.updateMany({ where: { id, userId }, data });
    if (!result.count) throw new PaperApiError('Trade not found', 404);
    return { ...await readFinancialTrade(tx, userId, id), detailUnavailable: true };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 10000 }));
}

/** Must run in the same snapshot as hydration or writes. No legacy text/JSON leaves PostgreSQL here. */
export async function assertPaperTradeBudget(tx: Prisma.TransactionClient, userId: string, id: string): Promise<boolean> {
  await tx.$executeRaw`SET LOCAL statement_timeout = '5s'`;
  const [budget] = await tx.$queryRaw<{ allowed: boolean }[]>(Prisma.sql`
    SELECT octet_length(to_jsonb(trade)::text) <= ${PAPER_LIMITS.tradeBytes} AS allowed
    FROM "PaperTrade" trade WHERE trade.id=${id} AND trade."userId"=${userId}
  `);
  if (!budget) return false;
  if (!budget.allowed) throw new PaperApiError('Trade exceeds the 2 MiB source limit and requires operator reconciliation.', 413);
  return true;
}

export async function readPaperTradeInTransaction(tx: Prisma.TransactionClient, userId: string, id: string) {
  if (!await assertPaperTradeBudget(tx, userId, id)) return null;
  const trade = await tx.paperTrade.findFirst({ where: { id, userId } });
  assertPaperJsonDepth(trade);
  return trade;
}

export async function readPaperTrade(userId: string, id: string) {
  return prisma.$transaction(tx => readPaperTradeInTransaction(tx, userId, id), {
    isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 10000,
  });
}

type MutationTrade = Prisma.PaperTradeGetPayload<{ include: { account: true; fills: { select: { id: true } } } }>;

/** Retry the read, validation and write together; a status-only check cannot detect an ADD. */
export async function mutatePaperTrade(userId: string, id: string,
  validate: (tx: Prisma.TransactionClient, trade: MutationTrade) => Promise<Prisma.PaperTradeUncheckedUpdateInput>) {
  return retryPaperConflict(() => prisma.$transaction(async tx => {
    if (!await assertPaperTradeBudget(tx, userId, id)) throw new PaperApiError('Trade not found', 404);
    const trade = await tx.paperTrade.findFirst({ where: { id, userId },
      include: { account: true, fills: { take: 1, select: { id: true } } } });
    if (!trade) throw new PaperApiError('Trade not found', 404);
    assertPaperJsonDepth(trade);
    const data = await validate(tx, trade);
    const result = await tx.paperTrade.updateMany({ where: { id, userId, status: trade.status }, data });
    if (!result.count) throw new PaperApiError('Trade changed. Refresh before retrying.', 409);
    return readPaperTradeInTransaction(tx, userId, id);
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 10000 }));
}

export async function deleteUnfilledPaperTrade(userId: string, id: string) {
  return retryPaperConflict(() => prisma.$transaction(async tx => {
    const trade = await tx.paperTrade.findFirst({ where: { id, userId }, select: { id: true } });
    if (!trade) throw new PaperApiError('Trade not found', 404);
    const result = await tx.paperTrade.deleteMany({ where: { id, userId,
      status: { in: ['PLANNED', 'CANCELLED'] }, fills: { none: {} } } });
    if (!result.count) throw new PaperApiError('Only an unfilled planned or cancelled trade can be deleted', 409);
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 10000 }));
}
