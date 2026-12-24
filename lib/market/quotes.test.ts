import { describe, expect, it } from 'vitest';
import { batchSymbols, formatAsOf, usableCards } from './quotes';

describe('quote helpers', () => {
  it('batches every unique symbol instead of dropping those past the server cap', () => {
    const symbols = Array.from({ length: 85 }, (_, i) => `S${i}`);
    const batches = batchSymbols([...symbols, 'S0']);
    expect(batches.map((b) => b.length)).toEqual([40, 40, 5]);
    expect(batches.flat()).toEqual(symbols);
    expect(batchSymbols([])).toEqual([]);
  });

  it('drops failed or unpriced cards so they cannot replace a good price', () => {
    const good = { symbol: 'AAPL', name: 'Apple', price: 10, change: null, changePercent: null };
    expect(usableCards([good, { symbol: 'BAD', error: 'offline' }, { ...good, symbol: 'ZERO', price: 0 }, null]))
      .toEqual({ AAPL: good });
    expect(usableCards(undefined)).toEqual({});
  });

  it('shows the date on any quote that is not from today', () => {
    const now = new Date(2026, 11, 24, 15, 0);
    expect(formatAsOf(new Date(2026, 11, 24, 9, 5).toISOString(), now)).toMatch(/^9:05\sAM$/);
    expect(formatAsOf(new Date(2026, 11, 23, 16, 0).toISOString(), now)).toMatch(/^Dec 23, 4:00\sPM$/);
    expect(formatAsOf(null, now)).toBeNull();
    expect(formatAsOf('nonsense', now)).toBeNull();
  });
});
