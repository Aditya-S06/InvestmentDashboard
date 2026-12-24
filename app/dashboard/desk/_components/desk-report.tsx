'use client';

import { apiFetch } from '@/lib/http/api-fetch';

import { useId, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Download, Loader2, RefreshCw, Sparkles, Star } from 'lucide-react';
import { toast } from 'sonner';
import { DeskMarkdown } from './desk-markdown';
import {
  DESK_REPORT_TABS,
  createInputFromDeskRun,
  parseDeskReport,
  deskRunResults,
  isAvailableDeskResult,
  reportForDeskResult,
  type DeskReportTab,
} from '@/lib/desk/report';
import type { DeskAnalyst, DeskSignal } from '@/lib/desk/types';
import { useWatchlist } from '../../_components/watchlist-provider';
import { DeskUsage } from './desk-usage';

type DeskReportProps = {
  runId: string;
  tickers: string[];
  asOf: string;
  depth: string;
  analysts: DeskAnalyst[];
  assetType: string;
  checkpoint: boolean;
  status: string;
  activeTicker?: string | null;
  signal: DeskSignal | null;
  params: unknown;
  finalState: unknown;
};

function signalClass(signal: DeskSignal): string {
  switch (signal) {
    case 'Buy':
    case 'Overweight':
      return 'border-[#00c853]/30 bg-[#00c853]/10 text-[#00c853]';
    case 'Hold':
      return 'border-border bg-secondary text-muted-foreground';
    case 'Underweight':
    case 'Sell':
      return 'border-[#ff1744]/30 bg-[#ff1744]/10 text-[#ff1744]';
    case 'REVIEW':
      return 'border-[#ffa726]/30 bg-[#ffa726]/10 text-[#ffa726]';
    default: {
      const _exhaustive: never = signal;
      return _exhaustive;
    }
  }
}

function Memo({ title, text }: { title: string; text: string }) {
  return (
    <section className="rounded-lg border border-border bg-card">
      <header className="border-b border-border px-3 py-2 text-[10px] uppercase tracking-wide text-muted-foreground">
        {title}
      </header>
      <div className="px-3 py-3">
        {text.trim() ? (
          <DeskMarkdown content={text} />
        ) : (
          <p className="text-sm text-muted-foreground">No memo from this analyst.</p>
        )}
      </div>
    </section>
  );
}

function TabPanel({
  tab,
  analysts,
  report,
}: {
  tab: Exclude<DeskReportTab, 'overview'>;
  analysts: DeskAnalyst[];
  report: ReturnType<typeof parseDeskReport>;
}) {
  switch (tab) {
    case 'analysts':
      return (
        <div className="space-y-4">
          {analysts.includes('market') && <Memo title="Market" text={report.marketReport} />}
          {analysts.includes('social') && <Memo title="Social" text={report.sentimentReport} />}
          {analysts.includes('news') && <Memo title="News" text={report.newsReport} />}
          {analysts.includes('fundamentals') && <Memo title="Fundamentals" text={report.fundamentalsReport} />}
          {analysts.length === 0 && <p className="text-sm text-muted-foreground">No analysts selected.</p>}
        </div>
      );
    case 'debate':
      return (
        <div className="space-y-4">
          <Memo title="Bull" text={report.bullHistory} />
          <Memo title="Bear" text={report.bearHistory} />
          <Memo title="Research manager" text={report.researchPlan} />
        </div>
      );
    case 'trader':
      return <Memo title="Trader proposal" text={report.traderPlan} />;
    case 'risk':
      return (
        <div className="space-y-4">
          <Memo title="Aggressive" text={report.aggressiveHistory} />
          <Memo title="Conservative" text={report.conservativeHistory} />
          <Memo title="Neutral" text={report.neutralHistory} />
          <Memo title="Judge" text={report.riskJudge} />
        </div>
      );
    case 'decision':
      return <Memo title="Portfolio / final trade decision" text={report.finalDecision} />;
    default: {
      const _exhaustive: never = tab;
      return _exhaustive;
    }
  }
}

