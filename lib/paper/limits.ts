import 'server-only';
import { PaperApiError } from './error';

export const PAPER_LIMITS = Object.freeze({ requestBytes: 256 * 1024, jsonBytes: 64 * 1024, tradeBytes: 2 * 1024 * 1024,
  responseBytes: 4 * 1024 * 1024, exportTrades: 200, exportFills: 2000, exportInputBytes: 2 * 1024 * 1024, exportBytes: 8 * 1024 * 1024,
  openPositions: 500, quoteSymbols: 32, quoteConcurrency: 4, quoteSchedulingMs: 30_000, reviewPage: 10 });

export function assertPaperJsonDepth(value: unknown): void {
  const pending: { value: unknown; depth: number }[] = [{ value, depth: 0 }];
  while (pending.length) {
    const item = pending.pop()!;
    if (item.depth > 32) throw new PaperApiError('JSON nesting exceeds the supported limit', 413);
    if (item.value && typeof item.value === 'object') {
      for (const child of Object.values(item.value)) pending.push({ value: child, depth: item.depth + 1 });
    }
  }
}

export function boundedPaperJson(value: unknown): string {
  assertPaperJsonDepth(value);
  const json = JSON.stringify(value);
  if (json === undefined) throw new PaperApiError('A valid JSON value is required');
  if (Buffer.byteLength(json, 'utf8') > PAPER_LIMITS.jsonBytes) throw new PaperApiError('JSON snapshot exceeds the 64 KiB limit', 413);
  return json;
}
