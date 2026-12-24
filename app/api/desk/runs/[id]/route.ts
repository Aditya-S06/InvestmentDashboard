import { withMutationProtection } from '@/lib/security/mutation';
export const dynamic = 'force-dynamic';

import { NextRequest, NextResponse } from 'next/server';
import { requireDeskAccess } from '@/lib/desk/access';
import { cancelDeskRun, finalizeDeskRun, hydrateDeskRun } from '@/lib/desk/runner';
import { prisma } from '@/lib/prisma';
import { workRateLimit } from '@/lib/security/work-rate-limit';
import { DESK_REPORT_SECTIONS, readDeskRunForDisplay } from '@/lib/desk/report-store';
import { boundedDeskDisplay, deskReportResponse } from '@/lib/desk/report-limits';
import { deskRunResults } from '@/lib/desk/report';
import { isDeskTicker } from '@/lib/desk/types';

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function GET(req: NextRequest, { params }: RouteContext) {
  const auth = await requireDeskAccess();
  if (auth instanceof NextResponse) return auth;

  const summaryView = req.nextUrl.searchParams.get('view') === 'summary';
  const limited = workRateLimit(auth.userId, summaryView ? 'deskSummary' : 'deskReport');
  if (limited) return limited;

  if (summaryView) {
    // SSE owns ongoing reconciliation. Polling must never materialize reports,
    // including indirectly through finalizeDeskRun or legacy file hydration.
    const summary = await prisma.deskRun.findFirst({
      where: { id: (await params).id, userId: auth.userId },
      select: { id: true, status: true, activeTicker: true, signal: true, updatedAt: true, finishedAt: true },
    });
    if (!summary) return NextResponse.json({ error: 'Run not found' }, { status: 404 });
    return NextResponse.json({ view: 'summary', ...summary }, { headers: { 'Cache-Control': 'no-store' } });
  }

  const ticker = req.nextUrl.searchParams.get('ticker')?.trim().toUpperCase();
  const section = req.nextUrl.searchParams.get('section') ?? undefined;
  if (section !== undefined && (!ticker || !DESK_REPORT_SECTIONS.has(section))) return NextResponse.json({ error: 'A supported section and ticker are required' }, { status:400 });
  if (ticker !== undefined && !isDeskTicker(ticker)) return NextResponse.json({ error: 'Invalid ticker' }, { status: 400 });
  await finalizeDeskRun((await params).id, auth.userId);

  const run = await readDeskRunForDisplay((await params).id, auth.userId, ticker, section);

  if (!run) return NextResponse.json({ error: 'Run not found' }, { status: 404 });

  // Oversized stored rows must not fall back to filesystem hydration.
  const display = boundedDeskDisplay(run.reportOversized || section !== undefined ? run : hydrateDeskRun(run), run.reportOversized);
  if (ticker !== undefined) {
    return deskReportResponse({ id: run.id, updatedAt: run.updatedAt, ticker,
      result: deskRunResults(display).find(row => row.ticker === ticker) });
  }
  return deskReportResponse(display);
}

async function DELETEHandler(_req: NextRequest, { params }: RouteContext) {
  const auth = await requireDeskAccess();
  if (auth instanceof NextResponse) return auth;

  const run = await cancelDeskRun((await params).id, auth.userId);
  if (!run) return NextResponse.json({ error: 'Run not found' }, { status: 404 });

  const display = await readDeskRunForDisplay(run.id, auth.userId);
  if (!display) return NextResponse.json({ error: 'Run not found' }, { status: 404 });
  return deskReportResponse(boundedDeskDisplay(display.reportOversized ? display : hydrateDeskRun(display), display.reportOversized));
}

export const DELETE = withMutationProtection(DELETEHandler);
