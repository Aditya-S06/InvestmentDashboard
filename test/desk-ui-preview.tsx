// Synthetic UI fixture. Bundle with esbuild; serve only its isolated output
// directory. No app startup, APIs, credentials, or paid research calls.
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { DeskRunTimeline } from '../app/dashboard/desk/_components/desk-run-timeline';
import { DeskMemoPane } from '../app/dashboard/desk/_components/desk-memo-pane';
import { DeskEventLog } from '../app/dashboard/desk/_components/desk-event-log';
import { DeskUsage } from '../app/dashboard/desk/_components/desk-usage';

const memos = {
  market: '## Market structure\n\n**Momentum is improving**, while the longer-term trend remains mixed.\n\n- Volume supports the recent move.\n- A break below support would weaken the thesis.\n\n| Indicator | Observation |\n| --- | --- |\n| Momentum | Improving |\n| Volume | Above recent average |\n\n> Evidence is illustrative; this is a synthetic UI fixture.\n\n### Sources\n[Example source](https://example.com)\n\n```\nSignal: REVIEW\n```',
  news: '## News context\n\n**Catalysts** need confirmation.\n\n1. Compare guidance with consensus.\n2. Check the next earnings date.\n\nNo live market data is used in this fixture.',
};
function Preview() {
  const [failed, setFailed] = useState(false);
  const [lines, setLines] = useState(Array.from({ length: 50 }, (_, i) => `NVDA · Research milestone ${i + 1}`));
  return <main className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-4 py-8 sm:px-6">
    <header><p className="text-xs text-muted-foreground">Trading Desk · synthetic preview</p><h1 className="mt-1 text-xl font-semibold">NVDA</h1><p className="mt-2 text-xs text-muted-foreground">Standard · 2:14 elapsed · {failed ? 'failed' : 'running'}</p></header>
    <div className="flex flex-wrap gap-3 text-xs"><button className="rounded border px-3 py-2" onClick={() => setFailed(!failed)}>Toggle stopped state</button><button className="rounded border px-3 py-2" onClick={() => setLines([...lines, `NVDA · Research milestone ${lines.length + 1}`])}>Add activity</button></div>
    <DeskRunTimeline analysts={['market', 'news', 'fundamentals']} phase="analysts" agentStatus={{ market: 'running', news: 'done', fundamentals: 'done', memory: 'done' }} debateRound={null} debateSide={null} runStatus={failed ? 'failed' : 'running'} />
    <DeskUsage state={{ run_settings: { quick_think_llm: 'Quick model (fixture)', deep_think_llm: 'Deep model (fixture)' }, desk_usage: { spent_usd: .031, reserved_usd: .02, budget_usd: 1, attempts: [{ node: 'market', tier: 'quick', status: 'pending' }], tools: [] } }} />
    <div className="grid min-h-0 gap-4 lg:grid-cols-[minmax(0,1.65fr)_minmax(0,1fr)]">
      <DeskMemoPane agent="market" text={memos.market} memos={memos} />
      <DeskEventLog lines={lines} />
    </div>
  </main>;
}
createRoot(document.getElementById('root')!).render(<Preview />);
