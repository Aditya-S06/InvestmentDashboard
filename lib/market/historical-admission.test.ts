vi.mock('@/lib/security/process-admission', async original => ({ ...await original<typeof import('@/lib/security/process-admission')>(), acquireProcessSlot: () => () => {} }));
import { EventEmitter } from 'node:events';
import { execFile } from 'child_process';
import fs from 'fs';
import { NextRequest, NextResponse } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { requireUser } from '@/lib/auth/require-user';
import { GET } from '@/app/api/market/historical/route';
import { acquireHistoricalChartSlot, HISTORICAL_CHART_LIMITS } from './historical-admission';
import { MAX_HISTORICAL_BARS, normalizeHistoricalPeriod } from './symbol';
import { resetWorkRateLimitsForTests, workRateLimit, WORK_RATE_LIMITS } from '@/lib/security/work-rate-limit';

vi.mock('child_process', () => ({ execFile: vi.fn() }));
vi.mock('@/lib/auth/require-user', () => ({ requireUser: vi.fn() }));
// Never read ambient credentials/proxy settings or start Python in these tests.
vi.mock('@/lib/subprocess-env', () => ({ runtimeEnv: () => ({ PYTHON_DOTENV_DISABLED: '1' }) }));

type Child = EventEmitter & { callback: (error: Error | null, stdout: string, stderr: string) => void };
let children: Child[];
let pending: Promise<Response>[];

function start(userId = 'owner', symbol = 'AAPL', period = '6mo', signal?: AbortSignal) {
  vi.mocked(requireUser).mockResolvedValueOnce({ userId, email: null, sessionVersion: 1 });
  const response = GET(new NextRequest(`http://localhost/api/market/historical?${new URLSearchParams({ symbol, period })}`, { signal }));
  pending.push(response);
  return response;
}

function finish(child: Child, error: Error | null = null, stdout = '[]') {
  child.callback(error, stdout, '');
  child.emit('close', error ? 1 : 0, null);
}

beforeEach(() => {
  resetWorkRateLimitsForTests();
  vi.clearAllMocks();
  children = [];
  pending = [];
  vi.spyOn(fs, 'existsSync').mockReturnValue(true);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.mocked(execFile).mockImplementation((...args: any[]) => {
    const child = Object.assign(new EventEmitter(), { callback: args[3] }) as Child;
    children.push(child);
    return child as any;
  });
});

afterEach(async () => {
  children.forEach(child => finish(child));
  await Promise.all(pending);
  vi.restoreAllMocks();
});

