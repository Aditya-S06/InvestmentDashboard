vi.mock('@/lib/security/process-admission', async original => ({ ...await original<typeof import('@/lib/security/process-admission')>(), acquireProcessSlot: () => () => {} }));
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LEGACY_REPORT_LIMITS, LEGACY_REPORT_TOO_LARGE, readLegacyJson } from './legacy-report';
import { hydrateDeskRun } from './runner';
import { deskRunResults, emptyDeskResults, packDeskResults } from './report';

vi.mock('@/lib/prisma', () => ({ prisma: {} }));
vi.mock('@/lib/subprocess-env', () => ({ runtimeEnv: () => ({ NODE_ENV: 'test' }) }));

let root: string;
let file: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-legacy-budget-'));
  vi.stubEnv('DESK_DATA_ROOT', root);
  const directory = path.join(root, 'owner', 'run-one');
  fs.mkdirSync(directory, { recursive: true });
  file = path.join(directory, 'out-AAPL.json');
});
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});
const run = () => ({ id: 'run-one', userId: 'owner', tickers: ['AAPL'], asOf: '2026-10-01',
  status: 'completed', signal: null, finalState: null });

describe('bounded legacy artifact reads', () => {
  it('accepts exact byte boundaries and preserves Unicode', () => {
    const value = { text: 'café 東京 🚀' };
    const bytes = Buffer.from(JSON.stringify(value));
    fs.writeFileSync(file, bytes);
    const budget = { remaining: bytes.length };
    expect(readLegacyJson(file, budget)).toEqual(value);
    expect(budget.remaining).toBe(0);
  });

  it('rejects known oversized files without reading or parsing their contents', () => {
    fs.writeFileSync(file, 'x'.repeat(LEGACY_REPORT_LIMITS.fileBytes + 1));
    const read = vi.spyOn(fs, 'readSync'); const parse = vi.spyOn(JSON, 'parse');
    const close = vi.spyOn(fs, 'closeSync');
    expect(readLegacyJson(file, { remaining: LEGACY_REPORT_LIMITS.runBytes })).toBe(LEGACY_REPORT_TOO_LARGE);
    expect(read).not.toHaveBeenCalled(); expect(parse).not.toHaveBeenCalled(); expect(close).toHaveBeenCalledOnce();
  });

  it('detects growth after the size check at limit plus one byte, before JSON parsing', () => {
    fs.writeFileSync(file, JSON.stringify({ text: 'x'.repeat(1000) }));
    const actualStat = fs.fstatSync;
    vi.spyOn(fs, 'fstatSync').mockImplementation(fd => Object.assign(actualStat(fd), { size: 0 }));
    const read = vi.spyOn(fs, 'readSync'); const parse = vi.spyOn(JSON, 'parse');
    expect(readLegacyJson(file, { remaining: 32 })).toBe(LEGACY_REPORT_TOO_LARGE);
    expect(read.mock.results.reduce((sum, result) => sum + Number(result.value), 0)).toBe(33);
    expect(parse).not.toHaveBeenCalled();
  });

  it('shares the remaining budget across files and closes malformed JSON', () => {
    fs.writeFileSync(file, '{"ok":true}');
    const budget = { remaining: 12 };
    expect(readLegacyJson(file, budget)).toEqual({ ok: true });
    expect(readLegacyJson(file, budget)).toBe(LEGACY_REPORT_TOO_LARGE);
    fs.writeFileSync(file, 'invalid');
    const close = vi.spyOn(fs, 'closeSync');
    expect(() => readLegacyJson(file, { remaining: 100 })).toThrow();
    expect(close).toHaveBeenCalledOnce();
  });

  it('reports oversize explicitly without deleting or truncating the original', () => {
    fs.writeFileSync(file, 'x'.repeat(LEGACY_REPORT_LIMITS.fileBytes + 1));
    fs.writeFileSync(path.join(path.dirname(file), 'out.json'), JSON.stringify({ signal: 'Buy' }));
    const open = vi.spyOn(fs, 'openSync');
    const hydrated = hydrateDeskRun(run());
    expect(open).toHaveBeenCalledTimes(1);
    expect(deskRunResults(hydrated)[0]).toMatchObject({ status: 'unavailable', finalState: null,
      error: expect.stringContaining('exceeds the display byte limit') });
    expect(fs.statSync(file).size).toBe(LEGACY_REPORT_LIMITS.fileBytes + 1);
  });

  it('keeps valid legacy reports and never opens artifacts for versioned results', () => {
    fs.writeFileSync(file, JSON.stringify({ signal: 'Buy', finalState: { company_of_interest: 'AAPL', market_report: 'legacy report' } }));
    expect(deskRunResults(hydrateDeskRun(run()))[0]).toMatchObject({ status: 'completed', finalState: { market_report: 'legacy report' } });
    const modern = { ...run(), finalState: packDeskResults(emptyDeskResults(['AAPL'])) };
    const open = vi.spyOn(fs, 'openSync');
    expect(hydrateDeskRun(modern)).toBe(modern);
    expect(open).not.toHaveBeenCalled();
  });
});
