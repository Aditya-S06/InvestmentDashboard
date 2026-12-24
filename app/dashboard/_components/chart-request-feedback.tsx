'use client';

import type { useHistoricalChart } from '@/lib/market/use-historical-chart';

export function ChartRequestFeedback({ request }: { request: ReturnType<typeof useHistoricalChart> }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 text-sm text-muted-foreground" role="status">
      <p>{request.loading ? 'Loading chart…' : request.error}</p>
      {!request.loading && request.error && (
        <button type="button" onClick={request.retry} disabled={request.coolingDown}
          className="rounded border border-border px-3 py-1.5 disabled:opacity-50">
          {request.coolingDown ? 'Please wait…' : 'Retry chart'}
        </button>
      )}
    </div>
  );
}
