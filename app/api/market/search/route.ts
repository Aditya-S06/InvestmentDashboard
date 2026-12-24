import { workRateLimit } from '@/lib/security/work-rate-limit';
export const dynamic = 'force-dynamic';

// Lane: DISPLAY (ticker search UI) — display-licensed source only
// (see docs/market-data-lanes.md). Never Webull non-display.
import { NextRequest, NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth/require-user';
import { logServerError } from '@/lib/http/errors';
import { normalizeSearchQuery } from '@/lib/market/symbol';
import { runPython } from '@/lib/python-runner';

export async function GET(req: NextRequest) {
  const auth = await requireUser();
  if (auth instanceof NextResponse) return auth;
  const limited = workRateLimit(auth.userId, 'marketRead');
  if (limited) return limited;

  const query = normalizeSearchQuery(req.nextUrl.searchParams.get('q'));
  if (!query) return NextResponse.json([]);

  try {
    const data = await runPython(['search', query]);
    return NextResponse.json(data);
  } catch (error) {
    logServerError('market/search', error);
    return NextResponse.json([]);
  }
}
