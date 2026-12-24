import 'server-only';
import { Prisma, type JournalReview } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { PaperApiError } from './error';
import { PAPER_LIMITS } from './limits';

export const REVIEW_PAGE_SIZE = PAPER_LIMITS.reviewPage;
const TEXT_BYTES = PAPER_LIMITS.jsonBytes;

export async function readReviewPage(userId: string, input: { type?: 'DAY' | 'WEEK'; from?: Date; to?: Date; cursor?: string | null }) {
  if (input.cursor && !/^[a-zA-Z0-9_-]{1,128}$/.test(input.cursor)) throw new PaperApiError('Invalid review cursor');
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL statement_timeout = '5s'`;
    const position = input.cursor ? await tx.journalReview.findFirst({ where: { id: input.cursor, userId },
      select: { id: true } }) : null;
    if (input.cursor && !position) throw new PaperApiError('Invalid review cursor');
    const rows = await tx.$queryRaw<(Pick<JournalReview, 'id' | 'reviewType' | 'periodStart' | 'grade' | 'netPnl' | 'tradeCount' | 'ruleAdherencePct' | 'createdAt' | 'reflections' | 'whatWentWell' | 'whatToImprove' | 'focusNext'> & { detailUnavailable: boolean })[]>(Prisma.sql`
      SELECT r.id, r."reviewType", r."periodStart", r.grade, r."netPnl", r."tradeCount", r."ruleAdherencePct", r."createdAt",
        CASE WHEN octet_length(to_jsonb(r.reflections)::text) <= ${TEXT_BYTES} THEN r.reflections ELSE NULL END AS reflections,
        CASE WHEN octet_length(to_jsonb(r."whatWentWell")::text) <= ${TEXT_BYTES} THEN r."whatWentWell" ELSE NULL END AS "whatWentWell",
        CASE WHEN octet_length(to_jsonb(r."whatToImprove")::text) <= ${TEXT_BYTES} THEN r."whatToImprove" ELSE NULL END AS "whatToImprove",
        CASE WHEN octet_length(to_jsonb(r."focusNext")::text) <= ${TEXT_BYTES} THEN r."focusNext" ELSE NULL END AS "focusNext",
        GREATEST(octet_length(to_jsonb(r.reflections)::text), octet_length(to_jsonb(r."whatWentWell")::text), octet_length(to_jsonb(r."whatToImprove")::text), octet_length(to_jsonb(r."focusNext")::text)) > ${TEXT_BYTES} AS "detailUnavailable"
      FROM "JournalReview" r WHERE r."userId" = ${userId}
        ${input.type ? Prisma.sql`AND r."reviewType" = ${input.type}::"JournalReviewType"` : Prisma.empty}
        ${input.from ? Prisma.sql`AND r."periodStart" >= ${input.from}` : Prisma.empty}
        ${input.to ? Prisma.sql`AND r."periodStart" <= ${input.to}` : Prisma.empty}
        ${position ? Prisma.sql`AND (r."periodStart", r.id) < (SELECT p."periodStart", p.id FROM "JournalReview" p WHERE p.id = ${position.id} AND p."userId" = ${userId})` : Prisma.empty}
      ORDER BY r."periodStart" DESC, r.id DESC LIMIT ${REVIEW_PAGE_SIZE + 1}
    `);
    const items = rows.slice(0, REVIEW_PAGE_SIZE);
    return { items, nextCursor: rows.length > REVIEW_PAGE_SIZE ? items.at(-1)!.id : null };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 10000 });
}
