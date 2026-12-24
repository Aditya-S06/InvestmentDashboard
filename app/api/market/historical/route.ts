export const dynamic = 'force-dynamic';

// Lane: DISPLAY (PriceChart + paper charts) — display-licensed EOD only
// (see docs/market-data-lanes.md). Never Webull non-display.
import { NextRequest, NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth/require-user';
import { workRateLimit } from '@/lib/security/work-rate-limit';
import { invalidSymbol, marketError } from '@/lib/market/http';
import { MAX_HISTORICAL_BARS, normalizeHistoricalPeriod, normalizeMarketSymbol } from '@/lib/market/symbol';
import { runHistoricalChart } from '@/lib/python-runner';
import { HistoricalChartBusyError, HISTORICAL_CHART_LIMITS } from '@/lib/market/historical-admission';

export async function GET(req: NextRequest) {
  const auth = await requireUser();
  if (auth instanceof NextResponse) return auth;

  const symbol = normalizeMarketSymbol(req.nextUrl.searchParams.get('symbol'));
  if (!symbol) return invalidSymbol();

  const period = normalizeHistoricalPeriod(req.nextUrl.searchParams.get('period'));
  if (!period) return NextResponse.json({ error: 'Unsupported period' }, { status: 400 });

  const limited = workRateLimit(auth.userId, 'chart');
  if (limited) return limited;

  try {
    const data = await runHistoricalChart(auth.userId, symbol, period);
    if (data?.code === 'HISTORICAL_BAR_LIMIT' || (Array.isArray(data) && data.length > MAX_HISTORICAL_BARS)) {
      return NextResponse.json({
        error: 'Chart data exceeds the supported limit. Choose a shorter period.',
        code: 'HISTORICAL_BAR_LIMIT',
      }, { status: 502, headers: { 'Cache-Control': 'no-store' } });
    }
    if (!Array.isArray(data)) throw new Error('Invalid historical data response');
    return NextResponse.json(data);
  } catch (error) {
    if (error instanceof HistoricalChartBusyError) {
      return NextResponse.json({ error: error.message }, {
        status: error.status,
        headers: { 'Retry-After': String(HISTORICAL_CHART_LIMITS.retryAfterSeconds), 'Cache-Control': 'no-store' },
      });
    }
    return marketError('historical', error);
  }
}
