'use client';

import { memo, useState } from 'react';
import { DeskMarkdown } from './desk-markdown';
import { deskAgentLabel } from '@/lib/desk/presentation';

export const DeskMemoPane = memo(function DeskMemoPane({ agent, text, memos = {} }: { agent: string | null; text: string; memos?: Record<string, string> }) {
  const [selected, setSelected] = useState('');
  const selectedText = selected ? memos[selected] : undefined;
  const visibleText = selectedText ?? text;
  const visibleAgent = selectedText ? selected : agent;
  return (
    <section className="flex min-w-0 flex-col rounded-xl border border-border bg-card">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3">
        <div><h2 className="text-sm font-semibold">Agent analysis</h2>
          <p className="mt-1 text-xs text-muted-foreground">{visibleAgent ? deskAgentLabel(visibleAgent) : 'Evidence and reasoning will appear here'}</p></div>
        <select aria-label="Agent memo" value={selected} onChange={event => setSelected(event.target.value)} className="max-w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs">
          <option value="">Follow latest</option>
          {Object.keys(memos).map(name => <option key={name} value={name}>{deskAgentLabel(name)}</option>)}
        </select>
      </header>
      <div className="max-h-[36rem] min-h-[18rem] overflow-auto overscroll-contain p-5" tabIndex={0} role="region" aria-label="Agent analysis">
        {visibleText ? (
          <DeskMarkdown content={visibleText} />
        ) : (
          <p className="text-sm leading-6 text-muted-foreground">Waiting for the first memo. Agents may make several data and model requests before publishing their analysis.</p>
        )}
      </div>
    </section>
  );
});
