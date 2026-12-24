'use client';

import { useEffect, useState } from 'react';
import { apiFetch } from '@/lib/http/api-fetch';

export interface FillHistoryItem {
  id: string;
  side: 'BUY' | 'SELL';
  type: 'ENTRY' | 'ADD' | 'REDUCE' | 'EXIT';
  qty: number;
  price: number;
  fee: number;
  filledAt: string;
}

export function useFillHistory(tradeId: string) {
  const [page, setPage] = useState({ tradeId, cursor: null as string | null });
  const cursor = page.tradeId === tradeId ? page.cursor : null;
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState({
    tradeId, cursor, attempt, items: [] as FillHistoryItem[], nextCursor: null as string | null,
    loading: true, error: null as string | null,
  });

  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ limit: '25' });
    if (cursor) query.set('cursor', cursor);
    void (async () => {
      try {
        const response = await apiFetch(`/api/paper/trades/${encodeURIComponent(tradeId)}/fills?${query}`, {
          cache: 'no-store', signal: controller.signal,
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data?.error || 'Could not load fill history.');
        if (!Array.isArray(data.items) || data.items.length > 25
          || (data.nextCursor !== null && typeof data.nextCursor !== 'string')) {
          throw new Error('Invalid fill history response.');
        }
        const items = data.items.map((item: FillHistoryItem) => ({
          ...item, qty: Number(item.qty), price: Number(item.price), fee: Number(item.fee),
        }));
        if (!controller.signal.aborted) {
          setState({ tradeId, cursor, attempt, items, nextCursor: data.nextCursor, loading: false, error: null });
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          setState({ tradeId, cursor, attempt, items: [], nextCursor: null, loading: false,
            error: error instanceof Error ? error.message : 'Could not load fill history.' });
        }
      }
    })();
    return () => controller.abort();
  }, [tradeId, cursor, attempt]);

  const active = state.tradeId === tradeId && state.cursor === cursor && state.attempt === attempt;
  return {
    items: active ? state.items : [], nextCursor: active ? state.nextCursor : null,
    loading: !active || state.loading, error: active ? state.error : null,
    isNewest: cursor === null,
    older: () => { if (active && !state.loading && state.nextCursor) setPage({ tradeId, cursor: state.nextCursor }); },
    newest: () => { setPage({ tradeId, cursor: null }); setAttempt(value => value + 1); },
    retry: () => setAttempt(value => value + 1),
  };
}
