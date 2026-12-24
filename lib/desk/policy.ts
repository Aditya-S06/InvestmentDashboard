import type { DeskDepth } from './types';

// Public UI copy; parity with scripts/desk_policy.py is covered by tests.
export const DESK_POLICY: Record<DeskDepth, { minutes: number; toolRounds: number; budgetUsd: number; analystSeconds: number }> = {
  fast: { minutes: 5, toolRounds: 2, budgetUsd: .5, analystSeconds: 90 },
  standard: { minutes: 10, toolRounds: 5, budgetUsd: 1, analystSeconds: 180 },
  deep: { minutes: 15, toolRounds: 8, budgetUsd: 2, analystSeconds: 240 },
};
