import fs from 'fs';
import os from 'os';
import path from 'path';
import { NextRequest, NextResponse } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deskCursorScope, followDeskJsonl, validateDeskCursor } from './stream-file';
import { parseDeskCursor } from './stream-protocol';
import { DESK_STREAM_LIMITS } from './stream-admission';

const mocks = vi.hoisted(() => ({ auth: vi.fn(), find: vi.fn(), finalize: vi.fn(), reap: vi.fn(), cancel: vi.fn(), spawn: vi.fn() }));
vi.mock('@/lib/desk/access', () => ({ requireDeskAccess: mocks.auth }));
vi.mock('@/lib/prisma', () => ({ prisma: { deskRun: { findFirst: mocks.find } } }));
vi.mock('child_process', () => ({ spawn: mocks.spawn }));
vi.mock('./runner', async original => ({ ...await original<typeof import('./runner')>(),
  finalizeDeskRun: mocks.finalize, reapOrphanDeskRuns: mocks.reap, cancelDeskRun: mocks.cancel }));
import { GET } from '../../app/api/desk/runs/[id]/stream/route';

let root: string;
let file: string;
let run: { id: string; userId: string; status: string };
const scope = deskCursorScope('user-one', 'run-one');
const line = (data: object) => Buffer.from(`${JSON.stringify(data)}\n`);
const collect = async (options: Partial<Parameters<typeof followDeskJsonl>[1]> = {}) => {
  const records = [];
  for await (const record of followDeskJsonl(file, { scope, isFinished: async () => true, ...options })) records.push(record);
  return records;
};
const request = (query = '', headers?: HeadersInit, signal?: AbortSignal) => new NextRequest(
  `http://localhost/api/desk/runs/run-one/stream${query}`, { headers, signal },
);
const get = (req = request()) => GET(req, { params: Promise.resolve({ id: 'run-one' }) });

