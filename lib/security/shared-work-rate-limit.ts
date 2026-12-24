import { mkdirSync, openSync, closeSync, fstatSync, readFileSync, writeFileSync, renameSync, rmdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

type Bucket = { tokens: number; at: number };
export type RateState = { users: Record<string, Bucket>; shared: Bucket };
export type RatePolicy = { perMinute: number; sharedPerMinute: number };
export type RateDecision = { status: 429 | 503; seconds: number } | null;
const MAX_USERS = 4096;
const MAX_BYTES = 1024 * 1024;

export const rateUserKey = (userId: string) => createHash('sha256').update(userId).digest('hex');
export const newRateState = (policy: RatePolicy, now: number): RateState => ({ users: {}, shared: { tokens: policy.sharedPerMinute, at: now } });

/** The one token algorithm used by every backend. Only admission needs persistence:
 * a denial neither spends tokens nor extends a quota, so refill/pruning can be recomputed. */
export function consumeRateState(state: RateState, key: string, policy: RatePolicy, now: number): RateDecision {
  const expired: string[] = [];
  let activeUsers = 0;
  for (const id in state.users) {
    if (now - state.users[id].at >= 60000) expired.push(id);
    else activeUsers++;
  }
  const prior = state.users[key];
  const existing = prior && now - prior.at < 60000;
  const user = existing ? { ...prior } : { tokens: policy.perMinute, at: now };
  const shared = { ...state.shared };
  if (!existing && activeUsers >= MAX_USERS) return { status: 503, seconds: 60 };
  const refill = (bucket: Bucket, capacity: number) => {
    const at = Math.max(now, bucket.at); // Rollback must never mint tokens.
    bucket.tokens = Math.min(capacity, bucket.tokens + (at - bucket.at) * capacity / 60000);
    bucket.at = at;
  };
  refill(user, policy.perMinute);
  refill(shared, policy.sharedPerMinute);
  if (user.tokens < 1) return { status: 429, seconds: Math.max(1, Math.ceil((1-user.tokens)*60/policy.perMinute)) };
  if (shared.tokens < 1) return { status: 503, seconds: Math.max(1, Math.ceil((1-shared.tokens)*60/policy.sharedPerMinute)) };
  for (const id of expired) delete state.users[id];
  user.tokens--; shared.tokens--; state.users[key] = user; state.shared = shared;
  return null;
}

/** Atomic across cooperating workers on one strongly consistent persistent filesystem. */
export function consumeSharedWorkRateLimit(directory: string, scope: string, userId: string, policy: RatePolicy, now = Date.now()): RateDecision {
  if (!/^[a-zA-Z]+$/.test(scope)) return { status: 503, seconds: 3 };
  const lock = path.join(directory, scope + '.lock');
  const target = path.join(directory, scope + '.json');
  let acquired = false;
  let temporary: string | undefined;
  try {
    mkdirSync(directory, { recursive: true });
    mkdirSync(lock);
    acquired = true;
    let state: RateState;
    let fd: number | undefined;
    try {
      fd = openSync(target, 'r');
      if (fstatSync(fd).size > MAX_BYTES) throw new Error('Invalid rate state');
      state = JSON.parse(readFileSync(fd, 'utf8')) as RateState;
    } catch (error) {
      if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error;
      state = newRateState(policy, now);
    } finally { if (fd !== undefined) closeSync(fd); }
    const valid = (bucket: Bucket, capacity: number) => bucket && Number.isFinite(bucket.tokens) && bucket.tokens >= 0 && bucket.tokens <= capacity && Number.isFinite(bucket.at) && bucket.at >= 0;
    if (!state || !state.users || typeof state.users !== 'object' || Array.isArray(state.users) || !valid(state.shared, policy.sharedPerMinute)) throw new Error('Invalid rate state');
    const users = Object.entries(state.users);
    if (users.length > MAX_USERS) throw new Error('Invalid rate state');
    for (const [key, bucket] of users) {
      if (!/^[a-f0-9]{64}$/.test(key) || !valid(bucket, policy.perMinute)) throw new Error('Invalid rate state');
    }
    const decision = consumeRateState(state, rateUserKey(userId), policy, now);
    if (decision) return decision; // Avoid serialization and atomic replacement on denied traffic.
    const serialized = JSON.stringify(state);
    if (Buffer.byteLength(serialized) > MAX_BYTES) throw new Error('Invalid rate state');
    temporary = path.join(directory, scope + '.' + randomUUID() + '.tmp');
    writeFileSync(temporary, serialized, { flag: 'wx', mode: 0o600 });
    renameSync(temporary, target);
    temporary = undefined;
    return decision;
  } catch { return { status: 503, seconds: 3 }; }
  finally {
    if (temporary) { try { unlinkSync(temporary); } catch {} }
    if (acquired) { try { rmdirSync(lock); } catch {} }
  }
}
