import { workRateLimit } from '@/lib/security/work-rate-limit';
export const dynamic = 'force-dynamic';

// Lane: DISPLAY (dashboard macro strip) — display-licensed values only
// (see docs/market-data-lanes.md). Never Webull non-display.
import { NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth/require-user';
import { marketError } from '@/lib/market/http';
import { runPython } from '@/lib/python-runner';

export async function GET() {
  const auth = await requireUser();
  if (auth instanceof NextResponse) return auth;
  const limited = workRateLimit(auth.userId, 'marketRead');
  if (limited) return limited;

  try {
    const data = await runPython(['macro']);
    return NextResponse.json(data);
  } catch (error) {
    return marketError('macro', error);
  }
}