beforeEach(() => {
  vi.resetAllMocks();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-stream-'));
  vi.stubEnv('DESK_DATA_ROOT', root);
  file = path.join(root, 'user-one', 'run-one', 'events.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  run = { id: 'run-one', userId: 'user-one', status: 'completed' };
  mocks.auth.mockResolvedValue({ userId: 'user-one' });
  mocks.find.mockImplementation(async ({ where }) => where.id === run.id && where.userId === run.userId ? { ...run } : null);
});
afterEach(() => {
  vi.useRealTimers(); vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('file-backed Desk replay', () => {
  it('preserves split UTF-8 and partial lines and keeps per-ticker done/error nonterminal', async () => {
    const memo = line({ event: 'memo', text: 'café 🚀 東京' });
    const split = memo.indexOf(Buffer.from('🚀')) + 2;
    fs.writeFileSync(file, memo.subarray(0, split));
    let polls = 0;
    const records = await collect({ isFinished: async () => {
      polls++;
      if (polls === 1) fs.appendFileSync(file, memo.subarray(split, memo.length - 1));
      if (polls === 2) fs.appendFileSync(file, Buffer.concat([Buffer.from('\n'),
        line({ event: 'done', ticker: 'AAPL' }), line({ event: 'error', message: 'ticker failure' }),
        line({ event: 'phase', ticker: 'MSFT', phase: 'analysts' })]));
      return polls === 3;
    } });
    expect(records.map(r => r.data.event)).toEqual(['memo', 'done', 'error', 'phase']);
    expect(records[0].data.text).toBe('café 🚀 東京');
    expect(parseDeskCursor(records[0].id)?.offset).toBe(memo.length);
    expect(polls).toBe(3);
  });

  it('IDs survive a fresh reader/module; resumes only after complete records and ignores unfinished tails', async () => {
    fs.writeFileSync(file, Buffer.concat([line({ event: 'phase', ticker: 'AAPL' }), Buffer.from('not json\n'),
      line({ event: 'memo', text: 'first' }), line({ event: 'done' }), Buffer.from('{"event":"memo"')]));
    const first = await collect();
    vi.resetModules();
    const restarted = await import('./stream-file');
    const replay = [];
    for await (const event of restarted.followDeskJsonl(file, { scope, isFinished: async () => true })) replay.push(event);
    expect(replay).toEqual(first);
    expect(await collect({ after: first[0].id })).toEqual(first.slice(1));
    expect(await collect({ after: first.at(-1)!.id })).toEqual([]);
    fs.appendFileSync(file, ',"text":"finished later"}\n');
    expect((await collect({ after: first.at(-1)!.id }))[0].data.text).toBe('finished later');
  });

  it('handles a record crossing the 64 KiB read boundary and validates it', async () => {
    fs.writeFileSync(file, line({ event: 'memo', text: 'é'.repeat(70_000) }));
    const [record] = await collect();
    expect(record.data.text).toHaveLength(70_000);
    expect(validateDeskCursor(file, scope, record.id)).toBe(fs.statSync(file).size);
  });

  it('rejects malformed, unsafe, mid-line, out-of-range, changed-file and other-scope cursors', async () => {
    fs.writeFileSync(file, line({ event: 'memo', text: 'first' }));
    const [record] = await collect();
    const cursor = parseDeskCursor(record.id)!;
    for (const invalid of ['', '../other', record.id.replace(`.${cursor.offset}.`, '.1.'),
      record.id.replace(`.${cursor.offset}.`, '.999999.'), record.id.replace(`.${cursor.offset}.`, '.9007199254740992.'),
      record.id.replace(scope, deskCursorScope('user-two', 'run-one')),
      record.id.replace(scope, deskCursorScope('user-one', 'run-two'))]) {
      expect(() => validateDeskCursor(file, scope, invalid)).toThrow(/cursor/);
    }
    fs.writeFileSync(file, line({ event: 'memo', text: 'other' }));
    expect(() => validateDeskCursor(file, scope, record.id)).toThrow(/cursor/);
    fs.unlinkSync(file);
    expect(() => validateDeskCursor(file, scope, record.id)).toThrow(/cursor/);
    expect(await collect()).toEqual([]);
  });
});

describe('authenticated SSE route', () => {
  it('rejects excess per-run streams before cursor reads, replay or reconciliation', async () => {
    const first = await get(); const second = await get();
    try {
      const read = vi.spyOn(fs, 'readSync');
      const denied = await get(request('?after=invalid'));
      expect(denied.status).toBe(429);
      expect(denied.headers.get('Retry-After')).toBe('3');
      expect(denied.headers.get('Cache-Control')).toBe('no-store');
      expect(read).not.toHaveBeenCalled();
      expect(mocks.finalize).not.toHaveBeenCalled();
      await first.body!.cancel();
      const next = await get();
      expect(next.status).toBe(200);
      await next.body!.cancel();
    } finally { await first.body!.cancel(); await second.body!.cancel(); }
  });

  it('caps users across runs and shared capacity across users', async () => {
    const responses: Response[] = [];
    const open = async (userId: string, id: string) => {
      run = { userId, id, status: 'running' };
      mocks.auth.mockResolvedValue({ userId });
      return GET(request(), { params: Promise.resolve({ id }) });
    };
    try {
      for (let i = 0; i < DESK_STREAM_LIMITS.perUser; i++) responses.push(await open('user-one', `run-${i}`));
      expect((await open('user-one', 'extra')).status).toBe(429);
      for (let i = responses.length; i < DESK_STREAM_LIMITS.total; i++) responses.push(await open(`user-${i}`, 'run-one'));
      expect(responses.every(response => response.status === 200)).toBe(true);
      const denied = await open('another-user', 'run-one');
      expect(denied.status).toBe(503);
      expect(denied.headers.get('Retry-After')).toBe('3');
      expect(mocks.finalize).not.toHaveBeenCalled();
    } finally { await Promise.all(responses.map(response => response.body!.cancel())); }
  });

  it.each([false, true])('deadline closes a slow stream (read started=%s) without cancelling research', async started => {
    vi.useFakeTimers();
    run.status = 'running';
    fs.writeFileSync(file, line({ event: 'memo', text: 'saved replay' }));
    const response = await get(); const reader = response.body!.getReader();
    if (started) expect((await reader.read()).done).toBe(false);
    await vi.advanceTimersByTimeAsync(DESK_STREAM_LIMITS.lifetimeMs);
    const control = new TextDecoder().decode((await reader.read()).value);
    expect(control).toContain('event: desk_reconnect');
    expect(control).not.toContain('id:');
    expect((await reader.read()).done).toBe(true);
    const next = await get(); const another = await get();
    expect(next.status).toBe(200); expect(another.status).toBe(200);
    await next.body!.cancel(); await another.body!.cancel();
    expect(mocks.cancel).not.toHaveBeenCalled(); expect(mocks.spawn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('holds admission until in-flight status work unwinds after disconnect', async () => {
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    mocks.finalize.mockImplementation(() => gate);
    const abort = new AbortController();
    const first = await get(request('', undefined, abort.signal));
    const reader = first.body!.getReader(); const reading = reader.read();
    await vi.waitFor(() => expect(mocks.finalize).toHaveBeenCalledOnce());
    const second = await get();
    abort.abort();
    expect((await get()).status).toBe(429);
    finish();
    expect((await reading).done).toBe(true);
    await reader.cancel();
    // Wait for the aborted generator's finally/return cleanup, not just the HTTP body.
    await vi.waitFor(async () => {
      const next = await get();
      expect(next.status).toBe(200);
      await next.body!.cancel();
    });
    await second.body!.cancel();
    expect(mocks.cancel).not.toHaveBeenCalled();
  });

  it('recovers from stream errors and an already-aborted request exactly once', async () => {
    mocks.finalize.mockRejectedValueOnce(new Error('synthetic reconciliation failure'));
    const failed = await get();
    await expect(failed.text()).rejects.toThrow('synthetic reconciliation failure');
    const abort = new AbortController(); abort.abort();
    const aborted = await get(request('', undefined, abort.signal));
    await aborted.body!.cancel();
    const first = await get(); const second = await get();
    expect(first.status).toBe(200); expect(second.status).toBe(200);
    expect((await get()).status).toBe(429);
    await first.body!.cancel(); await second.body!.cancel();
  });

  it.each(['body', 'request'])('does not read an unread replay; a slow %s consumer abort releases the file', async kind => {
    fs.writeFileSync(file, Buffer.concat(Array.from({ length: 10_000 }, (_, i) => line({ event: 'memo', text: `東京-${i}` }))));
    const read = vi.spyOn(fs, 'readSync'); const close = vi.spyOn(fs, 'closeSync');
    const abort = new AbortController();
    const response = await get(request('', undefined, abort.signal));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(read).not.toHaveBeenCalled();
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain('東京-0');
    expect(read).toHaveBeenCalledTimes(1);
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(read).toHaveBeenCalledTimes(1); expect(mocks.finalize).not.toHaveBeenCalled();
    if (kind === 'body') await reader.cancel(); else abort.abort();
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    expect((await reader.read()).done).toBe(true);
    expect(mocks.cancel).not.toHaveBeenCalled();
  });
  it('drains the complete backlog before terminal status and preserves all cursors', async () => {
    fs.writeFileSync(file, Buffer.concat(Array.from({ length: 2000 }, (_, i) => line({ event: 'memo', text: `café 🚀 ${i}` }))));
    const expected = await collect();
    const body = await (await get()).text();
    expect([...body.matchAll(/^id: (.+)$/gm)].map(match => match[1])).toEqual(expected.map(row => row.id));
    expect(body.indexOf('café 🚀 1999')).toBeLessThan(body.indexOf('event: desk_status'));
  });
  it('tails files every 400 ms but checks ownership/reconciliation at two-second intervals', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    run.status = 'running';
    const open = vi.spyOn(fs, 'openSync');
    const response = await get(); const reader = response.body!.getReader();
    const pending = reader.read();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1999);
    expect(mocks.finalize).toHaveBeenCalledTimes(1);
    expect(mocks.find).toHaveBeenCalledTimes(2); // route ownership + first status read
    expect(open.mock.calls.filter(call => call[0] === file)).toHaveLength(5);
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.finalize).toHaveBeenCalledTimes(2);
    expect(mocks.find).toHaveBeenCalledTimes(3);
    await reader.cancel(); expect((await pending).done).toBe(true);
  });
  it('emits stable IDs, honors query/header cursors and returns aggregate terminal control after replay', async () => {
    fs.writeFileSync(file, Buffer.concat([line({ event: 'done', ticker: 'AAPL' }), line({ event: 'phase', ticker: 'MSFT' })]));
    const [first, second] = await collect();
    const response = await get();
    expect(response.headers.get('Content-Type')).toContain('text/event-stream');
    const body = await response.text();
    expect(body).toContain(`id: ${first.id}`);
    expect(body).toContain(`id: ${second.id}`);
    expect(body).toContain('event: desk_status\ndata: {"status":"completed"}');
    for (const req of [request(`?after=${first.id}`), request('', { 'Last-Event-ID': first.id })]) {
      const replay = await (await get(req)).text();
      expect(replay).not.toContain(`id: ${first.id}`);
      expect(replay).toContain(`id: ${second.id}`);
    }
    expect(mocks.finalize).toHaveBeenCalledWith('run-one', 'user-one');
  });

  it.each(['failed', 'cancelled', 'review'])('reconciles %s without requiring any terminal JSONL event', async status => {
    run.status = 'running';
    mocks.finalize.mockImplementation(async () => { run.status = status; });
    const body = await (await get()).text();
    expect(body).toContain(`"status":"${status}"`);
  });

  it('authenticates and checks ownership before cursor validation or artifact access', async () => {
    mocks.auth.mockResolvedValue(NextResponse.json({}, { status: 401 }));
    expect((await get(request('?after=invalid'))).status).toBe(401);
    expect(mocks.find).not.toHaveBeenCalled();
    mocks.auth.mockResolvedValue({ userId: 'other-user' });
    expect((await get(request('?after=invalid'))).status).toBe(404);
    expect(mocks.finalize).not.toHaveBeenCalled();
  });

  it('invalid, foreign-run and conflicting cursors fail before starting the stream', async () => {
    fs.writeFileSync(file, line({ event: 'done' }));
    const [record] = await collect();
    for (const req of [request('?after='), request('?after=garbage'),
      request(`?after=${record.id.replace(scope, deskCursorScope('user-one', 'other-run'))}`),
      request(`?after=${record.id}&after=${record.id}`), request(`?after=${record.id}`, { 'Last-Event-ID': 'different' })]) {
      expect((await get(req)).status).toBe(400);
    }
    expect(mocks.finalize).not.toHaveBeenCalled();
  });

  it.each(['body', 'request'])('a dropped %s stops file following without cancelling or signalling Python', async kind => {
    run.status = 'running';
    fs.writeFileSync(file, line({ event: 'phase', ticker: 'AAPL' }));
    const abort = new AbortController();
    const response = await get(request('', undefined, abort.signal));
    const reader = response.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    if (kind === 'body') await reader.cancel(); else abort.abort();
    await new Promise(resolve => setTimeout(resolve, 20));
    const count = mocks.finalize.mock.calls.length;
    await new Promise(resolve => setTimeout(resolve, 450));
    expect(mocks.finalize).toHaveBeenCalledTimes(count);
    expect(mocks.cancel).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
    await reader.cancel();
  });
});
