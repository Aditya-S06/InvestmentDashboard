'use client';

import { memo, useEffect, useRef, useState } from 'react';

export const DeskEventLog = memo(function DeskEventLog({ lines, omitted = 0 }: { lines: string[]; omitted?: number }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const followingRef = useRef(true);
  const [following, setFollowing] = useState(true);

  useEffect(() => {
    const pane = scrollRef.current;
    if (pane && followingRef.current) pane.scrollTop = pane.scrollHeight;
  }, [lines]);

  return (
    <section className="flex min-w-0 flex-col rounded-xl border border-border bg-card">
      <header className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
        <div><h2 className="text-sm font-semibold">Run activity</h2><p className="mt-1 text-xs text-muted-foreground">Agent milestones · {following ? 'Following latest' : 'Scroll paused'}</p></div>
        {!following && <button type="button" className="rounded-md border border-border px-2 py-1 text-xs hover:bg-secondary" onClick={() => {
          followingRef.current = true; setFollowing(true);
          if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
        }}>Jump to latest</button>}
      </header>
      {omitted > 0 && <p className="px-3 pt-2 text-xs text-muted-foreground">
        {omitted} older displayed {omitted === 1 ? 'entry' : 'entries'} omitted. Complete run logs are retained.
      </p>}
      <div ref={scrollRef} tabIndex={0} role="region" aria-label="Run activity" onScroll={event => {
        const pane = event.currentTarget;
        const nearEnd = pane.scrollHeight - pane.scrollTop - pane.clientHeight < 48;
        followingRef.current = nearEnd; setFollowing(nearEnd);
      }} className="max-h-[36rem] min-h-[18rem] flex-1 overflow-auto overscroll-contain px-4 py-3 text-xs leading-6 text-muted-foreground">
        {lines.length === 0 ? (
          <p>No events yet.</p>
        ) : (
          lines.map((line, index) => (
            <div className="break-words border-b border-border/50 py-1.5 last:border-0" key={omitted + index}>{line}</div>
          ))
        )}
      </div>
    </section>
  );
});
