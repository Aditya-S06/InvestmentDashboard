import { beforeEach, expect, it, vi } from 'vitest';
const provider = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock('@/lib/python-runner', () => ({ runPython: provider.run }));
import { getPaperQuotes, calculateHistoricalExcursion } from './market';
import { ProcessBusyError } from '@/lib/security/process-admission';
beforeEach(() => vi.resetAllMocks());

it('quotes nine symbols completely with at most four concurrent helpers', async () => {
  let active = 0, peak = 0;
  provider.run.mockImplementation(async () => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, 1));
    active--;
    return { price: 100, currency: 'USD' };
  });
  const result = await getPaperQuotes(['A','B','C','D','E','F','G','H','I']);
  expect(Object.keys(result)).toHaveLength(9);
  expect(Object.values(result).every(quote => 'price' in quote)).toBe(true);
  expect(peak).toBeLessThanOrEqual(4);
});
it('returns capacity errors explicitly and rejects excessive portfolios before provider work', async () => {
  provider.run.mockRejectedValue(new ProcessBusyError());
  await expect(getPaperQuotes(['A','B','C','D','E'])).rejects.toBeInstanceOf(ProcessBusyError);
  expect(provider.run).toHaveBeenCalledTimes(4);
  provider.run.mockClear();
  await expect(getPaperQuotes(Array.from({ length: 33 }, (_, i) => 'A' + i))).rejects.toMatchObject({ status: 413 });
  expect(provider.run).not.toHaveBeenCalled();
});

const excursion = { symbol: 'AAPL', side: 'LONG' as const, entry: 100, qty: 1, realizedPnl: 10,
  openedAt: new Date('2010-01-04T12:00:00Z'), closedAt: new Date('2020-01-03T12:00:00Z') };
it('anchors old multi-year excursion requests to their original dates', async () => {
  const bars = [];
  for (let day = Date.parse('2010-01-04'); day <= Date.parse('2020-01-03'); day += 86_400_000) {
    bars.push({ date: new Date(day).toISOString().slice(0, 10), high: 120, low: 90 });
  }
  provider.run.mockResolvedValue(bars);
  const result = await calculateHistoricalExcursion(excursion);
  expect(provider.run).toHaveBeenCalledWith(['historical-range','AAPL','2010-01-04','2020-01-03']);
  expect('mfe' in result && result.mfe.toFixed()).toBe('20');
});
it('reports missing interval coverage and over-budget dates explicitly', async () => {
  provider.run.mockResolvedValue([{ date: '2020-01-03', high: 110, low: 95 }]);
  expect(await calculateHistoricalExcursion(excursion)).toMatchObject({ unavailableReason: expect.stringContaining('endpoints') });
  provider.run.mockResolvedValue([{ date: '2010-01-04', high: 120, low: 90 }, { date: '2020-01-03', high: 110, low: 95 }]);
  expect(await calculateHistoricalExcursion(excursion)).toMatchObject({ unavailableReason: expect.stringContaining('continuity') });
  provider.run.mockClear();
  expect(await calculateHistoricalExcursion({ ...excursion, openedAt: new Date('1900-01-01') })).toMatchObject({ unavailableReason: expect.stringContaining('18,300') });
  expect(provider.run).not.toHaveBeenCalled();
});
