import { beforeEach, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
const db = vi.hoisted(() => ({ run: vi.fn(), query: vi.fn(), execute: vi.fn(), find: vi.fn() }));
vi.mock('@/lib/prisma', () => ({ prisma: { $transaction: db.run } }));
import { readReviewPage } from './review-history';
beforeEach(() => {
  vi.resetAllMocks();
  db.run.mockImplementation(work => work({ $queryRaw: db.query, $executeRaw: db.execute, journalReview: { findFirst: db.find } }));
});

it('pages tied dates without duplicates and prevents oversized text/JSON from leaving PostgreSQL', async () => {
  const pg = new PGlite();
  try {
    await pg.exec(`CREATE TYPE "JournalReviewType" AS ENUM ('DAY','WEEK');
      CREATE TABLE "JournalReview" (id text, "userId" text, "reviewType" "JournalReviewType", "periodStart" timestamp, grade int,
        "netPnl" numeric, "tradeCount" int, "ruleAdherencePct" numeric, "createdAt" timestamp,
        reflections text, "whatWentWell" text, "whatToImprove" text, "focusNext" text, "adherenceSnapshot" jsonb);
      INSERT INTO "JournalReview" (id,"userId","reviewType","periodStart",reflections,"whatWentWell","adherenceSnapshot")
        SELECT 'review-' || lpad(n::text,2,'0'), 'owner', 'DAY', '2020-01-01', repeat('x',1000000), repeat(chr(1),20000), jsonb_build_object('text',repeat('x',1000000))
        FROM generate_series(1,12) n;`);
    db.query.mockImplementation(async sql => (await pg.query(sql.text, sql.values)).rows);
    db.find.mockImplementation(async ({ where }) => (await pg.query('SELECT id,"periodStart" FROM "JournalReview" WHERE id=$1 AND "userId"=$2', [where.id, where.userId])).rows[0] ?? null);
    const first = await readReviewPage('owner', { type: 'DAY' });
    expect(first.items).toHaveLength(10);
    expect(first.items[0]).toMatchObject({ reflections: null, whatWentWell: null, detailUnavailable: true });
    expect(first.items[0]).not.toHaveProperty('adherenceSnapshot');
    expect(first.nextCursor).toBe('review-03');
    const last = await readReviewPage('owner', { cursor: first.nextCursor });
    expect(last.items.map(row => row.id)).toEqual(['review-02','review-01']);
    expect(last.nextCursor).toBeNull();
    expect((await readReviewPage('other-owner', {})).items).toHaveLength(0);
    await expect(readReviewPage('other-owner', { cursor: first.nextCursor })).rejects.toThrow('Invalid review cursor');
  } finally { await pg.close(); }
}, 30000);
