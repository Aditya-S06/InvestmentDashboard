import { beforeEach, expect, it, vi } from 'vitest';
const database = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('@/lib/prisma', () => ({ prisma: { $queryRaw: database.query } }));
import { readDeskRunForDisplay } from './report-store';
import { DESK_REPORT_LIMITS } from './report-limits';
import { PGlite } from '@electric-sql/pglite';
beforeEach(() => vi.resetAllMocks());

it('executes report projections in PostgreSQL with owner and ticker isolation', async () => {
  const db = new PGlite();
  try {
    await db.exec(`CREATE TABLE "DeskRun" (id text PRIMARY KEY, "userId" text, tickers text[], "activeTicker" text, "asOf" text, depth text, analysts text[], "assetType" text, checkpoint boolean, status text, signal text, "createdAt" timestamp, "updatedAt" timestamp, "finishedAt" timestamp, params jsonb, error text, "finalState" jsonb)`);
    await db.query(`INSERT INTO "DeskRun" (id, "userId", tickers, "finalState") VALUES ($1,$2,$3,$4)`, ['run','owner',['AAPL','MSFT'], JSON.stringify({ deskResults:{ version:1, results:[{ ticker:'AAPL',status:'completed',finalState:{ text:'kept' } },{ ticker:'MSFT',status:'completed',finalState:{ text:'private-to-other-section' } }] } })]);
    database.query.mockImplementation(async sql => (await db.query(sql.text, sql.values)).rows);
    const selected=await readDeskRunForDisplay('run','owner','AAPL');
    expect(selected?.reportOversized).toBe(false);
    expect(JSON.stringify(selected?.finalState)).toContain('kept');
    expect(JSON.stringify(selected?.finalState)).not.toContain('private-to-other-section');
    expect(await readDeskRunForDisplay('run','other-owner')).toBeNull();
    expect(await readDeskRunForDisplay('run','owner','GOOG')).toBeNull();
    await db.query(`UPDATE "DeskRun" SET "finalState"=$1`, [JSON.stringify({ deskResults:{ version:1,results:[{ ticker:'AAPL',status:'completed', finalState:{ market_report:'selected',news_report:'omitted' } }] } })]);
    const section=await readDeskRunForDisplay('run','owner','AAPL','market_report');
    const statement = database.query.mock.calls.at(-1)![0];
    const explained = await db.query('EXPLAIN (ANALYZE, FORMAT JSON) ' + statement.text, statement.values);
    const planText = JSON.stringify(explained.rows);
    expect((planText.match(/"Function Name":"jsonb_array_elements"/g) ?? []).length).toBe(1);
    expect(JSON.stringify(section?.finalState)).toContain('selected');
    expect(JSON.stringify(section?.finalState)).not.toContain('omitted');
    await expect(readDeskRunForDisplay('run','owner',undefined,'market_report')).rejects.toThrow('Invalid report section');
    await db.query(`UPDATE "DeskRun" SET "activeTicker"='MSFT', "finalState"=$1`, [JSON.stringify({ company_of_interest:'AAPL', market_report:'AAPL-only analysis' })]);
    const legacy = await readDeskRunForDisplay('run','owner','AAPL','market_report');
    expect(legacy?.finalState).toMatchObject({ company_of_interest:'AAPL', market_report:'AAPL-only analysis' });
    expect((await readDeskRunForDisplay('run','owner','MSFT','market_report'))?.finalState).toBeNull();
    expect((await readDeskRunForDisplay('run','owner','MSFT'))?.finalState).toBeNull();
    await db.query(`UPDATE "DeskRun" SET "finalState"=$1`,[JSON.stringify({ text:'x'.repeat(DESK_REPORT_LIMITS.storedBytes) })]);
    expect(await readDeskRunForDisplay('run','owner')).toMatchObject({ finalState:null,reportOversized:true });
  } finally { await db.close(); }
},30000);

it('uses owner-scoped parameterized CASE projections for legacy oversized rows', async () => {
  database.query.mockResolvedValue([{ id: 'run', finalState: null, reportOversized: true }]);
  expect(await readDeskRunForDisplay('run', 'owner')).toMatchObject({ reportOversized: true, finalState: null });
  const query = database.query.mock.calls[0][0];
  expect(query.text).toContain('CASE WHEN octet_length');
  expect(query.text).toContain('r."userId" = $');
  expect(query.values).toContain('owner');
  expect(query.values).toContain('run');
  expect(query.values).toContain(DESK_REPORT_LIMITS.storedBytes);
  expect(query.text).not.toContain('SELECT *');
});

it('selects one ticker inside Postgres and preserves membership/owner checks', async () => {
  database.query.mockResolvedValue([]);
  expect(await readDeskRunForDisplay('run', 'other-owner', 'AAPL')).toBeNull();
  const query = database.query.mock.calls[0][0];
  expect(query.text).toContain("item->>'ticker' = $");
  expect(query.text).toContain('ANY(r."tickers")');
  expect(query.values).toContain('AAPL');
  expect(query.values).toContain('other-owner');
});
