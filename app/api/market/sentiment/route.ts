import { workRateLimit } from '@/lib/security/work-rate-limit';
export const dynamic = 'force-dynamic';

// Lane: NONDISPLAY, internal-only (no callers today; D3 moves or removes it).
// Never Webull-to-screen (see docs/market-data-lanes.md).
import { NextRequest, NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth/require-user';
import { invalidSymbol, marketError } from '@/lib/market/http';
import { normalizeMarketSymbol } from '@/lib/market/symbol';
import { runPython } from '@/lib/python-runner';

export async function GET(req: NextRequest) {
  const auth = await requireUser();
  if (auth instanceof NextResponse) return auth;
  const limited = workRateLimit(auth.userId, 'marketRead');
  if (limited) return limited;

  const symbol = normalizeMarketSymbol(req.nextUrl.searchParams.get('symbol'));
  if (!symbol) return invalidSymbol();

  try {
    const data = await runPython(['sentiment', symbol]);
    return NextResponse.json(data);
  } catch (error) {
    return marketError('sentiment', error);
  }
}
