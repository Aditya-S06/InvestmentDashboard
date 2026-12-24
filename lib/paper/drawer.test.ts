import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({ slots: [] as unknown[], index: 0, effects: [] as (() => void)[], request: vi.fn(), changed: vi.fn() }));
type Effect = { deps: unknown[]; cleanup?: () => void };
vi.mock('react', async original => ({ ...await original<typeof import('react')>(),
  useState: <Value>(initial: Value | (() => Value)) => {
    const index = harness.index++;
    if (!(index in harness.slots)) harness.slots[index] = typeof initial === 'function' ? (initial as () => Value)() : initial;
    return [harness.slots[index], (next: Value | ((value: Value) => Value)) => {
      harness.slots[index] = typeof next === 'function' ? (next as (value: Value) => Value)(harness.slots[index] as Value) : next;
    }];
  },
  useMemo: (read: () => unknown) => read(),
  useEffect: (effect: () => void | (() => void), deps: unknown[]) => {
    const index = harness.index++;
    const previous = harness.slots[index] as Effect | undefined;
    if (!previous || deps.some((value, offset) => value !== previous.deps[offset])) {
      harness.effects.push(() => { previous?.cleanup?.(); harness.slots[index] = { deps, cleanup: effect() }; });
    }
  },
}));
vi.mock('@/lib/http/api-fetch', () => ({ apiFetch: harness.request }));
vi.mock('@/lib/market/use-historical-chart', () => ({ useHistoricalChart: () => ({ data: [], loading: false, error: null }) }));
vi.mock('recharts', () => ({ Area: 'area', ComposedChart: 'chart', ReferenceLine: 'line', ResponsiveContainer: 'container', Tooltip: 'tooltip', XAxis: 'x-axis', YAxis: 'y-axis' }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
import { TradeDetailDrawer } from '@/app/dashboard/paper/_components/trade-detail-drawer';
import type { PaperTrade } from '@/app/dashboard/paper/_components/paper-types';

type Props = { children?: React.ReactNode; disabled?: boolean; value?: string; placeholder?: string; tradeId?: string; onClick?: () => void; onChange?: (event: { target: { value: string } }) => void };
const summary: PaperTrade = { id: 'trade-one', symbol: 'AAPL', side: 'LONG', status: 'OPEN', qty: 1, currentPrice: 100 };
const detail = { ...summary, thesis: 'Synthetic detailed thesis', invalidation: 'Synthetic invalidation', managementNotes: 'Retained notes', stop: 99, target: 110 };
const settle = () => new Promise(resolve => setImmediate(resolve));
function RenderDrawer() {
  harness.index = 0;
  const wrapper = TradeDetailDrawer({ trade: summary, onClose: () => undefined, onChanged: harness.changed })!;
  const renderInner = wrapper.type as (props: Parameters<typeof TradeDetailDrawer>[0]) => React.ReactNode;
  const tree = renderInner(wrapper.props);
  harness.effects.splice(0).forEach(effect => effect());
  return tree;
}
const render = RenderDrawer;
function elements(node: React.ReactNode): React.ReactElement<Props>[] {
  return React.Children.toArray(node).flatMap(child => React.isValidElement<Props>(child) ? [child, ...elements(child.props.children)] : []);
}
function text(node: React.ReactNode): string {
  return React.Children.toArray(node).map(child => React.isValidElement<Props>(child) ? text(child.props.children) : String(child)).join('');
}
const button = (tree: React.ReactNode, label: string) => elements(tree).find(element => element.type === 'button' && text(element).trim() === label)!;
beforeEach(() => { harness.slots = []; harness.index = 0; harness.effects = []; harness.request.mockReset(); harness.changed.mockReset(); });
afterEach(() => { for (const slot of harness.slots) (slot as Effect)?.cleanup?.(); });

it('loads full notes separately before showing trade management controls', async () => {
  harness.request.mockResolvedValue(Response.json(detail));
  const pending = render();
  expect(text(pending)).toContain('Loading trade');
  expect(text(pending)).not.toContain('Exit all');
  expect(harness.request.mock.calls[0][0]).toBe('/api/paper/trades/trade-one');
  await settle();
  const loaded = render();
  expect(text(loaded)).toContain('Synthetic detailed thesis');
  expect(elements(loaded).some(element => element.props.value === 'Retained notes')).toBe(true);
  expect(elements(loaded).find(element => element.props.tradeId === 'trade-one')?.key).toBe('.$0');
});

it('refreshes the history component after each successful paper fill and close', async () => {
  harness.request.mockResolvedValueOnce(Response.json(detail))
    .mockResolvedValueOnce(Response.json({ ...detail, qty: 2 }))
    .mockResolvedValueOnce(Response.json({ ...detail, status: 'CLOSED', qty: 0 }));
  render(); await settle();
  let tree = render();
  elements(tree).find(element => element.props.placeholder === 'Quantity')!.props.onChange!({ target: { value: '1' } });
  elements(tree).find(element => element.props.placeholder === 'Price')!.props.onChange!({ target: { value: '100' } });
  tree = render(); button(tree, 'Fill').props.onClick!(); await settle();
  tree = render();
  expect(elements(tree).find(element => element.props.tradeId === 'trade-one')?.key).toBe('.$1');
  expect(harness.request.mock.calls[1][1].method).toBe('POST');
  expect(harness.request.mock.calls[1][0]).toBe('/api/paper/trades/trade-one/fills');
  button(tree, 'Exit all').props.onClick!(); await settle();
  tree = render();
  expect(elements(tree).find(element => element.props.tradeId === 'trade-one')?.key).toBe('.$2');
  expect(text(tree)).not.toContain('Exit all');
  expect(harness.changed).toHaveBeenCalledTimes(2);
});

it('offers detail retry and aborts the read on unmount', async () => {
  harness.request.mockResolvedValueOnce(Response.json({ error: 'Could not load detail' }, { status: 503 }))
    .mockResolvedValueOnce(Response.json(detail));
  render(); await settle();
  expect(text(render())).toContain('Could not load detail');
  button(render(), 'Retry').props.onClick!(); render(); await settle();
  expect(text(render())).toContain('Synthetic detailed thesis');
  expect((harness.request.mock.calls[0][1].signal as AbortSignal).aborted).toBe(true);
  for (const slot of harness.slots) (slot as Effect)?.cleanup?.();
  expect((harness.request.mock.calls[1][1].signal as AbortSignal).aborted).toBe(true);
});

it('keeps exits and reductions usable with accounting-only legacy detail', async () => {
  harness.request.mockResolvedValue(Response.json({ ...summary, detailUnavailable: true }));
  render(); await settle();
  const tree = render();
  expect(text(tree)).toContain('Showing accounting fields only');
  expect(button(tree, 'Exit all').props.disabled).toBe(false);
  expect(button(tree, 'Fill').props.disabled).toBe(false);
  expect(button(tree, 'Save review').props.disabled).toBe(true);
  expect(button(tree, 'Save levels').props.disabled).toBe(true);
  expect(elements(tree).find(element => element.type === 'select' && element.props.value === 'REDUCE')).toBeDefined();
  expect(button(tree, 'Clear optional details')).toBeDefined();
});
