import 'server-only';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { PaperApiError } from './error';
import { assertPaperJsonDepth, PAPER_LIMITS } from './limits';
import { retryPaperConflict } from './transaction';

async function assertReviewBudget(tx: Prisma.TransactionClient, userId: string, id: string) {
  const [row] = await tx.$queryRaw<{ allowed: boolean }[]>(Prisma.sql`
    SELECT octet_length(to_jsonb(review)::text) <= ${PAPER_LIMITS.tradeBytes} AS allowed
    FROM "JournalReview" review WHERE review.id=${id} AND review."userId"=${userId}
  `);
  if (!row) throw new PaperApiError('Review not found',404);
  if (!row.allowed) throw new PaperApiError('Review exceeds the 2 MiB source limit and requires operator reconciliation.',413);
}

/** Callback returns only an ID, so no oversized legacy row is hydrated by an upsert/update. */
export async function mutatePaperReview(userId: string, lookup: Prisma.JournalReviewWhereInput,
  write: (tx: Prisma.TransactionClient) => Promise<{ id: string }>) {
  return retryPaperConflict(() => prisma.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL statement_timeout = '5s'`;
    const existing = await tx.journalReview.findFirst({ where: { ...lookup, userId }, select: { id:true } });
    if (existing) await assertReviewBudget(tx,userId,existing.id);
    const { id } = await write(tx);
    await assertReviewBudget(tx,userId,id);
    const row = await tx.journalReview.findFirst({ where: { id,userId } });
    assertPaperJsonDepth(row);
    return row;
  }, { isolationLevel:Prisma.TransactionIsolationLevel.Serializable,timeout:10000 }));
}
