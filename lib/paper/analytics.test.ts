import { beforeEach,expect,it,vi } from 'vitest';
import { Prisma } from '@prisma/client';
import { PGlite } from '@electric-sql/pglite';
const db=vi.hoisted(()=>({ transaction:vi.fn(),query:vi.fn(),execute:vi.fn(),find:vi.fn(),account:vi.fn(),count:vi.fn(),auth:vi.fn() }));
vi.mock('@/lib/auth/require-user',()=>({ requireUser:db.auth }));
vi.mock('@/lib/paper/service',()=>({ getOrCreatePaperAccount:db.account }));
vi.mock('@/lib/prisma',()=>({ prisma:{ $transaction:db.transaction,paperTrade:{ count:db.count } } }));
import { GET } from '@/app/api/paper/analytics/route';
import { resetWorkRateLimitsForTests } from '@/lib/security/work-rate-limit';
beforeEach(()=>{
  vi.resetAllMocks();resetWorkRateLimitsForTests();db.auth.mockResolvedValue({ userId:'owner' });
  db.account.mockResolvedValue({ startingEquity:new Prisma.Decimal(100000) });db.count.mockResolvedValue(0);
  db.transaction.mockImplementation(work=>work({ $queryRaw:db.query,$executeRaw:db.execute,paperTrade:{ findMany:db.find } }));
  db.query.mockImplementation(sql => sql.text.includes('COUNT(*)') ? [{ count:0n,bytes:0n }] : db.find(sql));db.find.mockResolvedValue([]);
});
it.each([{ count:5001n,bytes:0n },{ count:1n,bytes:2097153n }])('rejects over-budget analytics without loading the history',async budget=>{
  db.query.mockResolvedValue([budget]);
  expect((await GET(new Request('http://local/api/paper/analytics'))).status).toBe(413);
  expect(db.find).not.toHaveBeenCalled();
});
it('preserves inclusive closed-date scope in both reads',async()=>{
  const response=await GET(new Request('http://local/api/paper/analytics?from=2026-01-01&to=2026-02-01'));
  expect(response.status).toBe(200);
  expect(db.query.mock.calls[0][0].values).toEqual(['owner',new Date('2026-01-01'),new Date('2026-02-01')]);
  expect(db.find.mock.calls[0][0].values).toEqual(['owner',new Date('2026-01-01'),new Date('2026-02-01')]);
  expect(db.find.mock.calls[0][0].text).not.toContain('trade.*');
  expect(db.find.mock.calls[0][0].text).not.toContain('postNotes');
  expect(db.transaction).toHaveBeenCalledWith(expect.any(Function),{ isolationLevel:Prisma.TransactionIsolationLevel.RepeatableRead,timeout:10000 });
});
it('executes the analytics preflight against a large synthetic PostgreSQL history',async()=>{
  const pg=new PGlite();
  try {
    await pg.exec(`CREATE TABLE "PaperTrade" (id text,"userId" text,status text,"closedAt" timestamp, symbol text, side text, "realizedPnl" numeric, "realizedR" numeric, fees numeric, "planFollowed" boolean, "setupTag" text, "strategyTag" text, "emotionTags" text[], "mistakeTags" text[], "openedAt" timestamp, "regimeSnapshot" jsonb);
      INSERT INTO "PaperTrade" (id,"userId",status,"closedAt") SELECT n::text,'owner','CLOSED','2026-01-01' FROM generate_series(1,10000) n;
      INSERT INTO "PaperTrade" (id,"userId",status,"closedAt") VALUES ('foreign','other-owner','CLOSED','2026-02-01');`);
    db.query.mockImplementation(async sql=>(await pg.query(sql.text,sql.values)).rows);
    expect((await GET(new Request('http://local/api/paper/analytics'))).status).toBe(413);
    expect(db.find).not.toHaveBeenCalled();
    expect((await GET(new Request('http://local/api/paper/analytics?from=2026-02-01&to=2026-02-28'))).status).toBe(200);
  } finally { await pg.close(); }
},30000);

it('ignores large unrelated narratives but preserves exact totals and grouping labels', async () => {
  const pg = new PGlite();
  try {
    await pg.exec(`CREATE TABLE "PaperTrade" (id text,"userId" text,status text,"closedAt" timestamp, symbol text, side text,
      "realizedPnl" numeric, "realizedR" numeric, fees numeric, "planFollowed" boolean, "setupTag" text, "strategyTag" text,
      "emotionTags" text[], "mistakeTags" text[], "openedAt" timestamp, "regimeSnapshot" jsonb, "postNotes" text);
      INSERT INTO "PaperTrade" VALUES ('t','owner','CLOSED','2026-01-01','AAPL','LONG',0.1,1,0.01,true,'setup','strategy',
        ARRAY['calm','calm'],ARRAY[]::text[],'2025-12-31',jsonb_build_object('regime','trend','unrelated',repeat('x',3000000)),repeat('x',3000000));`);
    db.query.mockImplementation(async sql => {
      const rows = (await pg.query(sql.text,sql.values)).rows as Record<string,unknown>[];
      // PGlite returns numeric strings; Prisma's raw-query numeric decoder returns Decimal.
      return rows.map(row => {
        for (const field of ['realizedPnl','realizedR','fees']) if (row[field] != null) row[field] = new Prisma.Decimal(row[field] as string);
        return row;
      });
    });
    const response = await GET(new Request('http://local/api/paper/analytics'));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.overview).toMatchObject({ netPnl:'0.1', fees:'0.01', tradeCount:1 });
    expect(body.breakdowns.regime[0]).toMatchObject({ label:'trend', netPnl:'0.1' });
    expect(body.breakdowns.emotion[0]).toMatchObject({ label:'calm', tradeCount:1 });
    expect(body.overview.bestTrade).not.toHaveProperty('postNotes');
    expect(body.overview.bestTrade).not.toHaveProperty('regimeSnapshot');
    expect(JSON.stringify(body).length).toBeLessThan(10000);
  } finally { await pg.close(); }
},30000);

it('preserves exact totals when 5,000 trades share the same grouping labels', async () => {
  const trades = Array.from({length:5000},(_,i)=>({ id:String(i),symbol:'AAPL',side:'LONG',
    realizedPnl:new Prisma.Decimal('0.1'),realizedR:new Prisma.Decimal('0.2'),fees:new Prisma.Decimal('0.01'),
    planFollowed:true,setupTag:'same',strategyTag:'same',emotionTags:['calm'],mistakeTags:[],regime:'trend',
    openedAt:new Date('2020-01-01'),closedAt:new Date('2020-01-02') }));
  db.find.mockResolvedValue(trades);
  const response = await GET(new Request('http://local/api/paper/analytics'));
  const body = await response.json();
  expect(response.status).toBe(200);
  expect(body.overview).toMatchObject({ tradeCount:5000,netPnl:'500',fees:'50' });
  expect(body.breakdowns.setup[0]).toMatchObject({ label:'same',tradeCount:5000,netPnl:'500' });
  expect(body.calendar[0]).toMatchObject({ tradeCount:5000,netPnl:'500' });
  expect(body.equityCurve.at(-1)).toMatchObject({ cumulativePnl:'500' });
});
