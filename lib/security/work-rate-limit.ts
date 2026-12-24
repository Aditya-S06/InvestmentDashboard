import 'server-only';
import { NextResponse } from 'next/server';
import path from 'node:path';
import { consumeSharedWorkRateLimit, consumeRateState, newRateState, rateUserKey, type RateState, type RatePolicy, type RateDecision } from './shared-work-rate-limit';

// Deployment policies. All workers must share the persistent rate-limit directory.
// Keys never contain symbols, run IDs or other attacker-chosen labels.
export const WORK_RATE_LIMITS = Object.freeze({
  review: { perMinute: 12, sharedPerMinute: 240 },
  checkpoint: { perMinute: 20, sharedPerMinute: 200 },
  chart: { perMinute: 30, sharedPerMinute: 300 },
  marketRead: { perMinute: 120, sharedPerMinute: 1200 },
  paperWrite: { perMinute: 30, sharedPerMinute: 300 },
  paperRead: { perMinute: 120, sharedPerMinute: 1200 },
  paperExport: { perMinute: 2, sharedPerMinute: 20 },
  deskReport: { perMinute: 60, sharedPerMinute: 600 },
  deskSummary: { perMinute: 240, sharedPerMinute: 2400 },
});
export type WorkRateScope = keyof typeof WORK_RATE_LIMITS;
export interface WorkRateBackend {
  consume(scope: WorkRateScope, userId: string, policy: RatePolicy): RateDecision;
  reset?(): void;
}

export function createMemoryWorkRateBackend(clock = () => performance.now()): WorkRateBackend {
  const states = new Map<WorkRateScope, RateState>();
  return {
    consume(scope, userId, policy) {
      const now = clock();
      const state = states.get(scope) ?? newRateState(policy, now);
      const result = consumeRateState(state, rateUserKey(userId), policy, now);
      if (!result) states.set(scope, state);
      return result;
    },
    reset() { states.clear(); },
  };
}

export function createFilesystemWorkRateBackend(directory: string, clock = () => Date.now()): WorkRateBackend {
  return { consume: (scope, userId, policy) => consumeSharedWorkRateLimit(directory, scope, userId, policy, clock()) };
}

// Test configuration explicitly supplies a backend. VITEST never changes the
// production algorithm or implicitly chooses a less representative limiter.
const runtime = globalThis as typeof globalThis & { oracleWorkRateBackend?: WorkRateBackend };

/** Call after authentication, before costly reads/spawns. No queues or timers. */
export function workRateLimit(userId: string, scope: WorkRateScope): NextResponse | null {
  const backend = runtime.oracleWorkRateBackend ?? createFilesystemWorkRateBackend(
    process.env.ORACLE_WORK_RATE_LIMIT_DIR || path.join(process.cwd(), '.data', 'work-rate-limits'));
  const decision = backend.consume(scope, userId, WORK_RATE_LIMITS[scope]);
  return decision ? NextResponse.json({ error: 'Request capacity is busy. Retry shortly.' }, {
    status: decision.status, headers: { 'Retry-After': String(decision.seconds), 'Cache-Control': 'no-store' },
  }) : null;
}

export function setWorkRateBackendForTests(backend: WorkRateBackend): () => void {
  if (process.env.VITEST !== 'true') throw new Error('Test-only backend injection');
  const previous = runtime.oracleWorkRateBackend;
  runtime.oracleWorkRateBackend = backend;
  return () => { runtime.oracleWorkRateBackend = previous; };
}

export function resetWorkRateLimitsForTests() {
  if (process.env.VITEST !== 'true' || !runtime.oracleWorkRateBackend?.reset) throw new Error('Test backend reset unavailable');
  runtime.oracleWorkRateBackend.reset();
}
