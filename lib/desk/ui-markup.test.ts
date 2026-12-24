import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('../../app/dashboard/_components/watchlist-provider', () => ({ useWatchlist: () => ({ watchlist: [], toggleWatchlist: vi.fn() }) }));
vi.mock('../../app/dashboard/insights/_components/insight-markdown', () => ({ InsightMarkdown: () => null }));
import { DeskLaunchForm } from '../../app/dashboard/desk/_components/desk-launch-form';
import { DeskReport } from '../../app/dashboard/desk/_components/desk-report';
import { DeskEventLog } from '../../app/dashboard/desk/_components/desk-event-log';
import { DeskRunTimeline } from '../../app/dashboard/desk/_components/desk-run-timeline';
import { DeskMarkdown } from '../../app/dashboard/desk/_components/desk-markdown';
import { DeskMemoPane } from '../../app/dashboard/desk/_components/desk-memo-pane';
import { DeskUsage } from '../../app/dashboard/desk/_components/desk-usage';
import { DESK_DISPLAY_EVENT_LIMIT, emptyDeskLiveState, reduceDeskStream } from './stream-state';

// Real server-rendered markup contracts; no browser, DOM interaction or accessibility-tree claim.
beforeEach(() => { vi.stubGlobal('React', React); vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Network forbidden'); })); });
afterEach(() => vi.unstubAllGlobals());

it('the launch ticker input has a programmatic name', () => {
  const html = renderToStaticMarkup(React.createElement(DeskLaunchForm));
  expect(html).toMatch(/<input[^>]*aria-label="Tickers"[^>]*placeholder="AAPL"/);
  expect(fetch).not.toHaveBeenCalled();
});

it('the report emits named tabs, selection, roving tab stops and a linked focusable panel', () => {
  const html = renderToStaticMarkup(React.createElement(DeskReport, {
    runId: 'offline', tickers: ['AAPL'], asOf: '2026-10-06', depth: 'standard', analysts: ['market'],
    assetType: 'stock', checkpoint: false, status: 'completed', signal: 'Buy', params: null,
    finalState: { market_report: 'Apple' },
  }));
  expect(html).toContain('role="tablist" aria-label="Report sections"');
  expect(html.match(/role="tab"/g)).toHaveLength(6);
  expect(html.match(/aria-selected="true"/g)).toHaveLength(1);
  expect(html.match(/aria-selected="false"/g)).toHaveLength(5);
  expect(html.match(/tabindex="-1"/g)).toHaveLength(5);
  const selectedId = html.match(/role="tab" id="([^"]+)" aria-selected="true"/)![1];
  expect(html).toContain(`aria-labelledby="${selectedId}" tabindex="0"`);
});

it('the rendered log honestly marks omitted entries and retains exactly the recent display window', () => {
  let state = emptyDeskLiveState();
  for (let i = 0; i < 325; i++) state = reduceDeskStream(state, { id: String(i), name: 'desk_decision', data: { signal: `row-${i}` } }, ['AAPL']);
  const html = renderToStaticMarkup(React.createElement(DeskEventLog, { lines: state.log, omitted: state.omitted }));
  expect(html).toContain('25 older displayed entries omitted. Complete run logs are retained.');
  expect(html.match(/AAPL · decision row-/g)).toHaveLength(DESK_DISPLAY_EVENT_LIMIT);
  expect(html).not.toContain('row-24<'); expect(html).toContain('row-25<'); expect(html).toContain('row-324<');
  const empty = renderToStaticMarkup(React.createElement(DeskEventLog, { lines: [] }));
  expect(empty).toContain('No events yet.'); expect(empty).not.toContain('omitted');
});

it.each(['failed', 'cancelled'] as const)('timeline marks an interrupted phase as %s instead of completed', runStatus => {
  const html = renderToStaticMarkup(React.createElement(DeskRunTimeline, {
    analysts: ['market'], phase: 'analysts', agentStatus: {}, debateRound: null, debateSide: null, runStatus,
  }));
  expect(html).toContain(`Analysts · ${runStatus}`);
});

it('renders real Markdown, including tables, without executable HTML or remote images', () => {
  const html = renderToStaticMarkup(React.createElement(DeskMarkdown, { content: [
    '## Evidence', '**Revenue** is improving.', '- First item\n- Second item',
    '| Metric | Value |\n| --- | --- |\n| Growth | 12% |',
    '```\nconst sample = 1;\n```', '[Source](https://example.com/report)',
    '[Unsafe](javascript:alert%281%29)', '<script>alert(1)</script>',
    '![Chart](https://example.com/tracker.png)',
  ].join('\n\n') }));
  expect(html).toContain('>Evidence</h3>'); expect(html).toContain('<strong>Revenue</strong>');
  expect(html).toContain('<ul'); expect(html).toContain('<table'); expect(html).toContain('<pre');
  expect(html).toContain('rel="noopener noreferrer"');
  expect(html).not.toMatch(/<script|<img|href="javascript:/);
  expect(html).not.toContain('tracker.png'); expect(fetch).not.toHaveBeenCalled();
});

it('live memos render formatted analysis and offer earlier agent memos', () => {
  const html = renderToStaticMarkup(React.createElement(DeskMemoPane, {
    agent: 'news', text: '**Latest evidence**', memos: { market: 'Earlier evidence', news: '**Latest evidence**' },
  }));
  expect(html).toContain('<strong>Latest evidence</strong>');
  expect(html).toContain('aria-label="Agent memo"'); expect(html).toContain('Market analyst</option>');
  expect(html).toContain('Follow latest');
});

it('distinguishes working, done and waiting agents with text and explains the stage', () => {
  const html = renderToStaticMarkup(React.createElement(DeskRunTimeline, {
    analysts: ['market', 'news'], phase: 'analysts', agentStatus: { market: 'running', news: 'done' },
    debateRound: null, debateSide: null, runStatus: 'running',
  }));
  expect(html).toContain('Market analyst · Working'); expect(html).toContain('News analyst · Done');
  expect(html).toContain('Memory log · Waiting'); expect(html).toContain('Stage 1 of 6');
  expect(html).toContain('gather evidence in parallel'); expect(html).toContain('aria-current="step"');
});

it('unknown tokens in pending usage are never shown as NaN or confirmed charges', () => {
  const html = renderToStaticMarkup(React.createElement(DeskUsage, { state: {
    desk_usage: { spent_usd: .01, reserved_usd: .02, budget_usd: 1, attempts: [{ tier: 'quick', node: 'market', status: 'pending' }], tools: [] },
  } }));
  expect(html).not.toContain('NaN'); expect(html).toContain('pending/unknown');
  expect(html).toContain('in progress'); expect(html).toContain('not confirmed charges');
});

it('failed research with retained memos has no completed signal or enabled report actions', () => {
  const html = renderToStaticMarkup(React.createElement(DeskReport, {
    runId: 'offline', tickers: ['NVDA'], asOf: '2026-10-14', depth: 'fast', analysts: ['news'],
    assetType: 'stock', checkpoint: false, status: 'failed', signal: null, params: null,
    finalState: { deskResults: { version: 1, results: [{ ticker: 'NVDA', status: 'failed', signal: null,
      finalState: { news_report: 'Preserved complete news memo' }, error: 'Model output truncated; research incomplete' }] } },
  }));
  expect(html).toContain('Incomplete research'); expect(html).toContain('no final signal');
  expect(html).toContain('completed agent notes are retained');
  expect(html).toMatch(/<button[^>]*disabled=""[^>]*>[\s\S]*?Send to Insights/);
});
