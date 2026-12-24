export const dynamic = 'force-dynamic';

import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { PaperApiError, paperError, requirePaperUser } from '@/lib/paper/http';
import { Prisma } from '@prisma/client';
import { PAPER_LIMITS } from '@/lib/paper/limits';
import { paperExportBudget } from '@/lib/paper/export-budget';
import { workRateLimit } from '@/lib/security/work-rate-limit';

function csvCell(value: unknown): string {
  let text = value == null ? '' : String(value);
  if (/^[=+\-@]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

export async function GET(request: Request) {
  const userId = await requirePaperUser();
  if (userId instanceof NextResponse) return userId;
  const limited = workRateLimit(userId, 'paperExport');
  if (limited) return limited;
  try {
    const url = new URL(request.url);
    const parseDate = (key: string) => {
      const value = url.searchParams.get(key);
      if (value === null) return undefined;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new PaperApiError(key + ' must be YYYY-MM-DD');
      const parsed = new Date(value + 'T00:00:00.000Z');
      if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) throw new PaperApiError('Invalid ' + key);
      return parsed;
    };
    const from = parseDate('from'), to = parseDate('to');
    if (from && to && from >= to) throw new PaperApiError('from must be before to');
    const trades = await prisma.$transaction(async transaction => {
      await transaction.$executeRaw`SET LOCAL statement_timeout = '5s'`;
      const [budget] = await transaction.$queryRaw<{ trades: bigint; fills: bigint; bytes: bigint }[]>(paperExportBudget(userId, from, to));
      if (budget.trades > PAPER_LIMITS.exportTrades || budget.fills > PAPER_LIMITS.exportFills || budget.bytes > PAPER_LIMITS.exportInputBytes) {
        return null;
      }
      return transaction.paperTrade.findMany({
      where: { userId, ...((from || to) ? { createdAt: { gte: from, lt: to } } : {}) },
      include: { fills: { orderBy: [{ filledAt: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }] } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 10_000 });
    if (!trades) return NextResponse.json({ error: 'Export exceeds the supported budget (200 trades, 2,000 fills, or 2 MiB of source data). Use from/to creation-date bounds (to is exclusive). No partial export was generated.' }, { status: 413 });
    const headers = [
      'id',
      'symbol',
      'side',
      'status',
      'thesis',
      'invalidation',
      'plannedEntry',
      'plannedStop',
      'plannedTarget',
      'plannedRisk',
      'plannedRiskPct',
      'plannedShares',
      'setupTag',
      'strategyTag',
      'qty',
      'avgEntry',
      'avgExit',
      'openedAt',
      'closedAt',
      'stop',
      'target',
      'realizedPnl',
      'realizedR',
      'fees',
      'mfe',
      'mae',
      'exitEfficiency',
      'planFollowed',
      'emotionTags',
      'mistakeTags',
      'rating',
      'preNotes',
      'managementNotes',
      'postNotes',
      'fillsJson',
      'createdAt',
      'updatedAt',
    ];
    const rows = trades.map((trade) => [
      trade.id,
      trade.symbol,
      trade.side,
      trade.status,
      trade.thesis,
      trade.invalidation,
      trade.plannedEntry?.toFixed(),
      trade.plannedStop?.toFixed(),
      trade.plannedTarget?.toFixed(),
      trade.plannedRisk?.toFixed(),
      trade.plannedRiskPct?.toFixed(),
      trade.plannedShares?.toFixed(),
      trade.setupTag,
      trade.strategyTag,
      trade.qty.toFixed(),
      trade.avgEntry?.toFixed(),
      trade.avgExit?.toFixed(),
      trade.openedAt?.toISOString(),
      trade.closedAt?.toISOString(),
      trade.stop.toFixed(),
      trade.target?.toFixed(),
      trade.realizedPnl.toFixed(),
      trade.realizedR?.toFixed(),
      trade.fees.toFixed(),
      trade.mfe?.toFixed(),
      trade.mae?.toFixed(),
      trade.exitEfficiency?.toFixed(),
      trade.planFollowed,
      trade.emotionTags.join('|'),
      trade.mistakeTags.join('|'),
      trade.rating,
      trade.preNotes,
      trade.managementNotes,
      trade.postNotes,
      JSON.stringify(
        trade.fills.map((fill) => ({
          id: fill.id,
          side: fill.side,
          type: fill.type,
          qty: fill.qty.toFixed(),
          price: fill.price.toFixed(),
          fee: fill.fee.toFixed(),
          filledAt: fill.filledAt.toISOString(),
          note: fill.note,
        })),
      ),
      trade.createdAt.toISOString(),
      trade.updatedAt.toISOString(),
    ]);
    const csv = [headers, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n');
    if (Buffer.byteLength(csv, 'utf8') + 3 > PAPER_LIMITS.exportBytes) return NextResponse.json({ error: 'Export exceeds the 8 MiB output limit. No partial export was generated.' }, { status: 413 });
    const date = new Date().toISOString().slice(0, 10);
    return new Response(`\uFEFF${csv}`, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="paper-trades-${date}.csv"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (error) {
    return paperError(error);
  }
}
