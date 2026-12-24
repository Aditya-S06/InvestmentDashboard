-- Metadata-only diagnostic for P3005. Never establishes baseline eligibility.
-- No application rows, migration logs, passwords, policy bodies or function bodies are read.
-- Paste this whole file into the target Supabase SQL Editor, or run with psql -X -f.
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '5s';
SET LOCAL lock_timeout = '2s';
WITH expected_tables(name) AS (
  VALUES
    ('Account'),
    ('ApiKey'),
    ('AuthRateLimit'),
    ('BrokerAuditLog'),
    ('BrokerOrder'),
    ('BrokerOrderFill'),
    ('DeskRun'),
    ('InsightMessage'),
    ('InsightSession'),
    ('JournalReview'),
    ('PaperAccount'),
    ('PaperTrade'),
    ('PaperTradeFill'),
    ('PersonalReview'),
    ('PersonalTrade'),
    ('PersonalTradeFill'),
    ('Session'),
    ('TradingSettings'),
    ('User'),
    ('VerificationToken'),
    ('Watchlist'),
    ('YoutubeVideoSummary')
), inventory AS (
  SELECT expected.name, cls.oid, cls.relrowsecurity, cls.relforcerowsecurity
  FROM expected_tables expected
  LEFT JOIN pg_catalog.pg_namespace ns ON ns.nspname = 'public'
  LEFT JOIN pg_catalog.pg_class cls ON cls.relnamespace = ns.oid
    AND cls.relname = expected.name AND cls.relkind IN ('r', 'p')
), expected_columns(table_name, column_name) AS (
  VALUES ('User', 'sessionVersion'), ('User', 'disabledAt'),
    ('User', 'mfaSecret'), ('User', 'mfaPendingSecret'), ('User', 'mfaPendingExpiresAt'),
    ('User', 'mfaLastCounter'), ('User', 'mfaRecoveryHashes'),
    ('PaperTrade', 'historyClosedQty'), ('PaperTrade', 'historyOpenQty'),
    ('PaperTrade', 'historyMaxQty'), ('PaperTrade', 'historyLastAt')
), column_inventory AS (
  SELECT expected.table_name, expected.column_name,
    attr.attname IS NOT NULL AS present,
    pg_catalog.format_type(attr.atttypid, attr.atttypmod) AS data_type,
    attr.attnotnull AS not_null
  FROM expected_columns expected
  LEFT JOIN inventory tab ON tab.name = expected.table_name
  LEFT JOIN pg_catalog.pg_attribute attr ON attr.attrelid = tab.oid
    AND attr.attname = expected.column_name AND attr.attnum > 0 AND NOT attr.attisdropped
), expected_indexes(name) AS (
  VALUES ('AuthRateLimit_resetAt_idx'),
    ('PaperTradeFill_tradeId_filledAt_createdAt_id_idx'),
    ('PaperTrade_userId_createdAt_id_idx'),
    ('PaperTrade_userId_status_closedAt_id_idx')
), index_inventory AS (
  SELECT expected.name, idx.indexrelid IS NOT NULL AS present,
    idx.indisvalid AS valid, idx.indisready AS ready
  FROM expected_indexes expected
  LEFT JOIN pg_catalog.pg_namespace ns ON ns.nspname = 'public'
  LEFT JOIN pg_catalog.pg_class cls ON cls.relnamespace = ns.oid
    AND cls.relname = expected.name AND cls.relkind = 'i'
  LEFT JOIN pg_catalog.pg_index idx ON idx.indexrelid = cls.oid
)
SELECT pg_catalog.jsonb_build_object(
  'diagnostic_only', true,
  'baseline_eligibility_verified', false,
  'migration_history_table_present', pg_catalog.to_regclass('public._prisma_migrations') IS NOT NULL,
  'tables', (SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
    'name', tab.name, 'present', tab.oid IS NOT NULL,
    'rls', tab.relrowsecurity, 'force_rls', tab.relforcerowsecurity,
    'policy_names', COALESCE((SELECT pg_catalog.jsonb_agg(pol.polname ORDER BY pol.polname)
      FROM pg_catalog.pg_policy pol WHERE pol.polrelid = tab.oid), '[]'::jsonb)
  ) ORDER BY tab.name) FROM inventory tab),
  'column_markers', (SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(col) ORDER BY col.table_name, col.column_name) FROM column_inventory col),
  'index_markers', (SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(idx) ORDER BY idx.name) FROM index_inventory idx),
  'role_markers', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
    'name', role.rolname, 'superuser', role.rolsuper, 'bypass_rls', role.rolbypassrls,
    'create_role', role.rolcreaterole, 'create_database', role.rolcreatedb
  ) ORDER BY role.rolname) FROM pg_catalog.pg_roles role
    WHERE role.rolname IN ('oracle_runtime', 'oracle_identity')), '[]'::jsonb),
  'paper_ledger_trigger', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
    'name', trg.tgname, 'enabled_mode', trg.tgenabled,
    'function_name', func.proname, 'security_definer', func.prosecdef
  ) ORDER BY trg.tgname)
    FROM pg_catalog.pg_trigger trg JOIN inventory tab ON tab.oid = trg.tgrelid
    JOIN pg_catalog.pg_proc func ON func.oid = trg.tgfoid
    WHERE tab.name = 'PaperTradeFill' AND NOT trg.tgisinternal AND trg.tgname = 'paper_history_ledger'), '[]'::jsonb)
) AS migration_state;
ROLLBACK;
