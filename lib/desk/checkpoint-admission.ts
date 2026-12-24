import 'server-only';

import { NextResponse } from 'next/server';
import { ProcessBusyError } from '@/lib/security/process-admission';

// Independent of weighted research-launch rate limits. Initial single-process
// limits; multiple Node workers require shared admission for a cluster ceiling.
export const CHECKPOINT_LIMITS = Object.freeze({ perUser: 1, total: 4, retryAfterSeconds: 3, timeoutMs: 60_000, shutdownGraceMs: 1_000 });

export class DeskCheckpointBusy extends Error {
  constructor(readonly status: 429 | 503) {
    super(status === 429 ? 'Checkpoint operation already active; retry shortly.' : 'Checkpoint service is busy; retry shortly.');
    this.name = 'DeskCheckpointBusy';
  }
}

type AdmissionState = { users: Set<string> };
const processState = globalThis as typeof globalThis & { __deskCheckpointAdmission?: AdmissionState };

export function acquireCheckpointSlot(userId: string): () => void {
  const state = processState.__deskCheckpointAdmission ??= { users: new Set() };
  if (state.users.has(userId)) throw new DeskCheckpointBusy(429);
  if (state.users.size >= CHECKPOINT_LIMITS.total) throw new DeskCheckpointBusy(503);
  state.users.add(userId);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    state.users.delete(userId);
  };
}

export function checkpointBusyResponse(error: unknown): NextResponse | null {
  if (!(error instanceof DeskCheckpointBusy) && !(error instanceof ProcessBusyError)) return null;
  return NextResponse.json({ error: error.message }, {
    status: error.status,
    headers: { 'Retry-After': String(CHECKPOINT_LIMITS.retryAfterSeconds), 'Cache-Control': 'no-store' },
  });
}
