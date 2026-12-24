// Offline only: replay repository migrations into an in-memory synthetic database.
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
export const migrationNames = [
  "20260719030000_init_supabase",
  "20260719075548_enable_rls_prisma_tables",
  "20260726000000_personal_journal",
  "20260815000000_webull_trading",
  "20260820000000_harden_rls_journal_broker",
  "20260910000000_trading_desk_runs",
  "20261011000000_shared_auth_rate_limit",
  "20261012000000_database_identity_hardening"
];
const root = new URL('../',import.meta.url);
export async function buildBaseline() {
 const db = new PGlite();
 try {
  await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; SET search_path = public, pg_catalog;');
  const provenance=[];
  for (const name of migrationNames) {
   const source=await readFile(new URL('prisma/migrations/'+name+'/migration.sql',root),'utf8');
   provenance.push({name,sha256:createHash('sha256').update(source).digest('hex')});
   await db.exec(source);
  }
  const tables=(await db.query("SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname='public' ORDER BY tablename")).rows.map(r=>r.tablename);
  const enums=(await db.query("SELECT typname FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname='public' AND t.typtype='e' ORDER BY typname")).rows.map(r=>r.typname);
  const quote=s=>"'"+s.replaceAll("'","''")+"'";
  const catalog=(await readFile(new URL('scripts/security-baseline-catalog.sql',root),'utf8')).replace('__TABLE_NAMES__',tables.map(quote).join(',')).replaceAll('__ENUM_NAMES__',enums.map(quote).join(','));
  const entries=(await db.query(catalog)).rows;
  const expected=Object.fromEntries(entries.map(r=>[r.key,r.value]));
  const version=(await db.query('SHOW server_version')).rows[0].server_version;
  const sql=
   '-- Generated offline from the first eight migrations; do not hand edit.\n'+
   '-- Read-only metadata comparison. Returns mismatch names, never row values or SQL bodies.\n'+
   '-- Fingerprint differences may require review across PostgreSQL versions. No automatic baseline authorization.\n'+
   '-- Expected PostgreSQL version: '+version+'\n'+
   provenance.map(p=>'-- '+p.name+' sha256 '+p.sha256).join('\n')+'\n'+
   "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;\nSET LOCAL statement_timeout='20s';\nSET LOCAL lock_timeout='2s';\nSET LOCAL search_path=public,pg_catalog;\n"+
   'WITH actual AS ('+catalog+'), expected AS (SELECT key,value FROM jsonb_each('+quote(JSON.stringify(expected))+"::jsonb)), differences AS (SELECT COALESCE(e.key,a.key) AS object, CASE WHEN e.key IS NULL THEN 'unexpected' WHEN a.key IS NULL THEN 'missing' ELSE 'definition_or_permission_differs' END AS issue FROM expected e FULL JOIN actual a USING(key) WHERE e.value IS DISTINCT FROM a.value)\n"+
   "SELECT jsonb_build_object('diagnostic_only',true,'baseline_eligibility_verified',false,'expected_migrations',8,'compared_objects',(SELECT count(*) FROM expected),'difference_count',(SELECT count(*) FROM differences),'differences',COALESCE((SELECT jsonb_agg(to_jsonb(d) ORDER BY d.object) FROM (SELECT * FROM differences ORDER BY object LIMIT 100) d),'[]'::jsonb),'differences_truncated',(SELECT count(*)>100 FROM differences)) AS baseline_comparison;\nROLLBACK;\n";
  return {db,sql,catalog,expected,provenance};
 } catch(error) { await db.close(); throw error; }
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
 const baseline=await buildBaseline();
 try { await writeFile(new URL('scripts/compare-security-baseline.sql',root),baseline.sql); console.log('Generated read-only baseline comparison for '+migrationNames.length+' migrations ('+Object.keys(baseline.expected).length+' metadata checks).'); }
 finally { await baseline.db.close(); }
}