describe('historical chart admission through the authenticated route', () => {
  it('rejects a depleted request-rate budget before spawning', async () => {
    for (let i = 0; i < WORK_RATE_LIMITS.chart.perMinute; i++) workRateLimit('owner', 'chart');
    expect((await start()).status).toBe(429);
    expect(execFile).not.toHaveBeenCalled();
  });
  it('rejects unauthenticated and invalid requests before spawning', async () => {
    vi.mocked(requireUser).mockResolvedValueOnce(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }));
    expect((await GET(new NextRequest('http://localhost/api/market/historical?symbol=AAPL'))).status).toBe(401);
    expect((await start('owner', '../bad')).status).toBe(400);
    expect((await start('owner', 'AAPL', 'invalid')).status).toBe(400);
    expect((await start('owner', 'AAPL', 'max')).status).toBe(400);
    expect(execFile).not.toHaveBeenCalled();
  });

  it('retains finite periods and the default', () => {
    for (const period of ['1d', '5d', '1mo', '3mo', '6mo', '1y', '2y', '5y', '10y', 'ytd']) {
      expect(normalizeHistoricalPeriod(period)).toBe(period);
    }
    expect(normalizeHistoricalPeriod(null)).toBe('6mo');
    expect(normalizeHistoricalPeriod(' MAX ')).toBeNull();
  });

  it.each(['python', 'array'])('rejects oversized %s results explicitly', async (source) => {
    const response = start('owner', 'BTC-USD', '10y');
    await Promise.resolve();
    finish(children[0], null, JSON.stringify(source === 'python'
      ? { code: 'HISTORICAL_BAR_LIMIT', error: 'provider detail must not escape' }
      : Array.from({ length: MAX_HISTORICAL_BARS + 1 }, () => ({ close: 1 }))));
    const result = await response;
    expect(result.status).toBe(502);
    expect(await result.json()).toEqual({ code: 'HISTORICAL_BAR_LIMIT', error: 'Chart data exceeds the supported limit. Choose a shorter period.' });
  });

  it('accepts the full daily-bar budget without truncation', async () => {
    const response = start('owner', 'BTC-USD', '10y');
    await Promise.resolve();
    finish(children[0], null, JSON.stringify(Array.from({ length: MAX_HISTORICAL_BARS }, () => ({ close: 1 }))));
    expect((await (await response).json()).length).toBe(MAX_HISTORICAL_BARS);
  });

  it('enforces the user budget across different symbols and periods, with no queued spawn', async () => {
    start('owner', 'AAPL', '1mo');
    start('owner', 'MSFT', '1y');
    const denied = await start('owner', 'NVDA', '10y');
    expect(denied.status).toBe(429);
    expect(denied.headers.get('Retry-After')).toBe(String(HISTORICAL_CHART_LIMITS.retryAfterSeconds));
    expect(denied.headers.get('Cache-Control')).toBe('no-store');
    expect(execFile).toHaveBeenCalledTimes(2);
    finish(children[0]);
    await Promise.resolve();
    expect(execFile).toHaveBeenCalledTimes(2);
    const accepted = start();
    await Promise.resolve();
    finish(children[2], null, '[{"date":"2026-10-23","close":100}]');
    expect(await (await accepted).json()).toEqual([{ date: '2026-10-23', close: 100 }]);
  });

  it('enforces shared capacity across users, with a 503 retry hint', async () => {
    for (let i = 0; i < HISTORICAL_CHART_LIMITS.total; i++) start(`user-${i}`, `SYM${i}`);
    const denied = await start('another-user');
    expect(denied.status).toBe(503);
    expect(denied.headers.get('Retry-After')).toBe('3');
    expect(execFile).toHaveBeenCalledTimes(4);
    finish(children[0]);
    start('another-user');
    await Promise.resolve();
    expect(execFile).toHaveBeenCalledTimes(5);
  });

  it.each(['startup error', 'timeout', 'output limit', 'nonzero exit'])('holds capacity through %s until close', async (message) => {
    const failed = start();
    start();
    await Promise.resolve();
    children[0].callback(new Error(message), '', '');
    expect((await failed).status).toBe(502);
    expect((await start()).status).toBe(429);
    expect(execFile).toHaveBeenCalledTimes(2);
    children[0].emit('close', 1, null);
    children[0].emit('close', 1, null); // Duplicate notifications cannot free a second slot.
    start();
    await Promise.resolve();
    expect(execFile).toHaveBeenCalledTimes(3);
    expect((await start()).status).toBe(429);
  });

  it('recovers from synchronous spawn failure and malformed JSON', async () => {
    vi.mocked(execFile).mockImplementationOnce(() => { throw new Error('synthetic spawn failure'); });
    expect((await start()).status).toBe(502);
    const malformed = start();
    start();
    await Promise.resolve();
    finish(children[0], null, 'not json');
    expect((await malformed).status).toBe(502);
    start();
    await Promise.resolve();
    expect(children).toHaveLength(3);
  });

  it('recovers when executable lookup fails before spawn', async () => {
    vi.mocked(fs.existsSync).mockImplementationOnce(() => { throw new Error('synthetic lookup failure'); });
    expect((await start()).status).toBe(502);
    start();
    start();
    await Promise.resolve();
    expect(children).toHaveLength(2);
  });

  it('keeps slots after HTTP abort and retains a hard timeout and byte cap', async () => {
    const controller = new AbortController();
    start('owner', 'AAPL', '6mo', controller.signal);
    start();
    await Promise.resolve();
    controller.abort();
    expect((await start()).status).toBe(429);
    expect(vi.mocked(execFile).mock.calls[0][2]).toMatchObject({
      timeout: 30000, maxBuffer: 10 * 1024 * 1024, killSignal: 'SIGKILL',
      env: { PYTHON_DOTENV_DISABLED: '1' },
    });
    finish(children[0], new Error('timeout'));
    start();
    await Promise.resolve();
    expect(children).toHaveLength(3);
  });

  it.each(['timeout', 'output limit'])('reclaims capacity after a real isolated Node child hits its %s', async (failure) => {
    const actual = await vi.importActual<typeof import('child_process')>('child_process');
    let closed = 0;
    vi.mocked(execFile).mockImplementation((...args: any[]) => {
      // Replace Python with a harmless Node fixture. It has a synthetic-only
      // environment, no file imports, no network calls, and no application boot.
      const child = actual.execFile(process.execPath, ['-e', failure === 'timeout'
        ? 'setInterval(() => {}, 1000)'
        : 'process.stdout.write("x".repeat(1024))'], {
        ...args[2], timeout: failure === 'timeout' ? 100 : 5000,
        maxBuffer: failure === 'output limit' ? 64 : args[2].maxBuffer,
      }, args[3]);
      child.once('close', () => { closed++; });
      return child;
    });
    // More sequential requests than the per-user ceiling prove recovery.
    for (let i = 0; i <= HISTORICAL_CHART_LIMITS.perUser; i++) {
      expect((await start()).status).toBe(502);
      expect(closed).toBe(i + 1);
    }
  });

  it('releases permits exactly once and does not retain idle users', () => {
    const release = acquireHistoricalChartSlot('departed-user');
    release();
    release();
    const releases = Array.from({ length: HISTORICAL_CHART_LIMITS.total }, (_, i) => acquireHistoricalChartSlot(`user-${i}`));
    try {
      expect(() => acquireHistoricalChartSlot('extra')).toThrow(expect.objectContaining({ status: 503 }));
      const state = (globalThis as any).__historicalChartAdmission;
      expect(state.users.has('departed-user')).toBe(false);
      expect(state.users.size).toBe(HISTORICAL_CHART_LIMITS.total);
    } finally { releases.forEach(release => release()); }
  });
});
