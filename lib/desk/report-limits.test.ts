import { describe, expect, it } from 'vitest';
import { boundedDeskResults, boundedDeskDisplay, DESK_REPORT_LIMITS, deskReportResponse, jsonBytes, REPORT_LIMIT_MESSAGE } from './report-limits';
import { deskRunResults, emptyDeskResults, packDeskResults } from './report';

describe('Desk report byte contracts', () => {
  it('measures UTF-8 JSON and preserves an exact-boundary report', () => {
    const row = { ...emptyDeskResults(['AAPL'])[0], status: 'completed' as const, signal: 'Buy' as const, finalState: { market_report: '' } };
    row.finalState.market_report = 'x'.repeat(DESK_REPORT_LIMITS.reportBytes - jsonBytes(row));
    expect(jsonBytes(row)).toBe(DESK_REPORT_LIMITS.reportBytes);
    expect(boundedDeskResults([row])[0]).toBe(row);
    row.finalState.market_report += '€';
    expect(boundedDeskResults([row])[0]).toMatchObject({ status: 'unavailable', finalState: null, signal: null, error: REPORT_LIMIT_MESSAGE });
    expect(row.status).toBe('completed'); // Source/authoritative artifact is untouched.
  });

  it('retains valid tickers when another report is oversized', () => {
    const rows = emptyDeskResults(['AAPL', 'MSFT']);
    rows[0] = { ...rows[0], status: 'completed', finalState: { market_report: 'valid' } };
    rows[1] = { ...rows[1], status: 'completed', finalState: { market_report: 'x'.repeat(DESK_REPORT_LIMITS.reportBytes) } };
    const run = { tickers: ['AAPL', 'MSFT'], status: 'completed', signal: null, asOf: '2026-10-25', finalState: packDeskResults(rows) };
    const result = deskRunResults(boundedDeskDisplay(run));
    expect(result[0].finalState).toEqual({ market_report: 'valid' });
    expect(result[1]).toMatchObject({ status: 'unavailable', finalState: null });
    expect(deskRunResults(boundedDeskDisplay(run, true)).every(row => row.status === 'unavailable')).toBe(true);
  });

  it('enforces an actual HTTP byte ceiling with no silent truncation', async () => {
    const small = deskReportResponse({ message: '€' });
    expect(small.status).toBe(200);
    expect(small.headers.get('Cache-Control')).toBe('no-store');
    const large = deskReportResponse({ message: 'x'.repeat(DESK_REPORT_LIMITS.responseBytes) });
    expect(large.status).toBe(413);
    expect(await large.json()).toMatchObject({ code: 'DESK_REPORT_TOO_LARGE' });
  });
});
