import 'server-only';

// Lane: NONDISPLAY — server-only fill prices and excursion bars for the paper
// engine. Webull-first target (D1). Must never be imported by client code
// (see docs/market-data-lanes.md).
import { runPython } from '@/lib/python-runner';
import { ProcessBusyError } from '@/lib/security/process-admission';
import { PaperApiError } from './error';
import { PAPER_LIMITS } from './limits';
import { calculateMfeMae } from './math';
import type { DecimalLike, ExcursionResult, PaperSide, PriceBar } from './types';

export interface PaperQuote {
  symbol: string;
  price: number;
  currency: string;
  asOf: string;
}

export function normalizeUsEquitySymbol(value: unknown): string {
  const symbol = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (!/^[A-Z][A-Z0-9.-]{0,9}$/.test(symbol)) {
    throw new Error('A valid US equity symbol is required');
  }
  return symbol;
}

export async function getPaperQuote(symbolValue: unknown): Promise<PaperQuote> {
  const symbol = normalizeUsEquitySymbol(symbolValue);
  const data = await runPython(['ticker', symbol]);
  const price = Number(data?.price);
  if (data?.error || !Number.isFinite(price) || price <= 0) {
    throw new Error(data?.error || `No current market price is available for ${symbol}`);
  }
  const currency = String(data?.currency || '').toUpperCase();
  if (currency !== 'USD') throw new Error(`${symbol} is not a USD-listed US equity`);
  return { symbol, price, currency, asOf: new Date().toISOString() };
}

export async function getPaperQuotes(
  symbols: string[],
): Promise<Record<string, PaperQuote | { symbol: string; error: string }>> {
  const unique = [...new Set(symbols.map(normalizeUsEquitySymbol))];
  if (unique.length > PAPER_LIMITS.quoteSymbols) throw new PaperApiError(`Portfolio exceeds the ${PAPER_LIMITS.quoteSymbols}-symbol valuation limit. Totals are unavailable; use the Trades view.`, 413);
  const entries: [string, PaperQuote | { symbol: string; error: string }][] = [];
  const deadline = Date.now() + PAPER_LIMITS.quoteSchedulingMs;
  let next = 0;
  let busy = false;
  // A finite worker set drains this admitted request; no deployment-wide queue.
  await Promise.all(Array.from({ length: Math.min(PAPER_LIMITS.quoteConcurrency, unique.length) }, async () => {
    while (next < unique.length && !busy) {
      if (Date.now() >= deadline) { busy = true; break; }
      const symbol = unique[next++];
      try { entries.push([symbol, await getPaperQuote(symbol)]); }
      catch (error) {
        if (error instanceof ProcessBusyError) { busy = true; break; }
        entries.push([symbol, { symbol, error: error instanceof Error ? error.message : 'Market data unavailable' }]);
      }
    }
  }));
  if (busy) throw new ProcessBusyError();
  return Object.fromEntries(entries);
}

export async function calculateHistoricalExcursion(input: {
  symbol: string;
  side: PaperSide;
  entry: DecimalLike;
  qty: DecimalLike;
  openedAt: Date;
  closedAt: Date;
  realizedPnl: DecimalLike;
}): Promise<ExcursionResult | { unavailableReason: string }> {
  try {
    const symbol = normalizeUsEquitySymbol(input.symbol);
    const days = (input.closedAt.getTime() - input.openedAt.getTime()) / 86_400_000;
    if (!Number.isFinite(days) || days < 0 || days > 18_300 || input.closedAt.getTime() > Date.now()) {
      return { unavailableReason: 'Excursion unavailable: accounting dates are invalid or exceed 18,300 days.' };
    }
    const from = input.openedAt.toISOString().slice(0, 10);
    const through = input.closedAt.toISOString().slice(0, 10);
    const raw = await runPython(['historical-range', symbol, from, through]);
    if (!Array.isArray(raw) || raw.length > 18_301) return { unavailableReason: 'Excursion unavailable: historical provider range or bar limit.' };
    const bars: PriceBar[] = raw
      .filter((bar) => typeof bar?.date === 'string' && bar.date >= from && bar.date <= through)
      .map((bar) => ({ date: bar.date, high: bar.high, low: bar.low, close: bar.close }));
    if (bars.length === 0 || bars.length !== raw.length) return { unavailableReason: 'Excursion unavailable: no complete historical interval.' };
    const dates = bars.map(bar => Date.parse(bar.date!));
    // Permit weekends/holidays; flag clipped endpoints, duplicate days, and large
    // gaps. A long trading halt is explicitly unavailable rather than guessed.
    const gap = 7 * 86_400_000;
    if (dates.some((date, i) => !Number.isFinite(date) || (i > 0 && (date <= dates[i - 1] || date - dates[i - 1] > gap))) ||
      dates[0] - Date.parse(from) > gap || Date.parse(through) - dates[dates.length - 1] > gap) {
      return { unavailableReason: 'Excursion unavailable: historical endpoints or continuity could not be verified.' };
    }
    return calculateMfeMae(input.side, input.entry, input.qty, bars, input.realizedPnl);
  } catch {
    return { unavailableReason: 'Excursion unavailable: historical market data could not be read.' };
  }
}
