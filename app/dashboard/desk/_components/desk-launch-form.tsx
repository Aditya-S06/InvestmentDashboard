'use client';

import { apiFetch } from '@/lib/http/api-fetch';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { Loader2, X } from 'lucide-react';
import {
  DESK_ANALYSTS,
  DESK_ASSET_TYPES,
  DESK_DEPTHS,
  deskResumeInput,
  type DeskCheckpointListing,
  type DeskCheckpointReference,
  type DeskSavedCheckpoint,
  type CreateDeskRunInput,
  type DeskAnalyst,
  type DeskAssetType,
  type DeskDepth,
} from '@/lib/desk/types';
import { useWatchlist } from '../../_components/watchlist-provider';
import { DESK_POLICY } from '@/lib/desk/policy';

const MAX_TICKERS = 3;

const ANALYST_LABEL: Record<DeskAnalyst, string> = {
  market: 'Market',
  social: 'Social',
  news: 'News',
  fundamentals: 'Fundamentals',
};

function americaNewYorkToday(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function chipClass(active: boolean) {
  return `rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors disabled:opacity-50 ${
    active
      ? 'bg-[#00c853]/15 text-[#00c853]'
      : 'text-muted-foreground hover:bg-secondary hover:text-foreground'
  }`;
}

export function DeskLaunchForm() {
  const router = useRouter();
  const { watchlist, loadingWatchlist } = useWatchlist();
  const [tickers, setTickers] = useState<string[]>([]);
  const [draft, setDraft] = useState('');
  const [asOf, setAsOf] = useState(americaNewYorkToday);
  const [depth, setDepth] = useState<DeskDepth>('standard');
  const [analysts, setAnalysts] = useState<DeskAnalyst[]>([...DESK_ANALYSTS]);
  const [assetType, setAssetType] = useState<DeskAssetType>('stock');
  const [checkpoint, setCheckpoint] = useState(false);
  const [resumable, setResumable] = useState<DeskCheckpointListing[]>([]);
  const [resume, setResume] = useState<DeskCheckpointReference>();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [checkpointError, setCheckpointError] = useState<string | null>(null);
  const [checkpointRefresh, setCheckpointRefresh] = useState(0);
  const [clearing, setClearing] = useState(false);
  const [retryBlocked, setRetryBlocked] = useState(false);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(retryTimer.current), []);
  const noteBusyResponse = useCallback((response: Response) => {
    if (response.status !== 429 && response.status !== 503) return;
    const seconds = Number(response.headers.get('Retry-After'));
    const delay = Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 3600) * 1000 : 3000;
    clearTimeout(retryTimer.current);
    setRetryBlocked(true);
    // Re-enable manual actions only. Never replay a launch or deletion.
    retryTimer.current = setTimeout(() => setRetryBlocked(false), delay);
  }, []);

  useEffect(() => {
    if (tickers.length === 0) {
      setResumable([]);
      return;
    }
    let cancelled = false;
    const query = new URLSearchParams({ tickers: tickers.join(',') });
    void apiFetch(`/api/desk/checkpoints?${query}`, { cache: 'no-store' })
      .then(async (res) => {
        const data = (await res.json().catch(() => null)) as { checkpoints?: DeskCheckpointListing[] } | null;
        if (cancelled) return;
        if (!res.ok) {
          noteBusyResponse(res);
          setCheckpointError(res.status === 429 || res.status === 503
            ? 'Checkpoint service is busy. Wait a moment, then refresh.' : 'Could not load checkpoints. Please refresh.');
          setResumable([]);
          return;
        }
        setCheckpointError(null);
        setResumable(data?.checkpoints ?? []);
      })
      .catch(() => {
        if (!cancelled) { setResumable([]); setCheckpointError('Could not load checkpoints. Please refresh.'); }
      });
    return () => {
      cancelled = true;
    };
  }, [tickers, checkpointRefresh, noteBusyResponse]);

  const addTicker = (raw: string) => {
    const symbol = raw.trim().toUpperCase();
    if (!symbol || tickers.includes(symbol) || tickers.length >= MAX_TICKERS) return;
    if (symbol.length > 10) {
      setError('Ticker must be 10 characters or fewer');
      return;
    }
    setError(null);
    setTickers([...tickers, symbol]);
    setDraft('');
  };

  const fillWatchlist = () => {
    const next = watchlist.slice(0, MAX_TICKERS).map((item) => item.ticker.toUpperCase());
    if (next.length === 0) {
      setError('Watchlist is empty');
      return;
    }
    setError(null);
    setTickers(next);
    setDraft('');
  };

  const clearCheckpoint = async (ticker: string) => {
    if (retryBlocked || clearing || submitting) return;
    setClearing(true);
    setError(null);
    try {
      const res = await apiFetch('/api/desk/checkpoints', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticker }),
      });
      if (!res.ok) {
        noteBusyResponse(res);
        const data = await res.json().catch(() => ({}));
        setError(typeof data?.error === 'string' ? data.error : 'Could not clear checkpoint');
        return;
      }
      setResume(undefined);
      setResumable((current) => current.filter((item) => item.ticker !== ticker));
    } catch {
      setError('Could not clear checkpoint');
    } finally {
      setClearing(false);
    }
  };

  const setAsset = (next: DeskAssetType) => {
    setAssetType(next);
    switch (next) {
      case 'crypto':
        setAnalysts((current) => current.filter((analyst) => analyst !== 'fundamentals'));
        return;
      case 'stock':
        return;
      default: {
        const _exhaustive: never = next;
        return _exhaustive;
      }
    }
  };

  const toggleAnalyst = (analyst: DeskAnalyst) => {
    if (analyst === 'fundamentals' && assetType === 'crypto') return;
    setAnalysts((current) => {
      const next = new Set(current);
      if (next.has(analyst)) next.delete(analyst);
      else next.add(analyst);
      return DESK_ANALYSTS.filter((key) => next.has(key));
    });
  };

  const restoreCheckpoint = (saved: DeskSavedCheckpoint) => {
    const input = deskResumeInput(saved);
    setTickers(input.tickers); setDraft(''); setAsOf(input.asOf); setDepth(input.depth);
    setAnalysts(input.analysts); setAssetType(input.assetType); setCheckpoint(true);
    setResume(input.resume); setError(null);
  };

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (retryBlocked || clearing || submitting) return;
    const pending = draft.trim().toUpperCase();
    const nextTickers = [...tickers];
    if (pending && !nextTickers.includes(pending) && nextTickers.length < MAX_TICKERS && pending.length <= 10) {
      nextTickers.push(pending);
    }
    const payload: CreateDeskRunInput = {
      tickers: nextTickers,
      asOf,
      depth,
      analysts: assetType === 'crypto' ? analysts.filter((analyst) => analyst !== 'fundamentals') : analysts,
      assetType,
      checkpoint,
      resume,
    };
    if (payload.tickers.length < 1 || payload.tickers.length > MAX_TICKERS) {
      setError('Add 1 to 3 tickers');
      return;
    }
    if (payload.analysts.length < 1) {
      setError('Select at least one analyst');
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const res = await apiFetch('/api/desk/runs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      noteBusyResponse(res);
      if (res.status === 429) {
        const remaining = typeof data?.remaining === 'number' ? data.remaining : 0;
        const bucket = typeof data?.bucket === 'string' ? data.bucket : 'desk';
        setError(
          typeof data?.error === 'string'
            ? data.error
            : `Trading Desk rate limit reached (bucket=${bucket}, remaining=${remaining})`,
        );
        return;
      }
      if (!res.ok) {
        setError(typeof data?.error === 'string' ? data.error : 'Could not start run');
        return;
      }
      if (typeof data?.id !== 'string') {
        setError('Could not start run');
        return;
      }
      router.push(`/dashboard/desk/runs/${data.id}`);
    } catch {
      setError('Could not start run');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form onSubmit={onSubmit} className="rounded-lg border border-border bg-card p-4">
      <p className="mb-3 text-xs text-muted-foreground">
        Up to {DESK_POLICY[depth].minutes} minutes per ticker ({DESK_POLICY[depth].minutes * Math.max(1, tickers.length)} minutes for this batch).
        {' '}Analysts have up to {DESK_POLICY[depth].analystSeconds} seconds and {DESK_POLICY[depth].toolRounds} tool rounds; later stages have reserved time. Slow providers can still end a run as incomplete.
        {' '}Budget ceiling ${DESK_POLICY[depth].budgetUsd.toFixed(2)} per ticker; actual usage is shown with the report. One Desk batch runs at a time.
      </p>
      <div className="space-y-4">
        <div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-[10px] uppercase tracking-wide text-muted-foreground">Tickers</span>
            <button
              type="button"
              onClick={fillWatchlist}
              disabled={loadingWatchlist}
              className="text-xs text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
            >
              Use watchlist
            </button>
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            {tickers.map((ticker) => (
              <span
                key={ticker}
                className="inline-flex items-center gap-1 rounded-md border border-[#00c853]/30 bg-[#00c853]/10 px-2 py-1 font-mono text-xs font-semibold text-[#00c853]"
              >
                {ticker}
                <button
                  type="button"
                  aria-label={`Remove ${ticker}`}
                  onClick={() => setTickers(tickers.filter((item) => item !== ticker))}
                  className="text-[#00c853]/70 hover:text-[#00c853]"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
            {tickers.length < MAX_TICKERS && (
              <input
                aria-label="Tickers"
                value={draft}
                onChange={(event) => setDraft(event.target.value.toUpperCase())}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    addTicker(draft);
                  }
                }}
                onBlur={() => addTicker(draft)}
                placeholder="AAPL"
                className="w-24 rounded-md border border-border bg-background px-2 py-1.5 font-mono text-sm uppercase outline-none focus:border-[#00c853]"
              />
            )}
          </div>
        </div>

        <label className="block">
          <span className="text-[10px] uppercase tracking-wide text-muted-foreground">As of</span>
          <input
            type="date"
            value={asOf}
            onChange={(event) => setAsOf(event.target.value)}
            className="mt-1.5 block rounded-md border border-border bg-background px-2 py-1.5 text-sm outline-none focus:border-[#00c853]"
          />
        </label>

        <div>
          <span className="text-[10px] uppercase tracking-wide text-muted-foreground">Depth</span>
          <div className="mt-1.5 flex flex-wrap gap-1">
            {DESK_DEPTHS.map((option) => (
              <button
                key={option}
                type="button"
                aria-pressed={depth === option}
                onClick={() => setDepth(option)}
                className={chipClass(depth === option)}
              >
                {option}
              </button>
            ))}
          </div>
        </div>

        <fieldset>
          <legend className="text-[10px] uppercase tracking-wide text-muted-foreground">Analysts</legend>
          <div className="mt-1.5 flex flex-wrap gap-3">
            {DESK_ANALYSTS.map((analyst) => {
              const fundamentalsLocked = analyst === 'fundamentals' && assetType === 'crypto';
              return (
                <label
                  key={analyst}
                  className={`flex items-center gap-1.5 text-xs ${fundamentalsLocked ? 'text-muted-foreground/50' : 'text-foreground'}`}
                >
                  <input
                    type="checkbox"
                    checked={analysts.includes(analyst)}
                    disabled={fundamentalsLocked}
                    onChange={() => toggleAnalyst(analyst)}
                    className="accent-[#00c853]"
                  />
                  {ANALYST_LABEL[analyst]}
                </label>
              );
            })}
          </div>
        </fieldset>

        <div>
          <span className="text-[10px] uppercase tracking-wide text-muted-foreground">Asset</span>
          <div className="mt-1.5 flex flex-wrap gap-1">
            {DESK_ASSET_TYPES.map((option) => (
              <button
                key={option}
                type="button"
                aria-pressed={assetType === option}
                onClick={() => setAsset(option)}
                className={chipClass(assetType === option)}
              >
                {option}
              </button>
            ))}
          </div>
        </div>

        <label className="flex items-center gap-1.5 text-xs">
          <input
            type="checkbox"
            checked={checkpoint}
            onChange={(event) => { setCheckpoint(event.target.checked); setResume(undefined); }}
            className="accent-[#00c853]"
          />
          Checkpoint
        </label>

        {checkpointError && tickers.length > 0 && (
          <div className="space-y-2 text-xs text-muted-foreground" role="status">
            <p>{checkpointError}</p>
            <button type="button" disabled={retryBlocked || submitting || clearing}
              onClick={() => setCheckpointRefresh(value => value + 1)}
              className="rounded border border-border px-2 py-1 disabled:opacity-50">
              {retryBlocked ? 'Please wait...' : 'Refresh checkpoints'}
            </button>
          </div>
        )}

        {resumable.some(item => item.exists) && (
          <div className="space-y-1.5 rounded-md border border-border px-3 py-2">
            <p className="text-[10px] uppercase tracking-wide text-muted-foreground">Saved checkpoints</p>
            {resumable.filter(item => item.exists).map(item => (
              <div key={item.ticker} className="space-y-1 text-xs">
                <span className="font-mono text-[#00c853]">{item.ticker}</span>
                {item.reason && <p className="text-muted-foreground">{item.reason}</p>}
                {item.checkpoints.map(saved => (
                  <div key={saved.threadId} className="flex flex-wrap items-center gap-2">
                    <span>{saved.asOf} · {saved.assetType} · {saved.depth} · {saved.analysts.join(', ')}</span>
                    <button type="button" disabled={submitting || clearing || retryBlocked} onClick={() => restoreCheckpoint(saved)}
                      className="text-muted-foreground hover:text-foreground">Resume</button>
                  </div>
                ))}
                <button type="button" disabled={submitting || clearing || retryBlocked} onClick={() => void clearCheckpoint(item.ticker)}
                  className="text-muted-foreground hover:text-foreground">Clear checkpoint</button>
              </div>
            ))}
            {resume && <p>Saved settings restored. Launch resumes this ticker; changed settings must match the saved checkpoint.</p>}
          </div>
        )}
      </div>

      {error && <p className="mt-3 text-xs text-[#ff1744]">{error}</p>}

      <button
        type="submit"
        disabled={
          submitting || clearing || retryBlocked ||
          analysts.length === 0 ||
          (tickers.length === 0 && (draft.trim().length === 0 || draft.trim().length > 10))
        }
        className="mt-4 inline-flex items-center gap-2 rounded-md bg-[#00c853] px-4 py-2 text-sm font-semibold text-black hover:opacity-90 disabled:opacity-50"
      >
        {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
        Launch
      </button>
    </form>
  );
}
