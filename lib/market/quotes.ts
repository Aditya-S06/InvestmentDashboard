import type { TickerCardData } from '@/lib/types';

/** Matches MAX_SYMBOLS in app/api/market/cards, which ignores anything beyond it. */
export const CARD_BATCH = 40;
export const QUOTE_REFRESH_MS = 5 * 60_000;

export function batchSymbols(symbols: string[], size = CARD_BATCH): string[][] {
  const unique = [...new Set(symbols)];
  return Array.from({ length: Math.ceil(unique.length / size) }, (_, i) => unique.slice(i * size, (i + 1) * size));
}

/** Failed lookups are dropped so they never replace the last good price. */
export function usableCards(cards: unknown): Record<string, TickerCardData> {
  const bySymbol: Record<string, TickerCardData> = {};
  if (!Array.isArray(cards)) return bySymbol;
  for (const card of cards as TickerCardData[]) {
    if (card?.symbol && !card.error && card.price > 0) bySymbol[card.symbol] = card;
  }
  return bySymbol;
}

/** Time only for today's quotes. Older ones include the date, so they cannot pass as current. */
export function formatAsOf(value: string | number | null | undefined, now = new Date()): string | null {
  if (value == null) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const time: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit' };
  return date.toDateString() === now.toDateString()
    ? date.toLocaleTimeString('en-US', time)
    : date.toLocaleString('en-US', { month: 'short', day: 'numeric', ...time });
}
