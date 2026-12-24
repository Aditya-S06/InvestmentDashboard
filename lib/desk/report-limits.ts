import 'server-only';
import { NextResponse } from 'next/server';
import { deskRunResults, packDeskResults, type DeskResultRun } from './report';
import type { DeskTickerResult } from './types';

// UTF-8 serialized JSON budgets. Stored state includes the legacy latest-report
// copy from packDeskResults (at most one additional report).
export const DESK_REPORT_LIMITS = Object.freeze({
  reportBytes: 4 * 1024 * 1024, runBytes: 12 * 1024 * 1024,
  snapshotBytes: 13 * 1024 * 1024, storedBytes: 16 * 1024 * 1024,
  responseBytes: 17 * 1024 * 1024, metadataBytes: 64 * 1024,
});
export const REPORT_LIMIT_MESSAGE = 'Report exceeds the display byte limit. Original artifacts are retained; this report is unavailable and has not been truncated.';
export const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');

export function unavailableReport(row: DeskTickerResult): DeskTickerResult {
  return { ticker: row.ticker, status: 'unavailable', signal: null, finalState: null,
    error: REPORT_LIMIT_MESSAGE, startedAt: row.startedAt, finishedAt: row.finishedAt };
}

export function boundedDeskResults(results: DeskTickerResult[]): DeskTickerResult[] {
  let used = 0;
  return results.map(row => {
    const bytes = jsonBytes(row);
    if (bytes > DESK_REPORT_LIMITS.reportBytes || used + bytes > DESK_REPORT_LIMITS.runBytes) return unavailableReport(row);
    used += bytes;
    return row;
  });
}

export function boundedDeskDisplay<T extends DeskResultRun>(run: T, oversized = false): T {
  const results = deskRunResults(run);
  return { ...run, finalState: packDeskResults(oversized ? results.map(unavailableReport) : boundedDeskResults(results)) };
}

export function deskReportResponse(value: unknown): NextResponse {
  const body = JSON.stringify(value);
  if (Buffer.byteLength(body, 'utf8') > DESK_REPORT_LIMITS.responseBytes) {
    return NextResponse.json({ error: REPORT_LIMIT_MESSAGE, code: 'DESK_REPORT_TOO_LARGE' },
      { status: 413, headers: { 'Cache-Control': 'no-store' } });
  }
  return new NextResponse(body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}
