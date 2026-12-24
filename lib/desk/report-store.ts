import 'server-only';
import { Prisma, type DeskRun } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { DESK_REPORT_LIMITS } from './report-limits';

export type DisplayDeskRun = DeskRun & { reportOversized: boolean };
export const DESK_REPORT_SECTIONS = new Set(['market_report','sentiment_report','news_report','fundamentals_report','investment_plan','trader_investment_plan','trader_investment_decision','final_trade_decision','investment_debate_state','risk_debate_state']);

/** One owner-scoped statement/snapshot. CASE prevents oversized JSON from being
 * transferred to Node, including rows written before ingestion limits existed.
 * Database byte measurement still costs work proportional to the stored value.
 */
export async function readDeskRunForDisplay(id: string, userId: string, ticker?: string, section?: string): Promise<DisplayDeskRun | null> {
  if (section !== undefined && (!ticker || !DESK_REPORT_SECTIONS.has(section))) throw new Error('Invalid report section');
  const item = section === undefined ? Prisma.sql`item` : Prisma.sql`(item - 'finalState') || jsonb_build_object('finalState',
    CASE WHEN item->'finalState' IS NULL OR item->'finalState'='null'::jsonb THEN NULL
      ELSE jsonb_build_object(${section}::text, item->'finalState'->${section}::text) END)`;
  const legacyTicker = Prisma.sql`COALESCE(NULLIF(upper(btrim(CASE WHEN jsonb_typeof(r."finalState"->'company_of_interest') = 'string' THEN r."finalState"->>'company_of_interest' ELSE NULL END)), ''), NULLIF(r."activeTicker", ''),
    CASE WHEN cardinality(r."tickers") = 1 THEN r."tickers"[1] ELSE NULL END)`;
  const legacy = section === undefined ? Prisma.sql`r."finalState"` : Prisma.sql`jsonb_build_object('company_of_interest', ${legacyTicker}, ${section}::text, r."finalState"->${section}::text)`;
  const report = ticker === undefined ? Prisma.sql`r."finalState"` : Prisma.sql`
    CASE WHEN r."finalState" #>> '{deskResults,version}' = '1' THEN
      jsonb_build_object('deskResults', jsonb_build_object('version', 1, 'results', COALESCE((
        SELECT jsonb_agg(${item}) FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(r."finalState" #> '{deskResults,results}') = 'array'
            THEN r."finalState" #> '{deskResults,results}' ELSE '[]'::jsonb END
        ) AS item WHERE item->>'ticker' = ${ticker}
      ), '[]'::jsonb)))
    ELSE CASE WHEN ${legacyTicker} = ${ticker} THEN ${legacy} ELSE NULL END END`;
  const limit = ticker === undefined ? DESK_REPORT_LIMITS.storedBytes : DESK_REPORT_LIMITS.reportBytes + DESK_REPORT_LIMITS.metadataBytes;
  const rows = await prisma.$queryRaw<DisplayDeskRun[]>(Prisma.sql`
    WITH projected AS MATERIALIZED (
      SELECT r."id", r."userId", r."tickers", r."activeTicker", r."asOf", r."depth", r."analysts",
        r."assetType", r."checkpoint", r."status", r."signal", r."createdAt", r."updatedAt", r."finishedAt",
        r."params", r."error", ${report} AS report
      FROM "DeskRun" r WHERE r."id" = ${id} AND r."userId" = ${userId}
        ${ticker === undefined ? Prisma.empty : Prisma.sql`AND ${ticker} = ANY(r."tickers")`}
    ), measured AS MATERIALIZED (
      SELECT projected.*, octet_length(projected.report::text) AS report_bytes FROM projected
    )
    SELECT r."id", r."userId", r."tickers", r."activeTicker", r."asOf", r."depth", r."analysts",
      r."assetType", r."checkpoint", r."status", r."signal", r."createdAt", r."updatedAt", r."finishedAt",
      CASE WHEN octet_length(r."params"::text) <= ${DESK_REPORT_LIMITS.metadataBytes} THEN r."params" ELSE NULL END AS "params",
      CASE WHEN r."error" IS NULL OR octet_length(r."error") <= ${DESK_REPORT_LIMITS.metadataBytes} THEN r."error" ELSE 'Run error exceeds display limit' END AS "error",
      CASE WHEN r.report_bytes <= ${limit} THEN r.report ELSE NULL END AS "finalState",
      COALESCE(r.report_bytes > ${limit}, false) AS "reportOversized"
    FROM measured r
  `);
  return rows[0] ?? null;
}
