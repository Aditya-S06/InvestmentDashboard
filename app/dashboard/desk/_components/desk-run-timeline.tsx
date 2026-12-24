'use client';

import { memo } from 'react';
import { Check, Circle, Loader2, Pause } from 'lucide-react';
import { DESK_ANALYSTS, type DeskAnalyst, type DeskRunStatus } from '@/lib/desk/types';
import { DESK_PHASES, deskAgentLabel } from '@/lib/desk/presentation';

export type DeskAgentStatus = 'idle' | 'running' | 'done';
export type DeskRunTimelineProps = {
  analysts: DeskAnalyst[];
  phase: string | null;
  agentStatus: Record<string, DeskAgentStatus>;
  debateRound: number | null;
  debateSide: string | null;
  runStatus: DeskRunStatus;
};

export const DeskRunTimeline = memo(function DeskRunTimeline({ analysts, phase, agentStatus, debateRound, debateSide, runStatus }: DeskRunTimelineProps) {
  const current = DESK_PHASES.findIndex(item => item.id === phase);
  const finished = runStatus === 'completed' || runStatus === 'review';
  const stopped = runStatus === 'failed' || runStatus === 'cancelled';
  const active = DESK_PHASES[current];
  const title = finished ? (runStatus === 'review' ? 'Research finished · review needed' : 'Research finished')
    : stopped ? 'Research stopped' : active ? active.label : runStatus === 'queued' ? 'Waiting to start' : 'Preparing research';
  const description = finished ? 'Explore each agent’s reasoning and the final signal in the report below.'
    : stopped ? 'The run ended before all work was confirmed. Completed ticker reports remain available below.'
      : active?.description ?? 'Loading the research workflow. The first agent update will appear when work begins.';

  return <section className="overflow-hidden rounded-xl border border-border bg-card" aria-label="Research progress">
    <header className="border-b border-border bg-secondary/30 px-5 py-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold" role="status">{title}</h2>
        <span className="text-xs text-muted-foreground">{finished ? '6 stages finished' : current >= 0 ? `Stage ${current + 1} of 6` : '6 research stages'}</span>
      </div>
      <p className="mt-1.5 max-w-3xl text-xs leading-5 text-muted-foreground">{description}</p>
    </header>
    <ol className="grid gap-x-6 gap-y-4 p-5 sm:grid-cols-2 xl:grid-cols-3">
      {DESK_PHASES.map((item, index) => {
        const done = finished || (current >= 0 && index < current);
        const working = !finished && !stopped && index === current;
        const interrupted = stopped && index === current;
        const label = done ? 'Finished' : interrupted ? 'Stopped' : working ? 'Working' : 'Waiting';
        const Icon = done ? Check : interrupted ? Pause : working ? Loader2 : Circle;
        const agents = item.id === 'analysts' ? [...DESK_ANALYSTS.filter(a => analysts.includes(a)), 'memory']
          : item.id === 'debate' ? ['bull', 'bear'] : item.id === 'risk' ? ['risky', 'safe', 'neutral'] : [item.id];
        return <li key={item.id} aria-current={working ? 'step' : undefined}>
          <div className="flex items-center gap-2">
            <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full ${working ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400' : interrupted ? 'bg-amber-500/10 text-amber-600 dark:text-amber-400' : 'bg-secondary text-muted-foreground'}`}>
              <Icon aria-hidden="true" className={`h-3.5 w-3.5 ${working ? 'motion-safe:animate-spin' : ''}`} />
            </span>
            <span className="text-xs font-medium">{item.label}{interrupted ? ` · ${runStatus}` : ''}</span>
            <span className="ml-auto text-[10px] text-muted-foreground">{label}</span>
          </div>
          <div className="mt-2 flex flex-wrap gap-1.5 pl-8">
            {agents.map(agent => {
              const state = agentStatus[agent] ?? 'idle';
              const agentLabel = state === 'done' ? 'Done' : state === 'running' ? stopped ? 'Stopped' : finished ? 'Ended' : 'Working' : done ? 'Stage finished' : 'Waiting';
              return <span key={agent} className={`rounded-md border px-2 py-1 text-[10px] ${state === 'running' && !stopped && !finished ? 'border-emerald-500/30 bg-emerald-500/5 text-emerald-700 dark:text-emerald-400' : 'border-border text-muted-foreground'}`}>
                {deskAgentLabel(agent)} · {agentLabel}
              </span>;
            })}
            {item.id === 'debate' && debateRound != null && <span className="w-full text-[10px] text-muted-foreground">Round {debateRound}{debateSide ? ` · ${deskAgentLabel(debateSide)}` : ''}</span>}
          </div>
        </li>;
      })}
    </ol>
  </section>;
});