async function downloadFile(runId: string, format: 'md' | 'zip', ticker: string) {
  const res = await apiFetch(`/api/desk/runs/${runId}/download?format=${format}&ticker=${encodeURIComponent(ticker)}`);
  if (!res.ok) {
    const data = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(data?.error ?? 'Download failed');
  }
  const blob = await res.blob();
  const disposition = res.headers.get('Content-Disposition') ?? '';
  const matched = disposition.match(/filename="([^"]+)"/);
  const filename = matched?.[1] ?? `desk-report.${format}`;
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export function DeskReport({
  runId,
  tickers,
  asOf,
  depth,
  analysts,
  assetType,
  checkpoint,
  status,
  signal,
  params,
  finalState,
  activeTicker,
}: DeskReportProps) {
  const router = useRouter();
  const tabsId = useId();
  const { watchlist, toggleWatchlist } = useWatchlist();
  const [tab, setTab] = useState<DeskReportTab>('overview');
  const [busy, setBusy] = useState<string | null>(null);

  const results = useMemo(() => deskRunResults({ tickers, status, signal, finalState, asOf, activeTicker }),
    [tickers, status, signal, finalState, asOf, activeTicker]);
  const [selectedTicker, setSelectedTicker] = useState<string | null>(null);
  const selected = results.find(result => result.ticker === selectedTicker)
    ?? results.find(isAvailableDeskResult) ?? results[0];
  const available = !!selected && isAvailableDeskResult(selected);
  const ticker = selected?.ticker ?? '';
  const { report, rating } = useMemo(() => selected ? reportForDeskResult(selected, asOf)
    : { report: parseDeskReport(null, ''), rating: null }, [selected, asOf]);
  const onWatchlist = watchlist.some((item) => item.ticker === ticker);
  const rerunInput = createInputFromDeskRun(params, {
    tickers,
    asOf,
    depth,
    analysts,
    assetType,
    checkpoint,
  });

  const addTicker = async () => {
    if (!available || !ticker || onWatchlist) return;
    setBusy('watchlist');
    try {
      await toggleWatchlist(ticker);
    } finally {
      setBusy(null);
    }
  };

  const sendToInsights = async () => {
    if (!available) return;
    setBusy('insights');
    try {
      const res = await apiFetch(`/api/desk/runs/${runId}/insights?ticker=${encodeURIComponent(ticker)}`, { method: 'POST' });
      const data = (await res.json().catch(() => null)) as { sessionId?: string; error?: string } | null;
      if (!res.ok || !data?.sessionId) {
        toast.error(data?.error ?? 'Could not send to Insights');
        return;
      }
      toast.success('Opened in Insights');
      router.push(`/dashboard/insights?session=${data.sessionId}`);
    } catch {
      toast.error('Could not send to Insights');
    } finally {
      setBusy(null);
    }
  };

  const download = async (format: 'md' | 'zip') => {
    setBusy(format);
    try {
      await downloadFile(runId, format, ticker);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Download failed');
    } finally {
      setBusy(null);
    }
  };

  const rerun = async () => {
    if (!rerunInput) {
      toast.error('This run cannot be cloned');
      return;
    }
    setBusy('rerun');
    try {
      const res = await apiFetch('/api/desk/runs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(rerunInput),
      });
      const data = (await res.json().catch(() => null)) as { id?: string; error?: string } | null;
      if (!res.ok || !data?.id) {
        toast.error(data?.error ?? 'Could not re-run');
        return;
      }
      router.push(`/dashboard/desk/runs/${data.id}`);
    } catch {
      toast.error('Could not re-run');
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="rounded-lg border border-border bg-card">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-semibold">Report</span>
          <select aria-label="Report ticker" value={ticker} onChange={event => { setSelectedTicker(event.target.value); setTab('overview'); }}
            disabled={busy !== null} className="rounded border border-border bg-background px-2 py-1 text-sm">
            {results.map(result => <option key={result.ticker} value={result.ticker}>{result.ticker} · {result.status}</option>)}
          </select>
          {available && rating && (
            <span className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${signalClass(rating)}`}>
              {rating}
            </span>
          )}
        </div>
        <div className="flex flex-wrap gap-1">
          <button
            type="button"
            onClick={() => void addTicker()}
            disabled={!available || !ticker || onWatchlist || busy !== null}
            className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-[11px] text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-50"
          >
            {busy === 'watchlist' ? <Loader2 className="h-3 w-3 animate-spin" /> : <Star className="h-3 w-3" />}
            {onWatchlist ? `On watchlist` : `Add ${ticker || 'ticker'}`}
          </button>
          <button
            type="button"
            onClick={() => void sendToInsights()}
            disabled={!available || busy !== null}
            className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-[11px] text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-50"
          >
            {busy === 'insights' ? <Loader2 className="h-3 w-3 animate-spin" /> : <Sparkles className="h-3 w-3" />}
            Send to Insights
          </button>
          <button
            type="button"
            onClick={() => void download('md')}
            disabled={!available || busy !== null}
            className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-[11px] text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-50"
          >
            {busy === 'md' ? <Loader2 className="h-3 w-3 animate-spin" /> : <Download className="h-3 w-3" />}
            Markdown
          </button>
          <button
            type="button"
            onClick={() => void download('zip')}
            disabled={!results.some(isAvailableDeskResult) || busy !== null}
            className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-[11px] text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-50"
          >
            {busy === 'zip' ? <Loader2 className="h-3 w-3 animate-spin" /> : <Download className="h-3 w-3" />}
            ZIP · all reports
          </button>
          <button
            type="button"
            onClick={() => void rerun()}
            disabled={!rerunInput || busy === 'rerun'}
            className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-[11px] text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-50"
          >
            {busy === 'rerun' ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
            Re-run all tickers
          </button>
        </div>
      </header>

      <DeskUsage state={selected?.finalState} />
      <div role="tablist" aria-label="Report sections" className="flex flex-wrap gap-1 border-b border-border px-2">
        {DESK_REPORT_TABS.map((item, index) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            id={`${tabsId}-${item.id}`}
            aria-selected={tab === item.id}
            aria-controls={`${tabsId}-panel`}
            tabIndex={tab === item.id ? 0 : -1}
            onClick={() => setTab(item.id)}
            onKeyDown={event => {
              const last = DESK_REPORT_TABS.length - 1;
              const next = event.key === 'ArrowRight' ? (index + 1) % (last + 1)
                : event.key === 'ArrowLeft' ? (index + last) % (last + 1)
                  : event.key === 'Home' ? 0 : event.key === 'End' ? last : null;
              if (next === null) return;
              event.preventDefault();
              setTab(DESK_REPORT_TABS[next].id);
              event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
            }}
            className={`border-b-2 px-3 py-2 text-xs font-medium transition-colors ${
              tab === item.id
                ? 'border-[#00c853] text-foreground'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      <div role="tabpanel" id={`${tabsId}-panel`} aria-labelledby={`${tabsId}-${tab}`} tabIndex={0} className="p-4">
        {available && selected?.error && <p role="status" className="mb-3 text-sm text-amber-600 dark:text-amber-400">{selected.error}</p>}
        {!available ? <div className="space-y-4">
          <p role="status" className="rounded-md border border-amber-500/30 bg-amber-500/5 p-3 text-sm text-amber-600 dark:text-amber-400">
            Incomplete research — no final signal. {selected?.error || 'No completed report for this ticker.'}
          </p>
          {tab === 'overview' ? <p className="text-sm text-muted-foreground">Any completed agent notes are retained in the report sections. They are partial research, not a completed decision.</p>
            : <TabPanel tab={tab} analysts={analysts} report={report} />}
        </div> : tab === 'overview' ? (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-lg font-semibold text-[#00c853]">{ticker || '—'}</span>
              {available && rating && (
                <span className={`rounded-full border px-2.5 py-0.5 text-xs font-medium ${signalClass(rating)}`}>
                  {rating}
                </span>
              )}
            </div>
            {report.executiveSummary ? (
              <div>
                <h3 className="mb-1 text-[10px] uppercase tracking-wide text-muted-foreground">Executive summary</h3>
                <DeskMarkdown content={report.executiveSummary} />
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">No executive summary in this run.</p>
            )}
            {(report.horizon || report.entry || report.stop || report.sizing) && (
              <dl className="grid gap-3 sm:grid-cols-2">
                {report.horizon && (
                  <div>
                    <dt className="text-[10px] uppercase tracking-wide text-muted-foreground">Horizon</dt>
                    <dd><DeskMarkdown content={report.horizon} /></dd>
                  </div>
                )}
                {report.entry && (
                  <div>
                    <dt className="text-[10px] uppercase tracking-wide text-muted-foreground">Entry</dt>
                    <dd><DeskMarkdown content={report.entry} /></dd>
                  </div>
                )}
                {report.stop && (
                  <div>
                    <dt className="text-[10px] uppercase tracking-wide text-muted-foreground">Stop</dt>
                    <dd><DeskMarkdown content={report.stop} /></dd>
                  </div>
                )}
                {report.sizing && (
                  <div>
                    <dt className="text-[10px] uppercase tracking-wide text-muted-foreground">Sizing</dt>
                    <dd><DeskMarkdown content={report.sizing} /></dd>
                  </div>
                )}
              </dl>
            )}
            {(report.bullExcerpt || report.bearExcerpt) && (
              <div className="grid gap-3 lg:grid-cols-2">
                {report.bullExcerpt && (
                  <blockquote className="rounded-md border border-[#00c853]/20 bg-[#00c853]/5 p-3">
                    <div className="mb-1 text-[10px] uppercase tracking-wide text-[#00c853]">Bull</div>
                    <DeskMarkdown content={report.bullExcerpt} />
                  </blockquote>
                )}
                {report.bearExcerpt && (
                  <blockquote className="rounded-md border border-[#ff1744]/20 bg-[#ff1744]/5 p-3">
                    <div className="mb-1 text-[10px] uppercase tracking-wide text-[#ff1744]">Bear</div>
                    <DeskMarkdown content={report.bearExcerpt} />
                  </blockquote>
                )}
              </div>
            )}
          </div>
        ) : (
          <TabPanel tab={tab} analysts={analysts} report={report} />
        )}
      </div>
    </section>
  );
}
