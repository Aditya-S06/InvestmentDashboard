import { workRateLimit } from '@/lib/security/work-rate-limit';
export const dynamic = 'force-dynamic';

import { Prisma } from '@prisma/client';
import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { PaperApiError, optionalDate, paperError, paperJson, requirePaperUser } from '@/lib/paper/http';
import { getOrCreatePaperAccount } from '@/lib/paper/service';

type ClosedTrade = Pick<import('@prisma/client').PaperTrade,
  'id' | 'symbol' | 'side' | 'realizedPnl' | 'realizedR' | 'fees' | 'planFollowed' |
  'setupTag' | 'strategyTag' | 'emotionTags' | 'mistakeTags' | 'openedAt' | 'closedAt'> & { regime: string | null };

async function loadClosedTrades(userId: string, from?: Date, to?: Date): Promise<ClosedTrade[]> {
  // Reuse exactly the same projection and scope for budget and hydration. Narratives
  // and unrelated snapshot keys are never materialized in Node or in the byte sum.
  const selected = Prisma.sql`SELECT trade.id, trade.symbol, trade.side, trade."realizedPnl",
    trade."realizedR", trade.fees, trade."planFollowed", trade."setupTag", trade."strategyTag",
    trade."emotionTags", trade."mistakeTags", trade."openedAt", trade."closedAt",
    CASE WHEN jsonb_typeof(trade."regimeSnapshot"->'regime') = 'string'
      THEN trade."regimeSnapshot"->>'regime' ELSE NULL END AS regime
    FROM "PaperTrade" trade WHERE trade."userId"=${userId} AND trade.status='CLOSED'
      ${from ? Prisma.sql`AND trade."closedAt" >= ${from}` : Prisma.empty}
      ${to ? Prisma.sql`AND trade."closedAt" <= ${to}` : Prisma.empty}
    ORDER BY trade."closedAt", trade.id LIMIT 5001`;
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL statement_timeout = '5s'`;
    const [budget] = await tx.$queryRaw<{ count: bigint; bytes: bigint }[]>(Prisma.sql`
      WITH selected AS MATERIALIZED (${selected})
      SELECT COUNT(*) AS count, COALESCE(SUM(octet_length(to_jsonb(selected)::text)),0)::bigint AS bytes FROM selected
    `);
    if (budget.count > 5000 || budget.bytes > 2 * 1024 * 1024) throw new PaperApiError('Analytics exceeds 5,000 trades or 2 MiB of analytics data. Choose a smaller date range.', 413);
    return tx.$queryRaw<ClosedTrade[]>(selected);
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 10000 });
}

function summarize(items: ClosedTrade[]) {
  const zero = new Prisma.Decimal(0);
  let netPnl = zero, grossProfit = zero, grossLoss = zero, sumR = zero;
  let wins = 0, losses = 0, breakeven = 0, countR = 0;
  for (const trade of items) {
    netPnl = netPnl.plus(trade.realizedPnl);
    if (trade.realizedPnl.gt(0)) { wins++; grossProfit = grossProfit.plus(trade.realizedPnl); }
    else if (trade.realizedPnl.lt(0)) { losses++; grossLoss = grossLoss.plus(trade.realizedPnl.abs()); }
    else breakeven++;
    if (trade.realizedR != null) { countR++; sumR = sumR.plus(trade.realizedR); }
  }
  return {
    tradeCount: items.length, wins, losses, breakeven,
    winRate: items.length ? new Prisma.Decimal(wins).div(items.length).mul(100) : zero,
    netPnl, grossProfit, grossLoss,
    profitFactor: grossLoss.isZero() ? null : grossProfit.div(grossLoss),
    expectancy: items.length ? netPnl.div(items.length) : zero,
    averageR: countR ? sumR.div(countR) : null,
  };
}

function breakdown(items: ClosedTrade[], key: (trade: ClosedTrade) => string | null) {
  const groups = new Map<string, ClosedTrade[]>();
  for (const trade of items) {
    const label = key(trade) || 'Uncategorized';
    const group = groups.get(label);
    if (group) group.push(trade); else groups.set(label, [trade]);
  }
  return [...groups.entries()]
    .map(([label, trades]) => ({ label, ...summarize(trades) }))
    .sort((a, b) => b.tradeCount - a.tradeCount || a.label.localeCompare(b.label));
}

function multiBreakdown(items: ClosedTrade[], keys: (trade: ClosedTrade) => string[]) {
  const groups = new Map<string, ClosedTrade[]>();
  for (const trade of items) {
    const labels = [...new Set(keys(trade).filter(Boolean))];
    for (const label of labels.length > 0 ? labels : ['Uncategorized']) {
      const group = groups.get(label);
      if (group) group.push(trade); else groups.set(label, [trade]);
    }
  }
  return [...groups.entries()]
    .map(([label, trades]) => ({ label, ...summarize(trades) }))
    .sort((a, b) => b.tradeCount - a.tradeCount || a.label.localeCompare(b.label));
}

function holdingTimeLabel(trade: ClosedTrade): string {
  if (!trade.openedAt || !trade.closedAt) return 'Unknown';
  const hours = Math.max(0, trade.closedAt.getTime() - trade.openedAt.getTime()) / 3_600_000;
  if (hours < 24) return 'Intraday';
  if (hours < 24 * 3) return '1-3 days';
  if (hours < 24 * 10) return '3-10 days';
  if (hours < 24 * 30) return '10-30 days';
  return '30+ days';
}

export async function GET(request: Request) {
  const userId = await requirePaperUser();
  if (userId instanceof NextResponse) return userId;
  const limited = workRateLimit(userId, 'paperRead');
  if (limited) return limited;
  try {
    const url = new URL(request.url);
    const from = optionalDate(url.searchParams.get('from'), 'from');
    const to = optionalDate(url.searchParams.get('to'), 'to');
    if (from && to && from > to) throw new Error('from cannot be after to');

    const [account, trades, openTradeCount] = await Promise.all([
      getOrCreatePaperAccount(userId),
      loadClosedTrades(userId, from, to),
      prisma.paperTrade.count({ where: { userId, status: 'OPEN' } }),
    ]);
    const overview = summarize(trades);
    const followed = trades.filter((trade) => trade.planFollowed === true).length;
    const graded = trades.filter((trade) => trade.planFollowed != null).length;

    const calendarMap = new Map<string, ClosedTrade[]>();
    for (const trade of trades) {
      const date = trade.closedAt!.toISOString().slice(0, 10);
      const day = calendarMap.get(date);
      if (day) day.push(trade); else calendarMap.set(date, [trade]);
    }
    const calendar = [...calendarMap.entries()].map(([date, dayTrades]) => ({
      date,
      ...summarize(dayTrades),
    }));

    let equity = account.startingEquity;
    let peak = equity;
    let maximumDrawdown = new Prisma.Decimal(0);
    const equityCurve = trades.map((trade) => {
      equity = equity.plus(trade.realizedPnl);
      if (equity.gt(peak)) peak = equity;
      const drawdown = peak.isZero() ? new Prisma.Decimal(0) : peak.minus(equity).div(peak).mul(100);
      if (drawdown.gt(maximumDrawdown)) maximumDrawdown = drawdown;
      return {
        tradeId: trade.id,
        date: trade.closedAt,
        equity,
        cumulativePnl: equity.minus(account.startingEquity),
        drawdownPct: drawdown,
      };
    });
    const currentDrawdownPct = equityCurve.at(-1)?.drawdownPct ?? new Prisma.Decimal(0);

    return paperJson({
      range: { from: from ?? null, to: to ?? null },
      overview: {
        ...overview,
        openTradeCount,
        fees: trades.reduce((sum, trade) => sum.plus(trade.fees), new Prisma.Decimal(0)),
        planAdherence: graded ? new Prisma.Decimal(followed).div(graded).mul(100) : null,
        maximumDrawdownPct: maximumDrawdown,
        currentDrawdownPct,
        bestTrade:
          trades.length > 0
            ? trades.reduce((best, trade) => (trade.realizedPnl.gt(best.realizedPnl) ? trade : best))
            : null,
        worstTrade:
          trades.length > 0
            ? trades.reduce((worst, trade) => (trade.realizedPnl.lt(worst.realizedPnl) ? trade : worst))
            : null,
      },
      breakdowns: {
        setup: breakdown(trades, (trade) => trade.setupTag),
        strategy: breakdown(trades, (trade) => trade.strategyTag),
        regime: breakdown(trades, trade => trade.regime),
        symbol: breakdown(trades, (trade) => trade.symbol),
        side: breakdown(trades, (trade) => trade.side),
        weekday: breakdown(trades, (trade) =>
          trade.closedAt?.toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' }) ?? null,
        ),
        holdingTime: breakdown(trades, holdingTimeLabel),
        planAdherence: breakdown(trades, (trade) =>
          trade.planFollowed == null ? 'Not reviewed' : trade.planFollowed ? 'Plan followed' : 'Plan broken',
        ),
        emotion: multiBreakdown(trades, (trade) => trade.emotionTags),
        mistake: multiBreakdown(trades, (trade) => trade.mistakeTags),
      },
      calendar,
      equityCurve,
    });
  } catch (error) {
    return paperError(error);
  }
}
