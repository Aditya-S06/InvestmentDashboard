import 'server-only';
import { Prisma, type PaperTradeFill } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { PaperApiError } from './http';

export const FILL_HISTORY_LIMITS = Object.freeze({ defaultPage: 25, maxPage: 100, scanBatch: 200 });

export const tradeSummarySelect = {
  id: true, symbol: true, side: true, status: true, qty: true,
  avgEntry: true, avgExit: true, realizedPnl: true, realizedR: true,
  plannedRisk: true, stop: true, target: true, setupTag: true,
  planFollowed: true, rating: true, openedAt: true, closedAt: true,
  createdAt: true, updatedAt: true,
} satisfies Prisma.PaperTradeSelect;

type FillPosition = { id: string; filledAt: Date; createdAt: Date };

export function afterFill(position: FillPosition, direction: 'asc' | 'desc'): Prisma.PaperTradeFillWhereInput {
  const comparison = direction === 'asc' ? 'gt' : 'lt';
  return { OR: [
    { filledAt: { [comparison]: position.filledAt } },
    { filledAt: position.filledAt, createdAt: { [comparison]: position.createdAt } },
    { filledAt: position.filledAt, createdAt: position.createdAt, id: { [comparison]: position.id } },
  ] };
}

export function fillPageInput(url: URL) {
  const rawLimit = url.searchParams.get('limit');
  const limit = rawLimit === null ? FILL_HISTORY_LIMITS.defaultPage : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > FILL_HISTORY_LIMITS.maxPage) {
    throw new PaperApiError(`limit must be an integer from 1 to ${FILL_HISTORY_LIMITS.maxPage}`);
  }
  const cursor = url.searchParams.get('cursor');
  if (cursor !== null && (!/^[a-zA-Z0-9_-]{1,128}$/.test(cursor))) {
    throw new PaperApiError('Invalid fill cursor');
  }
  return { limit, cursor };
}

export async function readFillPage(userId: string, tradeId: string, input: ReturnType<typeof fillPageInput>) {
  const scope = { tradeId, trade: { userId } };
  const position = input.cursor ? await prisma.paperTradeFill.findFirst({
    where: { ...scope, id: input.cursor }, select: { id: true, filledAt: true, createdAt: true },
  }) : null;
  if (input.cursor && !position) throw new PaperApiError('Invalid fill cursor');
  const rows = await prisma.$queryRaw<Pick<PaperTradeFill, 'id' | 'side' | 'type' | 'qty' | 'price' | 'fee' | 'filledAt'>[]>(Prisma.sql`
    SELECT fill.id, fill.side, fill.type, fill.qty, fill.price, fill.fee, fill."filledAt"
    FROM "PaperTradeFill" fill JOIN "PaperTrade" trade ON trade.id = fill."tradeId"
    WHERE fill."tradeId" = ${tradeId} AND trade."userId" = ${userId}
      ${position ? Prisma.sql`AND (fill."filledAt", fill."createdAt", fill.id) < (${position.filledAt}, ${position.createdAt}, ${position.id})` : Prisma.empty}
    ORDER BY fill."filledAt" DESC, fill."createdAt" DESC, fill.id DESC LIMIT ${input.limit + 1}
  `);
  const hasMore = rows.length > input.limit;
  const items = rows.slice(0, input.limit);
  return { items, nextCursor: hasMore ? items.at(-1)!.id : null };
}
