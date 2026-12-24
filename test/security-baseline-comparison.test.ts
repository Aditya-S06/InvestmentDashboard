import { expect, it } from 'vitest';
const generatorPath = '../scripts/generate-security-baseline.mjs';
// A dynamic path lets Node load the offline generator without a TS declaration shim.
async function fixture() { return (await import(generatorPath)).buildBaseline(); }
async function compare(db: { exec: (sql: string) => Promise<Array<{ rows: unknown[] }>> }, sql: string) {
 const results = await db.exec(sql);
 return results.flatMap(r => r.rows).find(r => r && typeof r === 'object' && 'baseline_comparison' in r) as { baseline_comparison: { difference_count: number; differences: Array<{ object: string; issue: string }>; differences_truncated: boolean } };
}
it('matches the exact first eight migrations and catches policy, grant, column and index drift', async () => {
 const { db, sql, expected, provenance } = await fixture();
 try {
  expect(provenance).toHaveLength(8);
  expect(Object.keys(expected).length).toBeGreaterThan(5000);
  expect((await compare(db, sql)).baseline_comparison.difference_count).toBe(0);
  await db.exec('DROP POLICY scoped_access ON "PaperTrade"; CREATE POLICY scoped_access ON "PaperTrade" TO oracle_runtime USING (true); GRANT SELECT ON "ApiKey" TO anon; ALTER TABLE "User" ALTER COLUMN "sessionVersion" DROP NOT NULL; DROP INDEX "AuthRateLimit_resetAt_idx";');
  const result = (await compare(db, sql)).baseline_comparison;
  expect(result.differences).toEqual(expect.arrayContaining([
   expect.objectContaining({object: 'policy/PaperTrade/scoped_access', issue: 'definition_or_permission_differs'}),
   expect.objectContaining({object: 'table_privilege/ApiKey/anon/SELECT'}),
   expect.objectContaining({object: 'column/User/sessionVersion'}),
   expect.objectContaining({object: 'index/AuthRateLimit/AuthRateLimit_resetAt_idx', issue: 'missing'}),
  ]));
 } finally { await db.close(); }
}, 30000);
it('bounds incomplete-schema output and never returns application values or definitions', async () => {
 const { db, sql } = await fixture();
 try {
  await db.exec("INSERT INTO \"User\" (id,email,password,\"updatedAt\") VALUES ('synthetic','synthetic@example.invalid','never-output-this-synthetic-value',CURRENT_TIMESTAMP);");
  const result = await compare(db, sql);
  expect(JSON.stringify(result)).not.toContain('never-output-this-synthetic-value');
  await db.exec('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  const missing = (await compare(db, sql)).baseline_comparison;
  expect(missing.difference_count).toBeGreaterThan(5000);
  expect(missing.differences).toHaveLength(100);
  expect(missing.differences_truncated).toBe(true);
 } finally { await db.close(); }
}, 30000);
