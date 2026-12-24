import { Prisma } from "@prisma/client";
import { PAPER_LIMITS } from "./limits";

export function paperExportBudget(userId: string, from?: Date, to?: Date) {
  return Prisma.sql`WITH selected AS MATERIALIZED (
    SELECT trade.* FROM "PaperTrade" trade WHERE trade."userId" = ${userId}
      ${from ? Prisma.sql`AND trade."createdAt" >= ${from}` : Prisma.empty}
      ${to ? Prisma.sql`AND trade."createdAt" < ${to}` : Prisma.empty}
      ORDER BY trade."createdAt", trade.id LIMIT ${PAPER_LIMITS.exportTrades + 1}
  ), selected_fills AS MATERIALIZED (
    SELECT fill.* FROM selected trade JOIN LATERAL (
      SELECT fill.* FROM "PaperTradeFill" fill WHERE fill."tradeId" = trade.id LIMIT ${PAPER_LIMITS.exportFills + 1}
    ) fill ON true LIMIT ${PAPER_LIMITS.exportFills + 1}
  ) SELECT (SELECT COUNT(*) FROM selected) AS trades, (SELECT COUNT(*) FROM selected_fills) AS fills,
    (COALESCE((SELECT SUM(octet_length(to_jsonb(trade)::text)) FROM selected trade), 0) +
    COALESCE((SELECT SUM(octet_length(to_jsonb(fill)::text)) FROM selected_fills fill), 0))::bigint AS bytes`;
}
