vi.mock('@/lib/security/process-admission', async original => ({ ...await original<typeof import('@/lib/security/process-admission')>(), acquireProcessSlot: () => () => {} }));
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn } from 'child_process';
import fs from 'fs';
import { NextRequest, NextResponse } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ auth: vi.fn(), first: vi.fn(), many: vi.fn(), create: vi.fn(), start: vi.fn(), rate: vi.fn() }));
vi.mock('child_process', () => ({ spawn: vi.fn() }));
vi.mock('@/lib/subprocess-env', () => ({ runtimeEnv: () => ({ PYTHON_DOTENV_DISABLED: '1' }) }));
vi.mock('@/lib/desk/access', () => ({ requireDeskAccess: mocks.auth }));
vi.mock('@/lib/desk/rate-limit', () => ({ consumeDeskRateLimit: mocks.rate }));
vi.mock('@/lib/security/mutation', () => ({ withMutationProtection: (handler: unknown) => handler }));
vi.mock('@/lib/prisma', () => ({ prisma: { deskRun: {
  findFirst: mocks.first, findMany: mocks.many, create: mocks.create, findUnique: vi.fn().mockResolvedValue(null),
} } }));
vi.mock('@/lib/desk/runner', async original => ({ ...await original<typeof import('./runner')>(),
  startDeskRun: mocks.start, reapOrphanDeskRuns: vi.fn(),
}));

import { withDeskCheckpointControl } from './runner';
import { CHECKPOINT_LIMITS, acquireCheckpointSlot } from './checkpoint-admission';
import { GET, DELETE } from '@/app/api/desk/checkpoints/route';
import { POST } from '@/app/api/desk/runs/route';
import { resetWorkRateLimitsForTests, workRateLimit, WORK_RATE_LIMITS } from '@/lib/security/work-rate-limit';

type FakeChild = EventEmitter & {
  stdin: PassThrough; stdout: PassThrough; kill: ReturnType<typeof vi.fn>;
  commands: Record<string, unknown>[]; autoClose: boolean; close: () => void;
};
let children: FakeChild[];
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const input = { tickers: ['AAPL'], asOf: '2026-10-01', depth: 'fast', analysts: ['market'], assetType: 'stock', checkpoint: true };
const request = (method = 'GET', body?: unknown) => new NextRequest('http://localhost/api/desk/checkpoints?tickers=AAPL', {
  method, ...(body ? { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } } : {}),
});

beforeEach(() => {
  resetWorkRateLimitsForTests();
  vi.clearAllMocks();
  vi.useFakeTimers();
  children = [];
  vi.stubEnv('DESK_DATA_ROOT', 'synthetic-desk-admission');
  vi.spyOn(fs, 'lstatSync').mockReturnValue(undefined as never);
  vi.spyOn(fs, 'mkdirSync').mockReturnValue(undefined);
  vi.spyOn(fs, 'existsSync').mockReturnValue(true);
  mocks.auth.mockResolvedValue({ userId: 'user-one', key: { key: 'synthetic-unused-key' } });
  mocks.first.mockResolvedValue(null);
  mocks.many.mockResolvedValue([]);
  mocks.rate.mockReturnValue({ allowed: true });
  mocks.create.mockImplementation(async ({ data }) => data);
  vi.mocked(spawn).mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), kill: vi.fn(() => true),
      commands: [] as Record<string, unknown>[], autoClose: true,
      close: () => { child.emit('exit', 0); child.emit('close', 0); },
    });
    child.stdin.on('data', data => {
      const command = JSON.parse(data.toString());
      child.commands.push(command);
      queueMicrotask(() => child.stdout.write(JSON.stringify(command.command === 'release'
        ? { released: true } : { result: command.command === 'list' ? [] : { ok: true } }) + '\n'));
    });
    child.stdin.on('finish', () => { if (child.autoClose) child.close(); });
    children.push(child);
    queueMicrotask(() => child.stdout.write('{"ready":true}\n'));
    return child as never;
  });
});

