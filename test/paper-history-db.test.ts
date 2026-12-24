import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import { paperExportBudget } from "../lib/paper/export-budget";

const setup = `CREATE TABLE "PaperTrade" (id text PRIMARY KEY, qty decimal(20,6) NOT NULL, "userId" text DEFAULT 'owner', "createdAt" timestamp DEFAULT '2026-01-01', status text DEFAULT 'CLOSED', "closedAt" timestamp DEFAULT '2026-01-02');
CREATE TABLE "PaperTradeFill" (id text PRIMARY KEY, "tradeId" text REFERENCES "PaperTrade"(id) ON DELETE CASCADE, type text NOT NULL, qty decimal(20,6) NOT NULL, "filledAt" timestamp(3) NOT NULL, "createdAt" timestamp(3) NOT NULL);`;
const migration = () => readFile(new URL("../prisma/migrations/20261026000000_paper_history_aggregates/migration.sql", import.meta.url), "utf8");

describe("paper history PostgreSQL migration", () => {
  it("keeps accepted microshare arithmetic equal to the maintained ledger after database rounding", async () => {
    const { applyFill } = await import('../lib/paper/math');
    const db = new PGlite();
    try {
      await db.exec(setup);
      await db.exec(await migration());
      await db.exec(`INSERT INTO "PaperTrade" (id,qty) VALUES ('precision',1);
        INSERT INTO "PaperTradeFill" VALUES ('entry','precision','ENTRY',1,'2020-01-01','2020-01-01');`);
      const state = { side:'LONG' as const,status:'OPEN' as const,qty:1,avgEntry:100,avgExit:null,closedQty:0,realizedPnl:0,fees:0,cash:1000 };
      expect(() => applyFill(state, {side:'SELL',type:'REDUCE',qty:'0.0000005',price:100})).toThrow('without rounding');
      const result = applyFill(state, {side:'SELL',type:'REDUCE',qty:'0.000001',price:100});
      await db.exec(`BEGIN; INSERT INTO "PaperTradeFill" VALUES ('reduce','precision','REDUCE',0.000001,'2020-01-02','2020-01-02');`);
      await db.query('UPDATE "PaperTrade" SET qty=$1 WHERE id=$2',[result.qty.toFixed(),'precision']);
      await db.exec('COMMIT');
      expect((await db.query('SELECT qty::text, "historyOpenQty"::text AS ledger FROM "PaperTrade"')).rows).toEqual([{ qty:'0.999999',ledger:'0.999999' }]);
    } finally { await db.close(); }
  },30000);
  it("bounds export preflight rows in SQL and preserves owner/date scope", async () => {
    const db=new PGlite();
    try {
      await db.exec(setup);
      await db.exec(`INSERT INTO "PaperTrade" (id,qty,"userId","createdAt") SELECT n::text,0,'owner','2026-01-01' FROM generate_series(1,10000) n;
        INSERT INTO "PaperTrade" (id,qty,"userId","createdAt") VALUES ('other',0,'other-owner','2026-02-01');`);
      const query=paperExportBudget('owner');
      expect((await db.query(query.text,query.values)).rows[0]).toMatchObject({ trades:201,fills:0 });
      const bounded=paperExportBudget('owner',new Date('2026-02-01'),new Date('2026-03-01'));
      expect((await db.query(bounded.text,bounded.values)).rows[0]).toMatchObject({ trades:0,fills:0 });
    } finally { await db.close(); }
  },30000);
  it("backfills a large exact ledger and uses the pagination index", async () => {
    const db = new PGlite();
    try {
      await db.exec(setup);
      await db.exec(`INSERT INTO "PaperTrade" (id,qty) VALUES ('large', 0);
        INSERT INTO "PaperTradeFill" SELECT n::text, 'large', CASE WHEN n % 2 = 1 THEN 'ENTRY' ELSE 'EXIT' END, 0.125,
          timestamp '2026-01-01' + n * interval '1 second', timestamp '2026-01-01' + n * interval '1 second' FROM generate_series(1,100000) n;`);
      await db.exec(await migration());
      const row = (await db.query(`SELECT "historyClosedQty"::text AS closed, "historyOpenQty"::text AS open, "historyMaxQty"::text AS maximum FROM "PaperTrade"`)).rows[0];
      expect(row).toEqual({ closed: "6250.000000", open: "0.000000", maximum: "0.125000" });
      await db.exec('ANALYZE "PaperTradeFill"');
      const plan = await db.query(`EXPLAIN (ANALYZE, FORMAT JSON) SELECT id FROM "PaperTradeFill" WHERE "tradeId" = 'large'
        AND ("filledAt", "createdAt", id) > (timestamp '2026-01-02', timestamp '2026-01-02', '86400')
        ORDER BY "filledAt", "createdAt", id LIMIT 101`);
      expect(JSON.stringify(plan.rows)).toContain("PaperTradeFill_tradeId_filledAt_createdAt_id_idx");
      expect((await db.query(`SELECT COUNT(*)::int AS count FROM (SELECT id FROM "PaperTradeFill" WHERE "tradeId"='large' LIMIT 101) page`)).rows).toEqual([{ count:101 }]);
    } finally { await db.close(); }
  }, 60000);

  it("updates totals atomically, rejects invalid writes, and permits parent cascade deletion", async () => {
    const db = new PGlite();
    try {
      await db.exec(setup);
      await db.exec(await migration());
      await db.exec(`INSERT INTO "PaperTrade" (id, qty) VALUES ('t', 0);
        INSERT INTO "PaperTradeFill" VALUES ('a','t','ENTRY',1.5,'2026-01-01','2026-01-01'), ('b','t','REDUCE',0.25,'2026-01-02','2026-01-02');`);
      expect((await db.query(`SELECT "historyOpenQty"::text AS qty FROM "PaperTrade"`)).rows).toEqual([{ qty:"1.250000" }]);
      await expect(db.exec(`INSERT INTO "PaperTradeFill" VALUES ('bad','t','EXIT',2,'2026-01-03','2026-01-03')`)).rejects.toThrow("quantity is invalid");
      await expect(db.exec(`UPDATE "PaperTradeFill" SET qty=2 WHERE id='a'`)).rejects.toThrow("immutable");
      await expect(db.exec(`DELETE FROM "PaperTradeFill" WHERE id='a'`)).rejects.toThrow("immutable");
      await expect(db.exec(`INSERT INTO "PaperTradeFill" VALUES ('early','t','ADD',1,'2025-01-01','2026-01-03')`)).rejects.toThrow("chronological");
      await db.exec(`BEGIN; INSERT INTO "PaperTradeFill" VALUES ('rolled','t','ADD',1,'2026-01-03','2026-01-03'); ROLLBACK;`);
      expect((await db.query(`SELECT "historyOpenQty"::text AS qty FROM "PaperTrade"`)).rows).toEqual([{ qty:"1.250000" }]);
      await db.exec(`DELETE FROM "PaperTrade" WHERE id='t'`);
      expect((await db.query(`SELECT COUNT(*)::int AS count FROM "PaperTradeFill"`)).rows).toEqual([{ count:0 }]);
    } finally { await db.close(); }
  }, 30000);

  it("rolls the migration back when stored quantities disagree", async () => {
    const db = new PGlite();
    try {
      await db.exec(setup);
      await db.exec(`INSERT INTO "PaperTrade" (id,qty) VALUES ('bad', 1)`);
      await expect(db.exec(await migration())).rejects.toThrow("requires reconciliation");
      await db.exec("ROLLBACK");
      const columns = await db.query(`SELECT column_name FROM information_schema.columns WHERE table_name='PaperTrade' AND column_name='historyMaxQty'`);
      expect(columns.rows).toHaveLength(0);
    } finally { await db.close(); }
  }, 30000);
});
