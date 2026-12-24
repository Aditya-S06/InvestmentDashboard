import 'server-only';
import fs from 'fs';

// Initial display budgets, not producer token limits. Original files are retained.
export const LEGACY_REPORT_LIMITS = Object.freeze({ fileBytes: 4 * 1024 * 1024, runBytes: 12 * 1024 * 1024 });
export const LEGACY_REPORT_TOO_LARGE = Symbol('legacy-report-too-large');
export type LegacyReadBudget = { remaining: number };

/** Caller must validate owner/path/symlinks. A growing file cannot bypass the cap. */
export function readLegacyJson(file: string, budget: LegacyReadBudget): unknown {
  const limit = Math.min(LEGACY_REPORT_LIMITS.fileBytes, budget.remaining);
  if (limit <= 0) return LEGACY_REPORT_TOO_LARGE;
  const fd = fs.openSync(file, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    if (stat.size > limit) return LEGACY_REPORT_TOO_LARGE;
    const chunks: Buffer[] = [];
    let used = 0;
    while (used <= limit) {
      // One extra byte distinguishes an exact-boundary file from an oversized one.
      const chunk = Buffer.alloc(Math.min(64 * 1024, limit + 1 - used));
      const count = fs.readSync(fd, chunk, 0, chunk.length, null);
      budget.remaining = Math.max(0, budget.remaining - count);
      if (!count) return JSON.parse(Buffer.concat(chunks, used).toString('utf8'));
      used += count;
      if (used > limit) return LEGACY_REPORT_TOO_LARGE;
      chunks.push(chunk.subarray(0, count));
    }
    return LEGACY_REPORT_TOO_LARGE;
  } finally { fs.closeSync(fd); }
}
