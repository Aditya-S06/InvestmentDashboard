'use client';

import { useState } from 'react';
import { Star, TrendingUp, TrendingDown, Bookmark, ChevronDown, ChevronRight, GripVertical, RefreshCw } from 'lucide-react';
import type { TickerCardData, WatchlistItem } from '@/lib/types';
import { formatAsOf } from '@/lib/market/quotes';
import { groupWatchlistBySector } from '@/lib/watchlist-sectors';
import { useTradeTicketOptional } from './trade-ticket-provider';

const DRAG_MIME = 'application/x-market-intel-ticker';

interface WatchlistSidebarProps {
  watchlist: WatchlistItem[];
  prices: Record<string, TickerCardData>;
  freshness: { checkedAt: number | null; refreshing: boolean; failed: boolean; onRefresh: () => void };
  loading?: boolean;
  onSelectTicker: (symbol: string) => void;
  onRemove: (symbol: string) => void;
}

function WatchlistRow({
  item,
  data,
  onSelectTicker,
  onRemove,
}: {
  item: WatchlistItem;
  data?: TickerCardData;
  onSelectTicker: (symbol: string) => void;
  onRemove: (symbol: string) => void;
}) {
  const isPositive = (data?.change ?? 0) >= 0;
  const asOf = formatAsOf(data?.asOf);
  const trade = useTradeTicketOptional();

  const handleDragStart = (e: React.DragEvent) => {
    e.dataTransfer.setData(DRAG_MIME, item.ticker);
    e.dataTransfer.setData('text/plain', item.ticker);
    e.dataTransfer.effectAllowed = 'copy';
  };

  return (
    <div
      draggable
      onDragStart={handleDragStart}
      className="flex items-center justify-between px-4 py-2 hover:bg-secondary/50 cursor-grab active:cursor-grabbing border-b border-border/20 transition-colors"
      onClick={() => onSelectTicker?.(item?.ticker)}
    >
      <div className="flex items-center gap-1.5 flex-1 min-w-0">
        <GripVertical className="w-3 h-3 text-muted-foreground/40 shrink-0" />
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-1.5">
            <span className="font-mono font-semibold text-xs text-[#00c853]">{item?.ticker}</span>
            <button
              onClick={(e) => {
                e.stopPropagation();
                onRemove?.(item?.ticker);
              }}
              className="p-0.5"
            >
              <Star className="w-3 h-3 fill-[#ffa726] text-[#ffa726]" />
            </button>
            {trade && (
              <button
                type="button"
                className="rounded border border-border px-1 py-0.5 text-[9px] text-muted-foreground hover:text-foreground"
                onClick={(e) => {
                  e.stopPropagation();
                  trade.openTradeTicket({
                    symbol: item.ticker,
                    side: 'BUY',
                    source: 'watchlist',
                    lastPrice: data?.price,
                  });
                }}
              >
                Trade
              </button>
            )}
          </div>
          {data?.name && <p className="text-[9px] text-muted-foreground truncate">{data.name}</p>}
        </div>
      </div>
      <div className="text-right shrink-0 ml-2" title={data ? (asOf ? `Quote as of ${asOf}` : 'Quote time unavailable') : undefined}>
        <p className="font-mono text-xs font-medium">{data?.price ? `$${data.price.toFixed(2)}` : '—'}</p>
        {data?.changePercent != null && (
          <p
            className={`font-mono text-[10px] flex items-center gap-0.5 justify-end ${isPositive ? 'text-[#00c853]' : 'text-[#ff1744]'}`}
          >
            {isPositive ? <TrendingUp className="w-2.5 h-2.5" /> : <TrendingDown className="w-2.5 h-2.5" />}
            {isPositive ? '+' : ''}
            {data.changePercent.toFixed(2)}%
          </p>
        )}
        {asOf && <p className="text-[9px] text-muted-foreground">{asOf}</p>}
      </div>
    </div>
  );
}

export function WatchlistSidebar({ watchlist, prices, freshness, loading, onSelectTicker, onRemove }: WatchlistSidebarProps) {
  const sectors = groupWatchlistBySector(watchlist ?? []);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});

  const toggleSector = (sector: string) => {
    setCollapsed((prev) => ({ ...prev, [sector]: !prev[sector] }));
  };

  return (
    <div className="h-full flex flex-col">
      <div className="px-4 py-3 border-b border-border flex items-center gap-2">
        <Bookmark className="w-4 h-4 text-[#ffa726]" />
        <h3 className="text-sm font-display font-semibold">Watchlist</h3>
        <span className="text-[10px] text-muted-foreground ml-auto font-mono">
          {watchlist?.length ?? 0} · {sectors.length} sectors
        </span>
      </div>

      {(watchlist?.length ?? 0) > 0 && (
        <div className="flex items-center justify-between gap-2 border-b border-border/40 px-4 py-1.5 text-[10px]">
          <span role="status" className={freshness.failed ? 'text-[#ffa726]' : 'text-muted-foreground'}>
            {freshness.refreshing ? 'Updating prices…'
              : freshness.failed ? 'Some prices could not be updated. Check the time on each one.'
                : freshness.checkedAt ? `Checked ${formatAsOf(freshness.checkedAt)} · Yahoo, may be delayed` : 'Prices not loaded yet'}
          </span>
          <button
            type="button"
            onClick={freshness.onRefresh}
            disabled={freshness.refreshing}
            aria-label="Refresh prices"
            title="Refresh prices"
            className="rounded p-1 text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-50"
          >
            <RefreshCw className={`h-3 w-3 ${freshness.refreshing ? 'animate-spin' : ''}`} />
          </button>
        </div>
      )}

      <div className="flex-1 overflow-y-auto">
        {loading && (watchlist?.length ?? 0) === 0 ? (
          <div className="flex flex-col items-center justify-center h-40 px-4 gap-2">
            <Star className="w-8 h-8 text-muted-foreground/30 animate-pulse" />
            <p className="text-xs text-muted-foreground text-center">Loading watchlist…</p>
          </div>
        ) : (watchlist?.length ?? 0) === 0 ? (
          <div className="flex flex-col items-center justify-center h-40 px-4 gap-2">
            <Star className="w-8 h-8 text-muted-foreground/30" />
            <p className="text-xs text-muted-foreground text-center">
              No watchlist tickers yet. Star a stock from search or insights to add it.
            </p>
          </div>
        ) : (
          sectors.map(({ sector, items }) => {
            const isCollapsed = collapsed[sector];
            return (
              <div key={sector} className="border-b border-border/40">
                <button
                  type="button"
                  onClick={() => toggleSector(sector)}
                  className="w-full flex items-start gap-2 px-3 py-2.5 bg-secondary/30 hover:bg-secondary/50 text-left transition-colors"
                >
                  {isCollapsed ? (
                    <ChevronRight className="w-3.5 h-3.5 mt-0.5 shrink-0 text-muted-foreground" />
                  ) : (
                    <ChevronDown className="w-3.5 h-3.5 mt-0.5 shrink-0 text-[#60B5FF]" />
                  )}
                  <div className="flex-1 min-w-0">
                    <p className="text-[10px] font-semibold text-[#60B5FF] leading-snug">{sector}</p>
                    <p className="text-[9px] text-muted-foreground font-mono mt-0.5">{items.length} tickers</p>
                  </div>
                </button>
                {!isCollapsed &&
                  items.map((item) => (
                    <WatchlistRow
                      key={item.id}
                      item={item}
                      data={prices?.[item.ticker]}
                      onSelectTicker={onSelectTicker}
                      onRemove={onRemove}
                    />
                  ))}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

export { DRAG_MIME };
