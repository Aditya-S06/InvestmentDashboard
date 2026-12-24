import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { expect, it } from 'vitest';

const source = () => readFile(new URL('../scripts/inspect-security-migration-state.sql', import.meta.url), 'utf8');
type MigrationState = {
  diagnostic_only: boolean; baseline_eligibility_verified: boolean; migration_history_table_present: boolean;
  tables: Array<{ name: string; present: boolean; rls: boolean | null; force_rls: boolean | null; policy_names: string[] }>;
  column_markers: Array<{ table_name: string; column_name: string; present: boolean }>;
  index_markers: Array<{ name: string; present: boolean; valid: boolean | null }>;
  paper_ledger_trigger: Array<{ name: string; function_name: string; enabled_mode: string }>;
};
async function inspect(db: PGlite): Promise<MigrationState> {
  const results = await db.exec(await source());
  const row = results.flatMap(result => result.rows).find(row => 'migration_state' in (row as object)) as { migration_state: MigrationState } | undefined;
  if (!row) throw new Error('Diagnostic returned no metadata');
  return row.migration_state;
}

it('diagnoses absent application tables without touching application rows', async () => {
  const db = new PGlite();
  try {
    const result = await inspect(db);
    expect(result).toMatchObject({ diagnostic_only: true, baseline_eligibility_verified: false, migration_history_table_present: false, paper_ledger_trigger: [] });
    expect(result.tables).toHaveLength(22);
    expect(result.tables.every(table => !table.present)).toBe(true);
    expect(result.column_markers.every(column => !column.present)).toBe(true);
  } finally { await db.close(); }
}, 30000);

it('does not treat existing columns or migration-table presence as proof of completed migrations', async () => {
  const db = new PGlite();
  try {
    await db.exec(`CREATE TABLE "User" (id text, "mfaSecret" text);
      INSERT INTO "User" VALUES ('synthetic', 'synthetic-value-must-not-appear');
      CREATE TABLE "_prisma_migrations" (logs text);
      INSERT INTO "_prisma_migrations" VALUES ('synthetic-log-must-not-appear');
      CREATE TABLE "PaperTrade" (id text, "historyOpenQty" decimal(20,6));`);
    const result = await inspect(db);
    expect(result.migration_history_table_present).toBe(true);
    expect(result.baseline_eligibility_verified).toBe(false);
    expect(result.column_markers.find(column => column.column_name === 'historyOpenQty')).toMatchObject({ present: true });
    expect(result.column_markers.find(column => column.column_name === 'historyClosedQty')).toMatchObject({ present: false });
    expect(result.paper_ledger_trigger).toEqual([]);
    expect(JSON.stringify(result)).not.toContain('synthetic-value-must-not-appear');
    expect(JSON.stringify(result)).not.toContain('synthetic-log-must-not-appear');
    expect((await db.query('SELECT count(*)::int AS count FROM "User"')).rows).toEqual([{ count: 1 }]);
  } finally { await db.close(); }
}, 30000);

it('reports real catalog RLS, policy, valid-index, and trigger markers', async () => {
  const db = new PGlite();
  try {
    await db.exec(`CREATE TABLE "PaperTrade" (id text, "userId" text, "createdAt" timestamp);
      ALTER TABLE "PaperTrade" ENABLE ROW LEVEL SECURITY;
      ALTER TABLE "PaperTrade" FORCE ROW LEVEL SECURITY;
      CREATE POLICY synthetic_policy ON "PaperTrade" USING (true);
      CREATE INDEX "PaperTrade_userId_createdAt_id_idx" ON "PaperTrade" ("userId", "createdAt", id);
      CREATE TABLE "PaperTradeFill" (id text);
      CREATE FUNCTION maintain_paper_history() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
      CREATE TRIGGER paper_history_ledger AFTER INSERT ON "PaperTradeFill" FOR EACH ROW EXECUTE FUNCTION maintain_paper_history();`);
    const result = await inspect(db);
    expect(result.tables.find(table => table.name === 'PaperTrade')).toMatchObject({ present: true, rls: true, force_rls: true, policy_names: ['synthetic_policy'] });
    expect(result.index_markers.find(index => index.name === 'PaperTrade_userId_createdAt_id_idx')).toMatchObject({ present: true, valid: true });
    expect(result.paper_ledger_trigger).toEqual([{ name: 'paper_history_ledger', function_name: 'maintain_paper_history', enabled_mode: 'O', security_definer: false }]);
    expect(result.baseline_eligibility_verified).toBe(false);
  } finally { await db.close(); }
}, 30000);
