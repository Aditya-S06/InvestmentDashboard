import 'server-only';

// Initial budgets for one Node process; not a distributed connection ceiling.
export const DESK_STREAM_LIMITS = Object.freeze({ perRun: 2, perUser: 4, total: 16, lifetimeMs: 300_000, retryAfterSeconds: 3 });

export class DeskStreamBusy extends Error {
  constructor(readonly status: 429 | 503) {
    super(status === 429 ? 'Too many active Desk streams. Retry shortly.' : 'Desk streams are busy. Retry shortly.');
    this.name = 'DeskStreamBusy';
  }
}

type State = { total: number; users: Map<string, number>; runs: Map<string, number> };
const processState = globalThis as typeof globalThis & { __deskStreamAdmission?: State };

export function acquireDeskStream(userId: string, runId: string): () => void {
  const state = processState.__deskStreamAdmission ??= { total: 0, users: new Map(), runs: new Map() };
  const key = JSON.stringify([userId, runId]);
  const userCount = state.users.get(userId) ?? 0;
  const runCount = state.runs.get(key) ?? 0;
  if (userCount >= DESK_STREAM_LIMITS.perUser || runCount >= DESK_STREAM_LIMITS.perRun) throw new DeskStreamBusy(429);
  if (state.total >= DESK_STREAM_LIMITS.total) throw new DeskStreamBusy(503);
  state.total++;
  state.users.set(userId, userCount + 1);
  state.runs.set(key, runCount + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    state.total--;
    for (const [map, id] of [[state.users, userId], [state.runs, key]] as const) {
      const remaining = (map.get(id) ?? 1) - 1;
      if (remaining === 0) map.delete(id); else map.set(id, remaining);
    }
  };
}
