import 'server-only';

// Initial single-process policy for interactive chart requests. No waiting queue.
// Multiple Node workers each have their own budget; this is not a cluster limit.
export const HISTORICAL_CHART_LIMITS = Object.freeze({ perUser: 2, total: 4, retryAfterSeconds: 3 });

export class HistoricalChartBusyError extends Error {
  constructor(readonly status: 429 | 503) {
    super(status === 429 ? 'Too many active chart requests. Try again shortly.' : 'Chart data is busy. Try again shortly.');
    this.name = 'HistoricalChartBusyError';
  }
}

type AdmissionState = { active: number; users: Map<string, number> };
// Keep one budget across server module reloads in the same Node process.
const processState = globalThis as typeof globalThis & { __historicalChartAdmission?: AdmissionState };

export function acquireHistoricalChartSlot(userId: string): () => void {
  const state = processState.__historicalChartAdmission ??= { active: 0, users: new Map() };
  const activeForUser = state.users.get(userId) ?? 0;
  if (activeForUser >= HISTORICAL_CHART_LIMITS.perUser) throw new HistoricalChartBusyError(429);
  if (state.active >= HISTORICAL_CHART_LIMITS.total) throw new HistoricalChartBusyError(503);

  state.active++;
  state.users.set(userId, activeForUser + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    state.active--;
    const remaining = (state.users.get(userId) ?? 1) - 1;
    if (remaining === 0) state.users.delete(userId);
    else state.users.set(userId, remaining);
  };
}
