import { NextRequest, NextResponse } from 'next/server';
import { beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ auth: vi.fn(), find: vi.fn(), finalize: vi.fn(), hydrate: vi.fn(), display: vi.fn() }));
vi.mock('@/lib/desk/access', () => ({ requireDeskAccess: mocks.auth }));
vi.mock('@/lib/prisma', () => ({ prisma: { deskRun: { findFirst: mocks.find } } }));
vi.mock('@/lib/desk/runner', () => ({ finalizeDeskRun: mocks.finalize, hydrateDeskRun: mocks.hydrate, cancelDeskRun: vi.fn() }));
vi.mock('@/lib/security/mutation', () => ({ withMutationProtection: (handler: unknown) => handler }));
vi.mock('@/lib/desk/report-store', async original => ({ ...await original<typeof import('@/lib/desk/report-store')>(), readDeskRunForDisplay: mocks.display }));
import { resetWorkRateLimitsForTests, workRateLimit, WORK_RATE_LIMITS } from '@/lib/security/work-rate-limit';
import { GET } from '@/app/api/desk/runs/[id]/route';
const request = () => new NextRequest('http://localhost/api/desk/runs/run-one?view=summary');
const context = { params: Promise.resolve({ id: 'run-one' }) };
beforeEach(() => { resetWorkRateLimitsForTests(); vi.resetAllMocks(); mocks.auth.mockResolvedValue({ userId: 'owner' }); });

it('limits full reports before reconciliation and summary reads before their query', async () => {
  for (let index = 0; index < WORK_RATE_LIMITS.deskReport.perMinute; index++) workRateLimit('owner', 'deskReport');
  expect((await GET(new NextRequest('http://localhost/api/desk/runs/run-one'), context)).status).toBe(429);
  expect(mocks.finalize).not.toHaveBeenCalled();
  expect(mocks.display).not.toHaveBeenCalled();
  for (let index = 0; index < WORK_RATE_LIMITS.deskSummary.perMinute; index++) workRateLimit('owner', 'deskSummary');
  expect((await GET(request(), context)).status).toBe(429);
  expect(mocks.find).not.toHaveBeenCalled();
});

it('does not hydrate an oversized stored row and exposes per-ticker unavailable state', async () => {
  mocks.display.mockResolvedValue({ id: 'run-one', userId: 'owner', tickers: ['AAPL'], status: 'completed', signal: null,
    asOf: '2026-10-26', finalState: null, reportOversized: true });
  const response = await GET(new NextRequest('http://localhost/api/desk/runs/run-one?ticker=AAPL'), context);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ ticker: 'AAPL', result: { status: 'unavailable', finalState: null } });
  expect(mocks.hydrate).not.toHaveBeenCalled();
  expect(mocks.display).toHaveBeenCalledWith('run-one', 'owner', 'AAPL', undefined);
});

it('summary selects only small owner-scoped fields and never reconciles/hydrates reports', async () => {
  const summary = { id: 'run-one', status: 'running', activeTicker: 'AAPL', signal: null, updatedAt: new Date(0), finishedAt: null };
  mocks.find.mockResolvedValue(summary);
  const response = await GET(request(), context);
  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(mocks.find).toHaveBeenCalledExactlyOnceWith({
    where: { id: 'run-one', userId: 'owner' },
    select: { id: true, status: true, activeTicker: true, signal: true, updatedAt: true, finishedAt: true },
  });
  expect(await response.json()).toMatchObject({ view: 'summary', id: 'run-one', status: 'running' });
  expect(mocks.finalize).not.toHaveBeenCalled(); expect(mocks.hydrate).not.toHaveBeenCalled();
});

it('denies missing ownership and unauthenticated summaries', async () => {
  mocks.find.mockResolvedValue(null);
  expect((await GET(request(), context)).status).toBe(404);
  mocks.find.mockClear();
  mocks.auth.mockResolvedValue(NextResponse.json({}, { status: 401 }));
  expect((await GET(request(), context)).status).toBe(401);
  expect(mocks.find).not.toHaveBeenCalled(); expect(mocks.finalize).not.toHaveBeenCalled();
});
