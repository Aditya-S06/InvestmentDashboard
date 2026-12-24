'use client';

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useSession } from 'next-auth/react';
import { toast } from 'sonner';
import { batchSymbols, QUOTE_REFRESH_MS, usableCards } from '@/lib/market/quotes';
import type { MacroData, TickerCardData } from '@/lib/types';
import { useWatchlist } from './watchlist-provider';

const GRID_STORAGE_KEY = 'market-intel-dashboard-grid';

interface QuotesContextValue {
  tickers: TickerCardData[];
  watchlistPrices: Record<string, TickerCardData>;
  macro: MacroData | null;
  loadingTickers: boolean;
  /** Last time every requested price arrived. Null until the first full success. */
  checkedAt: number | null;
  refreshing: boolean;
  refreshFailed: boolean;
  refreshQuotes: () => Promise<void>;
  addTicker: (symbol: string) => Promise<void>;
  removeTicker: (symbol: string) => void;
}

const QuotesContext = createContext<QuotesContextValue | null>(null);

export function useQuotes() {
  const ctx = useContext(QuotesContext);
  if (!ctx) throw new Error('useQuotes must be used within QuotesProvider');
  return ctx;
}

function readGridFromSession(): TickerCardData[] {
  if (typeof window === 'undefined') return [];
  try {
    const stored = sessionStorage.getItem(GRID_STORAGE_KEY);
    if (!stored) return [];
    const parsed = JSON.parse(stored);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeGridToSession(tickers: TickerCardData[]) {
  if (typeof window === 'undefined') return;
  try {
    const settled = tickers.filter((t) => !t.loading);
    if (settled.length === 0) {
      sessionStorage.removeItem(GRID_STORAGE_KEY);
    } else {
      sessionStorage.setItem(GRID_STORAGE_KEY, JSON.stringify(settled));
    }
  } catch {
    /* ignore quota errors */
  }
}

/** Mounted only on the home dashboard, which is the sole consumer of quotes and macro. */
export function QuotesProvider({ children }: { children: ReactNode }) {
  const { status } = useSession();
  const { watchlist } = useWatchlist();
  const [tickers, setTickers] = useState<TickerCardData[]>([]);
  const [watchlistPrices, setWatchlistPrices] = useState<Record<string, TickerCardData>>({});
  const [macro, setMacro] = useState<MacroData | null>(null);
  const [loadingTickers, setLoadingTickers] = useState(true);
  const gridHydrated = useRef(false);
  const pricesFetched = useRef<Set<string>>(new Set());
  const [checkedAt, setCheckedAt] = useState<number | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const inFlight = useRef(0);
  const lastAttempt = useRef(0);

  const fetchCards = useCallback(async (symbols: string[]): Promise<Record<string, TickerCardData>> => {
    if (symbols.length === 0) return {};
    try {
      const res = await fetch(`/api/market/cards?symbols=${symbols.join(',')}`, { cache: 'no-store' });
      if (!res.ok) return {};
      return usableCards((await res.json())?.cards);
    } catch {
      return {};
    }
  }, []);

  /** Loads prices for these symbols. A failure keeps the last price and its own timestamp. */
  const loadPrices = useCallback(async (symbols: string[]) => {
    if (symbols.length === 0) return;
    inFlight.current += 1;
    lastAttempt.current = Date.now();
    setRefreshing(true);
    let received = 0;
    // One batch at a time: each one is a Python process on the server.
    for (const batch of batchSymbols(symbols)) {
      const cards = await fetchCards(batch);
      received += Object.keys(cards).length;
      setWatchlistPrices((prev) => ({ ...prev, ...cards }));
      setTickers((prev) => prev.map((t) => cards[t.symbol] ?? t));
    }
    const complete = received >= new Set(symbols).size;
    if (complete) setCheckedAt(Date.now());
    setRefreshFailed(!complete);
    inFlight.current -= 1;
    setRefreshing(inFlight.current > 0);
  }, [fetchCards]);

  const refreshQuotes = useCallback(async () => {
    if (inFlight.current > 0) return;
    await loadPrices([...new Set([...watchlist.map((item) => item.ticker), ...tickers.map((t) => t.symbol)])]);
  }, [loadPrices, watchlist, tickers]);

  // Refresh while the tab is visible, and catch up when it becomes visible again.
  useEffect(() => {
    if (status !== 'authenticated') return;
    const refreshIfDue = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastAttempt.current >= QUOTE_REFRESH_MS) void refreshQuotes();
    };
    const interval = setInterval(refreshIfDue, 30_000);
    document.addEventListener('visibilitychange', refreshIfDue);
    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', refreshIfDue);
    };
  }, [status, refreshQuotes]);

  const fetchMacro = useCallback(async () => {
    try {
      const res = await fetch('/api/market/macro');
      if (res.ok) setMacro(await res.json());
    } catch {
      /* ignore */
    }
  }, []);

  // Hydrate grid from sessionStorage once per browser session
  useEffect(() => {
    if (status !== 'authenticated' || gridHydrated.current) return;
    gridHydrated.current = true;
    setTickers(readGridFromSession());
    setLoadingTickers(false);
  }, [status]);

  useEffect(() => {
    if (!gridHydrated.current) return;
    writeGridToSession(tickers);
  }, [tickers]);

  useEffect(() => {
    if (status !== 'authenticated') return;
    fetchMacro();
    const interval = setInterval(fetchMacro, 60000);
    return () => clearInterval(interval);
  }, [status, fetchMacro]);

  // Price every sidebar or restored grid symbol we have not requested yet
  useEffect(() => {
    const pending = [...watchlist.map((item) => item.ticker), ...tickers.map((t) => t.symbol)]
      .filter((symbol): symbol is string => !!symbol && !pricesFetched.current.has(symbol));
    if (pending.length === 0) return;
    pending.forEach((symbol) => pricesFetched.current.add(symbol));
    void loadPrices(pending);
  }, [watchlist, tickers, loadPrices]);

  const addTicker = useCallback(
    async (symbol: string) => {
      const upper = symbol.toUpperCase();
      const cached = watchlistPrices[upper];
      pricesFetched.current.add(upper);

      setTickers((prev) => {
        if (prev.some((t) => t.symbol === upper)) return prev;
        if (cached) return [...prev, cached];
        return [...prev, { symbol: upper, name: '', price: 0, change: null, changePercent: null, loading: true }];
      });

      if (cached) return;

      const cards = await fetchCards([upper]);
      const data = cards[upper];
      if (data) {
        setTickers((prev) => prev.map((t) => (t.symbol === upper ? data : t)));
        setWatchlistPrices((prev) => ({ ...prev, [upper]: data }));
      } else {
        setTickers((prev) => prev.filter((t) => t.symbol !== upper));
        pricesFetched.current.delete(upper);
        toast.error(`No price available for ${upper}`);
      }
    },
    [fetchCards, watchlistPrices],
  );

  const removeTicker = useCallback((symbol: string) => {
    setTickers((prev) => prev.filter((t) => t.symbol !== symbol));
  }, []);

  return (
    <QuotesContext.Provider
      value={{ tickers, watchlistPrices, macro, loadingTickers, checkedAt, refreshing, refreshFailed, refreshQuotes, addTicker, removeTicker }}
    >
      {children}
    </QuotesContext.Provider>
  );
}
