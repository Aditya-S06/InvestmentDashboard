'use client';

import { useEffect, useState } from 'react';

export interface HistoricalBar {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export class ChartRequestError extends Error {
  constructor(message: string, readonly retryAfterMs = 0) { super(message); }
}

export async function fetchHistoricalChart(symbol: string, period: string, signal: AbortSignal): Promise<HistoricalBar[]> {
  const response = await fetch(`/api/market/historical?${new URLSearchParams({ symbol, period })}`, {
    cache: 'no-store', signal,
  });
  if (response.status === 429 || response.status === 503) {
    const seconds = Number(response.headers.get('Retry-After'));
    const retryAfterMs = Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 60) * 1000 : 3000;
    throw new ChartRequestError('Chart data is busy. Please wait a moment, then retry.', retryAfterMs);
  }
  if (!response.ok) {
    const failure = await response.json().catch(() => null);
    if (failure?.code === 'HISTORICAL_BAR_LIMIT') {
      throw new ChartRequestError('Chart data exceeds the supported limit. Choose a shorter period.');
    }
    throw new ChartRequestError('Could not load chart data. Please retry.');
  }
  const data = await response.json();
  if (!Array.isArray(data)) throw new ChartRequestError('Could not load chart data. Please retry.');
  return data;
}

type ChartResult = {
  symbol: string;
  period: string;
  attempt: number;
  data: HistoricalBar[];
  error: string | null;
  coolingDown: boolean;
};
const EMPTY_BARS: HistoricalBar[] = [];

export function useHistoricalChart(symbol: string | null, period: string) {
  const [result, setResult] = useState<ChartResult | null>(null);
  const [attempt, setAttempt] = useState(0);
  // A previous symbol/period's result must never appear under the current label.
  const current = result?.symbol === symbol && result.period === period && result.attempt === attempt ? result : null;
  const loading = !!symbol && !current;
  const coolingDown = current?.coolingDown ?? false;

  useEffect(() => {
    const controller = new AbortController();
    let cooldownTimer: ReturnType<typeof setTimeout> | undefined;
    if (symbol) {
      void fetchHistoricalChart(symbol, period, controller.signal).then((bars) => {
        if (!controller.signal.aborted) setResult({ symbol, period, attempt, data: bars, error: null, coolingDown: false });
      }).catch((failure: unknown) => {
        if (controller.signal.aborted) return;
        const retryAfterMs = failure instanceof ChartRequestError ? failure.retryAfterMs : 0;
        setResult({ symbol, period, attempt, data: EMPTY_BARS,
          error: failure instanceof ChartRequestError ? failure.message : 'Could not load chart data. Please retry.',
          coolingDown: retryAfterMs > 0,
        });
        if (retryAfterMs > 0) {
          // This only enables manual retry; it never sends another request.
          cooldownTimer = setTimeout(() => {
            if (!controller.signal.aborted) setResult(previous => previous ? { ...previous, coolingDown: false } : previous);
          }, retryAfterMs);
        }
      });
    }
    return () => {
      controller.abort();
      clearTimeout(cooldownTimer);
    };
  }, [symbol, period, attempt]);

  return { data: current?.data ?? EMPTY_BARS, loading, error: current?.error ?? null, coolingDown, retry: () => {
    if (!loading && !coolingDown) setAttempt((value) => value + 1);
  } };
}
