import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChartRequestError, fetchHistoricalChart } from './use-historical-chart';
import { ChartRequestFeedback } from '@/app/dashboard/_components/chart-request-feedback';

afterEach(() => { vi.unstubAllGlobals(); });

describe('historical chart client', () => {
  it('shows a shorter-period instruction for the bar limit without provider detail', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({
      code: 'HISTORICAL_BAR_LIMIT', error: 'private provider detail',
    }, { status: 502 })));
    await expect(fetchHistoricalChart('BTC-USD', '10y', new AbortController().signal))
      .rejects.toThrow('Chart data exceeds the supported limit. Choose a shorter period.');
  });
  it.each([429, 503])('reports %s with a cooldown and makes only one request', async (status) => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status, headers: { 'Retry-After': '7' } }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(fetchHistoricalChart('AAPL', '6mo', new AbortController().signal))
      .rejects.toMatchObject({ retryAfterMs: 7000, message: expect.stringContaining('busy') });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([null, 'invalid', '-1', '0', 'Infinity'])('uses a safe cooldown for Retry-After=%s', async (header) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', {
      status: 429, headers: header === null ? {} : { 'Retry-After': header },
    })));
    await expect(fetchHistoricalChart('AAPL', '1y', new AbortController().signal)).rejects.toMatchObject({ retryAfterMs: 3000 });
  });

  it('preserves chart arrays and forwards cancellation', async () => {
    const data = [{ date: '2026-10-23', close: 10 }];
    const fetchMock = vi.fn().mockResolvedValue(Response.json(data));
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();
    expect(await fetchHistoricalChart('BTC-USD', '1y', controller.signal)).toEqual(data);
    expect(fetchMock).toHaveBeenCalledWith('/api/market/historical?symbol=BTC-USD&period=1y', {
      cache: 'no-store', signal: controller.signal,
    });
  });

  it('does not mistake an upstream error object for an empty chart', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ error: 'synthetic' })));
    await expect(fetchHistoricalChart('AAPL', '1y', new AbortController().signal)).rejects.toBeInstanceOf(ChartRequestError);
  });

  it.each([false, true])('shows manual retry with cooldown=%s', (coolingDown) => {
    const markup = renderToStaticMarkup(createElement(ChartRequestFeedback, { request: {
      data: [], loading: false, error: 'Chart data is busy.', coolingDown, retry: vi.fn(),
    } }));
    expect(markup).toContain('Chart data is busy.');
    expect(markup.includes(' disabled=""')).toBe(coolingDown);
    expect(markup).toContain(coolingDown ? 'Please wait' : 'Retry chart');
  });
});
