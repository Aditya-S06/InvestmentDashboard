import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

vi.mock('../../app/dashboard/_components/trade-ticket-provider', () => ({ useTradeTicketOptional: () => null }));
import { TickerGrid } from '../../app/dashboard/_components/ticker-grid';
import { WatchlistSidebar } from '../../app/dashboard/_components/watchlist-sidebar';
import { RsiGauge } from '../../app/dashboard/_components/rsi-gauge';
import { MacroRibbon } from '../../app/dashboard/_components/macro-ribbon';

const noop = () => {};
const card = { symbol: 'AAPL', name: 'Apple', price: 10, change: null, changePercent: null, asOf: '2020-01-02T21:00:00Z',
  sentiment: { score: null, label: 'Unavailable', components: {} as never }, risk: { score: null, components: {} as never } };

it('renders missing indicators as unavailable, never as neutral readings', () => {
  const grid = renderToStaticMarkup(h(TickerGrid, { tickers: [card], watchlist: [], loading: false,
    onSelectTicker: noop, onToggleWatchlist: noop, onRemoveTicker: noop, onDropTicker: noop }));
  expect(grid).toContain('Sentiment unavailable');
  expect(grid).toContain('Risk —');
  expect(grid).toContain('As of Jan 2');
  expect(grid).not.toMatch(/>50<|0\.00%/);
  expect(renderToStaticMarkup(h(RsiGauge, { value: null }))).toContain('Unavailable');
});

it('says when prices were checked and when a refresh failed', () => {
  const render = (freshness: object) => renderToStaticMarkup(h(WatchlistSidebar, {
    watchlist: [{ id: '1', ticker: 'AAPL', createdAt: '' }], prices: { AAPL: card }, onSelectTicker: noop, onRemove: noop,
    freshness: { checkedAt: Date.now(), refreshing: false, failed: false, onRefresh: noop, ...freshness } }));
  expect(render({})).toContain('may be delayed');
  expect(render({})).toContain('Jan 2');
  expect(render({ failed: true })).toContain('could not be updated');
  expect(render({ refreshing: true })).toContain('Updating prices');
});

it('shows the live T-bill rate and a dash when it is missing', () => {
  const base = { vix: { value: 0, change: 0 }, sp500: { value: 0, change: 0 }, treasury10y: { value: 0, change: 0 }, marketStatus: 'Closed' };
  expect(renderToStaticMarkup(h(MacroRibbon, { data: { ...base, treasury3m: { value: 3.51, change: 0 } } }))).toContain('3.51%');
  const missing = renderToStaticMarkup(h(MacroRibbon, { data: base }));
  expect(missing).toContain('3M T-Bill');
  expect(missing).not.toContain('Fed Funds');
});
