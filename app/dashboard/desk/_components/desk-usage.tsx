import { memo } from 'react';
import { curateDeskUsage, curateRunSettings } from '@/lib/desk/report';
import { deskAgentLabel } from '@/lib/desk/presentation';

function attemptTime(row: Record<string, unknown>) {
  if (row.status === 'pending') return 'in progress';
  return typeof row.elapsed_ms === 'number' ? `${Math.round(row.elapsed_ms / 1000)}s` : 'time unknown';
}

function tokens(row: Record<string, unknown>, key: string) {
  return row.status !== 'pending' && typeof row[key] === 'number' ? String(row[key]) : 'unknown';
}

export const DeskUsage = memo(function DeskUsage({ state }: { state: unknown }) {
  const clean = state && typeof state === 'object' && !Array.isArray(state) ? state as Record<string, unknown> : null;
  const usage = curateDeskUsage(clean?.desk_usage);
  const settings = curateRunSettings(clean?.run_settings);
  if (!usage) return null;
  const attempts = usage.attempts as Record<string, unknown>[];
  const tools = usage.tools as Record<string, unknown>[];
  const spent = typeof usage.spent_usd === 'number' ? usage.spent_usd : 0;
  const reserved = typeof usage.reserved_usd === 'number' ? usage.reserved_usd : 0;
  return <details className="border-b border-border px-4 py-3 text-xs text-muted-foreground">
    <summary className="cursor-pointer">Usage: ${spent.toFixed(4)} reported · {attempts.length} model attempts
      {reserved > 0 ? ` · $${reserved.toFixed(4)} pending/unknown` : ''}</summary>
    <div className="mt-2 space-y-2">
      <p>Quick: {String(settings?.quick_think_llm ?? 'unknown')} · Deep: {String(settings?.deep_think_llm ?? 'unknown')}</p>
      <p>Admission budget: ${String(usage.budget_usd ?? 'unknown')} per ticker. Pending/unknown reservations are not confirmed charges.</p>
      {typeof usage.stop_reason === 'string' && <p>{usage.stop_reason}</p>}
      <ul className="max-h-48 space-y-1 overflow-auto">
        {attempts.map((row, i) => <li key={`llm-${i}`}>{deskAgentLabel(String(row.node))} · {String(row.tier)} · {String(row.status)} · {attemptTime(row)} · {tokens(row, 'input_tokens')} in / {tokens(row, 'output_tokens')} out</li>)}
        {tools.map((row, i) => <li key={`tool-${i}`}>{String(row.name)} · {String(row.status)} · {attemptTime(row)}{row.cached ? ' · reused' : ''}</li>)}
      </ul>
    </div>
  </details>;
});
