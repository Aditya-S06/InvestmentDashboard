import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({ slots: [] as unknown[], index: 0, effects: [] as (() => void)[], request: vi.fn() }));
type Effect = { deps: unknown[]; cleanup?: () => void };
vi.mock('react', () => ({
  useState: <Value>(initial: Value | (() => Value)) => {
    const index = harness.index++;
    if (!(index in harness.slots)) harness.slots[index] = typeof initial === 'function' ? (initial as () => Value)() : initial;
    return [harness.slots[index], (next: Value | ((value: Value) => Value)) => {
      harness.slots[index] = typeof next === 'function' ? (next as (value: Value) => Value)(harness.slots[index] as Value) : next;
    }];
  },
  useEffect: (effect: () => void | (() => void), deps: unknown[]) => {
    const index = harness.index++;
    const previous = harness.slots[index] as Effect | undefined;
    if (!previous || deps.some((value, offset) => value !== previous.deps[offset])) {
      harness.effects.push(() => {
        previous?.cleanup?.();
        harness.slots[index] = { deps, cleanup: effect() };
      });
    }
  },
}));
vi.mock('@/lib/http/api-fetch', () => ({ apiFetch: harness.request }));
import { useFillHistory } from './use-fill-history';

function RenderHistory(tradeId = 'trade-one') {
  return useFillHistory(tradeId);
}
function render(tradeId = 'trade-one') {
  harness.index = 0;
  const result = RenderHistory(tradeId);
  harness.effects.splice(0).forEach(effect => effect());
  return result;
}
const settle = () => new Promise(resolve => setImmediate(resolve));
const fill = (id: string) => ({ id, side: 'BUY', type: 'ADD', qty: '0.1', price: '123.45', fee: '0', filledAt: '2026-10-01T12:00:00Z' });
const page = (id: string, nextCursor: string | null = null) => Response.json({ items: [fill(id)], nextCursor });
beforeEach(() => { harness.slots = []; harness.index = 0; harness.effects = []; harness.request.mockReset(); });
afterEach(() => { for (const slot of harness.slots) (slot as Effect)?.cleanup?.(); });

it('loads one bounded page, replaces it for older history, and reloads newest without accumulation', async () => {
  harness.request.mockResolvedValueOnce(page('new-fill', 'new-fill')).mockResolvedValueOnce(page('old-fill')).mockResolvedValueOnce(page('latest-fill'));
  expect(render().loading).toBe(true);
  await settle();
  let history = render();
  expect(history.items).toMatchObject([{ id: 'new-fill', qty: 0.1, price: 123.45 }]);
  expect(harness.request.mock.calls[0][0]).toBe('/api/paper/trades/trade-one/fills?limit=25');
  history.older();
  expect(render().items).toEqual([]);
  await settle();
  history = render();
  expect(history.items.map(item => item.id)).toEqual(['old-fill']);
  expect(history.nextCursor).toBeNull();
  expect(harness.request.mock.calls[1][0]).toContain('cursor=new-fill');
  history.newest(); render(); await settle();
  expect(render().items.map(item => item.id)).toEqual(['latest-fill']);
  expect(harness.request.mock.calls[2][0]).not.toContain('cursor=');
});

it('shows errors and retries only when requested', async () => {
  harness.request.mockResolvedValueOnce(Response.json({ error: 'Temporarily unavailable' }, { status: 503 })).mockResolvedValueOnce(page('recovered-fill'));
  render(); await settle();
  const history = render();
  expect(history.error).toBe('Temporarily unavailable');
  expect(history.items).toEqual([]);
  expect(harness.request).toHaveBeenCalledTimes(1);
  history.retry(); render(); await settle();
  expect(render().items[0].id).toBe('recovered-fill');
});

it('aborts previous reads and ignores their late results after selecting another trade', async () => {
  let resolveFirst!: (response: Response) => void;
  harness.request.mockImplementationOnce(() => new Promise<Response>(resolve => { resolveFirst = resolve; }))
    .mockResolvedValueOnce(page('second-trade-fill'));
  render('first-trade');
  const firstSignal = harness.request.mock.calls[0][1].signal as AbortSignal;
  expect(render('second-trade').items).toEqual([]);
  expect(firstSignal.aborted).toBe(true);
  await settle();
  resolveFirst(page('stale-fill')); await settle();
  expect(render('second-trade').items.map(item => item.id)).toEqual(['second-trade-fill']);
  expect(harness.request.mock.calls[1][0]).toContain('/second-trade/');
});

it('rejects an oversized response rather than retaining an unbounded page', async () => {
  harness.request.mockResolvedValue(Response.json({ items: Array.from({ length: 26 }, (_, index) => fill(String(index))), nextCursor: null }));
  render(); await settle();
  expect(render()).toMatchObject({ items: [], loading: false, error: 'Invalid fill history response.' });
});

it('can recover from a deleted cursor by restarting at newest', async () => {
  harness.request.mockResolvedValueOnce(page('first-fill', 'first-fill'))
    .mockResolvedValueOnce(Response.json({ error: 'Invalid fill cursor' }, { status: 400 }))
    .mockResolvedValueOnce(page('refreshed-fill'));
  render(); await settle(); render().older(); render(); await settle();
  expect(render().error).toBe('Invalid fill cursor');
  render().newest(); render(); await settle();
  expect(render().items[0].id).toBe('refreshed-fill');
});