afterEach(() => {
  children.forEach(child => child.close());
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('checkpoint process admission and cleanup', () => {
  it('rate rejection starts no helper and performs no database work for GET or DELETE', async () => {
    for (let i = 0; i < WORK_RATE_LIMITS.checkpoint.perMinute; i++) workRateLimit('user-one', 'checkpoint');
    expect((await GET(request())).status).toBe(429);
    expect((await DELETE(request('DELETE', { ticker: 'AAPL' }))).status).toBe(429);
    expect(spawn).not.toHaveBeenCalled();
    expect(mocks.first).not.toHaveBeenCalled();
    expect(mocks.many).not.toHaveBeenCalled();
  });
  it('denies a second user operation before spawn or callback, without nesting permits', async () => {
    await withDeskCheckpointControl('user-one', async control => {
      await control({ command: 'list', tickers: ['AAPL'] });
      const rival = vi.fn();
      await expect(withDeskCheckpointControl('user-one', rival)).rejects.toMatchObject({ status: 429 });
      expect(rival).not.toHaveBeenCalled();
      expect(spawn).toHaveBeenCalledOnce();
    });
    await withDeskCheckpointControl('user-one', async () => 'next');
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it('caps distinct users and retains no idle user entries', async () => {
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const active = Array.from({ length: CHECKPOINT_LIMITS.total }, (_, i) => withDeskCheckpointControl(`user-${i}`, () => gate));
    await flush();
    await expect(withDeskCheckpointControl('extra', async () => {})).rejects.toMatchObject({ status: 503 });
    expect(spawn).toHaveBeenCalledTimes(CHECKPOINT_LIMITS.total);
    finish();
    await Promise.all(active);
    const releases = Array.from({ length: CHECKPOINT_LIMITS.total }, (_, i) => acquireCheckpointSlot(`new-${i}`));
    releases.forEach(release => { release(); release(); });
    const state = (globalThis as typeof globalThis & { __deskCheckpointAdmission?: { users: Set<string> } }).__deskCheckpointAdmission;
    expect(state?.users.size).toBe(0);
  });

  it('does not release capacity on an early error or exit, only close', async () => {
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const pending = withDeskCheckpointControl('user-one', () => gate).catch(error => error);
    await flush();
    children[0].autoClose = false;
    children[0].emit('error', new Error('synthetic error'));
    children[0].emit('exit', 1);
    await expect(withDeskCheckpointControl('user-one', async () => {})).rejects.toMatchObject({ status: 429 });
    finish();
    await flush();
    children[0].close(); children[0].close();
    expect(await pending).toBeInstanceOf(Error);
    await withDeskCheckpointControl('user-one', async () => {});
  });

  it('preserves reservation fences on callback failure and kills a helper that ignores EOF', async () => {
    const pending = withDeskCheckpointControl('user-one', async control => {
      children[0].autoClose = false;
      await control({ command: 'reserve', tickers: ['AAPL'], runId: 'run-one' });
      throw new Error('synthetic DB failure');
    }).catch(error => error);
    await flush();
    expect(children[0].commands.map(c => c.command)).toEqual(['reserve']);
    await vi.advanceTimersByTimeAsync(CHECKPOINT_LIMITS.shutdownGraceMs);
    expect(children[0].kill).toHaveBeenCalledWith('SIGKILL');
    await expect(withDeskCheckpointControl('user-one', async () => {})).rejects.toMatchObject({ status: 429 });
    children[0].close();
    expect((await pending).message).toBe('synthetic DB failure');
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['timeout', 'overflow', 'invalid JSON'])('terminates and recovers from %s', async failure => {
    const pending = withDeskCheckpointControl('user-one', async control => {
      children[0].autoClose = false;
      children[0].stdin.removeAllListeners('data');
      return control({ command: 'list', tickers: ['AAPL'] });
    }).catch(error => error);
    await flush();
    if (failure === 'timeout') await vi.advanceTimersByTimeAsync(CHECKPOINT_LIMITS.timeoutMs);
    else {
      children[0].stdout.write(failure === 'overflow' ? 'x'.repeat(2 * 1024 * 1024 + 1) : 'invalid\n');
      await flush();
      await vi.advanceTimersByTimeAsync(CHECKPOINT_LIMITS.shutdownGraceMs);
    }
    expect(children[0].kill).toHaveBeenCalledWith('SIGKILL');
    children[0].close();
    expect(await pending).toBeInstanceOf(Error);
    await withDeskCheckpointControl('user-one', async () => {});
    expect(vi.getTimerCount()).toBe(0);
  });

  it('recovers capacity on synchronous spawn and validation failures', async () => {
    vi.mocked(spawn).mockImplementationOnce(() => { throw new Error('synthetic spawn failure'); });
    await expect(withDeskCheckpointControl('user-one', async () => {})).rejects.toThrow('synthetic spawn failure');
    await expect(withDeskCheckpointControl('../invalid', async () => {})).rejects.toThrow('Invalid artifact');
    await withDeskCheckpointControl('user-one', async () => {});
  });

  it('reaps an actual isolated child on timeout before restoring capacity', async () => {
    const actual = await vi.importActual<typeof import('child_process')>('child_process');
    let closed = 0;
    vi.mocked(spawn).mockImplementation(() => {
      // No application imports, Python, providers, or inherited environment.
      const child = actual.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        env: { NODE_ENV: 'test', PYTHON_DOTENV_DISABLED: '1' }, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
      });
      child.once('close', () => { closed++; });
      return child;
    });
    for (let i = 0; i < 2; i++) {
      const pending = withDeskCheckpointControl('user-one', async () => {}).catch(error => error);
      await vi.advanceTimersByTimeAsync(CHECKPOINT_LIMITS.timeoutMs);
      expect(await pending).toBeInstanceOf(Error);
      expect(closed).toBe(i + 1);
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps a disconnected listing admitted until its helper closes', async () => {
    const controller = new AbortController();
    const pending = GET(new NextRequest('http://localhost/api/desk/checkpoints?tickers=AAPL', { signal: controller.signal }));
    await Promise.resolve();
    children[0].autoClose = false;
    await flush();
    controller.abort();
    expect((await GET(request())).status).toBe(429);
    children[0].close();
    expect((await pending).status).toBe(200);
    expect((await GET(request())).status).toBe(200);
  });
});

describe('checkpoint and launch route overload contracts', () => {
  it.each(['list', 'clear', 'launch', 'resume'])('rejects %s before helper commands or run insertion', async operation => {
    const release = acquireCheckpointSlot('user-one');
    try {
      const response = operation === 'list' ? await GET(request())
        : operation === 'clear' ? await DELETE(request('DELETE', { ticker: 'AAPL' }))
        : await POST(request('POST', { ...input, ...(operation === 'resume' ? {
          resume: { ticker: 'AAPL', threadId: '0123456789abcdef', checkpointId: 'checkpoint-one' },
        } : {}) }));
      expect(response.status).toBe(429);
      expect(response.headers.get('Retry-After')).toBe('3');
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(spawn).not.toHaveBeenCalled();
      expect(mocks.create).not.toHaveBeenCalled();
      expect(mocks.start).not.toHaveBeenCalled();
    } finally { release(); }
  });

  it('reports shared saturation and still rejects unauthenticated callers first', async () => {
    const releases = Array.from({ length: CHECKPOINT_LIMITS.total }, (_, i) => acquireCheckpointSlot(`other-${i}`));
    try {
      expect((await GET(request())).status).toBe(503);
      mocks.auth.mockResolvedValue(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }));
      expect((await GET(request())).status).toBe(401);
      expect(spawn).not.toHaveBeenCalled();
    } finally { releases.forEach(release => release()); }
  });

  it('restore, reserve, launch and release share exactly one admitted helper', async () => {
    const response = await POST(request('POST', { ...input,
      resume: { ticker: 'AAPL', threadId: '0123456789abcdef', checkpointId: 'checkpoint-one' },
    }));
    expect(response.status).toBe(201);
    expect(spawn).toHaveBeenCalledOnce();
    expect(children[0].commands.map(c => c.command)).toEqual(['restore', 'reserve', 'release']);
    expect(mocks.create).toHaveBeenCalledOnce();
    expect(mocks.start).toHaveBeenCalledOnce();
    await withDeskCheckpointControl('user-one', async () => {});
  });
});
