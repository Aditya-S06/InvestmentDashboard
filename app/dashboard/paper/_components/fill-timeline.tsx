'use client';

import { useFillHistory } from '@/lib/paper/use-fill-history';

export function FillTimeline({ tradeId }: { tradeId: string }) {
  const history = useFillHistory(tradeId);
  return (
    <section className="rounded-lg border border-border p-4">
      <h3 className="mb-1 text-sm font-semibold">Fill timeline</h3>
      <p className="mb-3 text-xs text-muted-foreground">Newest first, up to 25 fills per page.</p>
      {history.loading ? <p role="status" className="text-xs text-muted-foreground">Loading fills...</p>
        : history.error ? <div role="alert" className="text-xs text-destructive">
          {history.error} <button onClick={history.retry} className="underline">Retry</button>
        </div>
          : history.items.length === 0 ? <p className="text-xs text-muted-foreground">No fills on this page.</p>
            : <div className="space-y-2">{history.items.map(fill => (
              <div key={fill.id} className="flex items-center justify-between rounded-md bg-secondary/30 px-3 py-2 text-xs">
                <span><span className={fill.side === 'BUY' ? 'text-[#00c853]' : 'text-[#ff1744]'}>{fill.side}</span> {fill.qty} · {fill.type}</span>
                <span className="font-mono">${fill.price.toFixed(2)} · {new Date(fill.filledAt).toLocaleString()}</span>
              </div>
            ))}</div>}
      <div className="mt-3 flex gap-2">
        <button onClick={history.newest} disabled={history.loading} className="rounded-md border border-border px-3 py-2 text-xs disabled:opacity-50">Newest fills</button>
        <button onClick={history.older} disabled={history.loading || !history.nextCursor} className="rounded-md border border-border px-3 py-2 text-xs disabled:opacity-50">Older fills</button>
      </div>
    </section>
  );
}
