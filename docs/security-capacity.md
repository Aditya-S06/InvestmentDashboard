# Security capacity and deployment checks

Updated October 29, 2026. Local implementation and synthetic verification do not constitute production deployment verification. Do not stage or commit as part of running these checks.

## Current budgets

Authenticated request buckets refill continuously over one minute. Per-user / deployment burst capacities are: reviews 12/240; checkpoints 20/200; charts 30/300; other market reads 120/1200; paper reads 120/1200; paper writes 30/300; paper exports 2/20; full Desk reports 60/600; Desk summaries 240/2400. A user bucket rejects with 429; exhausted deployment capacity rejects with 503. Both include Retry-After. Production buckets and explicitly injected test backends share one token-policy implementation. Denied requests do not rewrite saved quota state. Production buckets persist under .data/work-rate-limits and coordinate through atomic per-scope filesystem locks. Workers sharing that directory consume one quota. User keys are SHA-256 hashes of authenticated server-side IDs. Each scope retains at most 4,096 users and a 1 MiB state file; idle fully refilled users are removed. Clock rollback cannot mint extra tokens.

For separate checkouts, containers, or hosts, set ORACLE_WORK_RATE_LIMIT_DIR to the same persistent filesystem with strongly consistent atomic mkdir and rename semantics. Independent filesystems provide independent quotas. This mount/configuration must be verified during deployment; source changes cannot establish it remotely. Lock contention, unavailable storage, malformed state, or oversized state returns 503 without admitting work. There is no wait queue or TTL-based lock stealing. A worker killed while holding a lock can leave that scope unavailable. Stop all workers, verify no limiter writer remains, wait at least one full minute since the last admitted request, then remove only the affected lock/state files under the configured limiter directory and restart. Do not clear state during live traffic to bypass throttling. Preserve state across deployments; coordinate policy reductions with this maintenance recovery if old saved balances exceed the new capacity. An ingress policy can provide an additional outer ceiling.

Desk serialized UTF-8 JSON is limited to 4 MiB per ticker, 12 MiB for a run, 13 MiB for a supervisor snapshot, 16 MiB for the stored legacy-compatible state, and 17 MiB for responses/downloads. Params and error metadata have a 64 KiB cap. Oversized reports are explicitly unavailable; original artifacts remain. They are never silently truncated or presented as complete. ZIP downloads identify unavailable reports in report-status.json.

Use GET /api/desk/runs/RUN_ID?ticker=AAPL for one ticker. Add section=market_report (or sentiment_report, news_report, fundamentals_report, investment_plan, trader_investment_plan, trader_investment_decision, final_trade_decision, investment_debate_state, risk_debate_state) for one section. Section retrieval requires a ticker and runs the projection inside PostgreSQL. Summary polling never hydrates full reports.

Paper bodies have a 256 KiB streamed byte limit, including when Content-Length is absent or dishonest. Text fields and individual JSON snapshots have a 64 KiB UTF-8 limit; existing character-length validation still applies. JSON nesting is limited to 32. Paper JSON responses have a 4 MiB limit. Depth is checked before recursive serialization, including for legacy stored JSON, so excessive nesting returns 413 without exhausting the call stack. Single-trade GET requests preflight a 2 MiB source-row limit in PostgreSQL before fetching the row, with owner scope and retrieval in the same repeatable-read snapshot. Legacy-row preflight also covers ordinary trade PATCH, ENTRY/ADD, and paper-review upserts/edits. REDUCE/EXIT use accounting projections without narrative hydration or narrative byte checks and return an explicit scalar response. An allowlisted clearing-only operation repairs optional legacy fields without reading them. Other oversized/deep results roll back within the transaction. PATCH rereads, validates and writes in one Serializable transaction; retries recompute risk from fresh state. Delete/reset paths select bounded scalar metadata or counts and do not hydrate legacy text/JSON.

Paper exports require at most 200 trades, 2,000 fills, and 2 MiB of source JSON within a repeatable-read snapshot; CSV output has an 8 MiB cap. The preflight reads at most 201 trades and 2,001 fills. An oversized export returns 413 without returning a partial export. GET /api/paper/export?from=2026-01-01&to=2026-02-01 selects trades by creation date; from is inclusive and to is exclusive. Every fill for each selected trade is included, so a trade with more than 2,000 fills still requires an operator export. Analytics accepts at most 5,000 trades and 2 MiB of projected financial/grouping data (excluding unrelated notes and snapshot keys); use a smaller from/to range on 413. Preflight and data retrieval share a snapshot and a five-second statement timeout; the transaction timeout is ten seconds.

Paper fill accounting uses maintained exact Decimal totals for closed/open/max quantity and latest fill time. The database trigger updates these inside the fill transaction and rejects modifications/deletions of existing fills, except parent cascade deletion. Serializable fill conflicts retry only confirmed Prisma P2034 rollbacks, at most three attempts. Other errors are not replayed. Exhausted conflict retries return 409.

## Shared process coordination

All market, paper-market, Webull, and YouTube Python helpers share eight slots. Desk checkpoint helpers use that same pool. Desk snapshot/cancel controls share two slots, with snapshots limited to slot 1 and cancellation allowed to use either slot; detached Desk supervisors have two separate slots. These are additional to existing per-user chart/checkpoint admission. Helper timeouts hard-terminate the direct child, and a slot is released only on child close. Existing Desk process containment and ownership fencing remain in effect. No broker actions should be used for capacity testing.

Reservations use atomic directory creation under .data/process-admission. Every worker for one deployment MUST use the same directory and filesystem. For different checkouts or hosts, configure ORACLE_PROCESS_ADMISSION_DIR to one persistent, writable shared filesystem with strongly consistent atomic mkdir semantics. Separate ephemeral container filesystems provide separate limits. This mechanism does not claim cross-host process-tree termination.

Reservations deliberately have no time-based expiry or PID-based reclamation. A killed Node worker can leave an occupied slot even after its child exits. Do not delete a reservation to clear a busy response while the deployment is running. To recover: stop incoming work, stop every Node worker, stop/verify termination of all helper and detached supervisor process trees on every deployment host, then remove only the process-admission directory, and restart. Follow existing Desk interrupted-run reconciliation; never replay an interrupted graph automatically. Storage failures deny admission. Monitor occupied slots and 503 rates; persistent occupancy after a crash requires this recovery procedure.

## Migration and rollout

Run secret-dependent commands yourself outside Codex. Never paste connection strings or credentials into the conversation.

1. Back up the database and rehearse against a disposable copy with synthetic data. Confirm runtime database roles have the permissions required by the new trigger.
2. Schedule a maintenance window and stop paper writes and old application workers. Apply prisma/migrations/20261026000000_paper_history_aggregates/migration.sql using the normal reviewed migration workflow. It takes write-blocking locks while backfilling and building indexes. It rolls back on ledger disagreement or negative intermediate quantity. Reconcile the source ledger if it fails; do not skip its checks.
3. Generate the Prisma client and deploy this application version only after the migration succeeds. The old schema cannot serve the new application. Do not revert the schema while this application is running.
4. Configure a common process reservation directory for all workers and verify filesystem permissions/atomicity. Set ingress request budgets for the expected worker count.
5. Start the deployment, verify a synthetic paper fill changes trade quantity and historyOpenQty consistently, and verify closing/reducing updates historyClosedQty/historyMaxQty/historyLastAt. Verify parent deletion on a synthetic unfilled trade and reject cross-owner requests.
6. Exercise full, ticker, and section reports; test unavailable legacy reports and incomplete ZIP markers. Verify 429/503 Retry-After handling and 413 errors in the UI. Check that cancellation remains available during helper saturation.
7. Run the read-only plan script below on synthetic fixture IDs. Confirm index seeks and bounded result rows. Run two simultaneous synthetic fills on one account through two app workers, verify serializable conflicts/retries, and reconcile account cash, trade quantity, and fill ledger afterward. PGlite tests cannot prove real multi-connection conflict behavior.
8. Run the Python checks below, then a production build and smoke tests in your normal deployment environment. Observe CPU, RSS, database query latency, lock waits, error rate, active processes, and provider quota consumption under expected traffic before increasing any limits. Baseline defaults are conservative admission ceilings, not measured production capacity.

## Reproducible verification

The Vitest configuration disables env-file loading. The database tests use isolated in-memory PGlite (provided by the installed Prisma toolchain); no deployed database or real provider is contacted.

```powershell
node node_modules/vitest/vitest.mjs run test/paper-history-db.test.ts lib/desk/report-store.test.ts lib/security/process-admission.test.ts lib/paper/limits.test.ts lib/paper/export.test.ts lib/paper/service.test.ts lib/paper/transaction.test.ts lib/paper/history.test.ts lib/paper/read-trade.test.ts lib/paper/review-mutation.test.ts lib/paper/analytics.test.ts lib/security/shared-work-rate-limit.test.ts --configLoader runner
node node_modules/typescript/bin/tsc --noEmit --incremental false
```

Synthetic checks include a 100,000-fill migration, exact fractional aggregates, rejected ledger mutations, failed-migration rollback, transaction rollback, index plans, owner/date isolation, oversized stored reports, and a sixteen-worker burst admitting exactly two supervisors.

Run Python checks yourself with a working interpreter. These tests use standard-library synthetic fixtures.

```powershell
.\TradingAgents\.venv\Scripts\python.exe -I -S test/test_desk_report_limits.py
```

Use scripts/verify-paper-history-plans.sql through an operator-configured psql session, supplying owner_id and trade_id for synthetic fixtures. Do not run it against an arbitrary customer history or share unsanitized plans. Real database conflict testing, Python integration, production load tuning, build, and deployed smoke verification remain operator checks until their sanitized results have been reviewed.

## Latest local validation

October 26, 2026: the final security/capacity regression suite passed 230 tests across 25 files, with the real-Python checkpoint lease bridge test explicitly excluded because its interpreter is inaccessible. TypeScript and targeted ESLint passed without errors or warnings. Tests include PGlite execution of byte guards and oversized-mutation rollback, review preflight rejection, large synthetic analytics/history fixtures, and independent-worker quota sharing. The isolated real-PostgreSQL script passed JavaScript syntax checking but could not start its server; do not count it as a passing database integration test.

## Operator checks still required

**Current PostgreSQL status (October 27, 2026): PASS, operator-run PostgreSQL 18 isolated verification.** The final success JSON confirms 100,000-fill migration/totals, the bounded-history index plan, two independent connections, serialization conflict 40001 and reconciled retry, rollback, immutable ledger, and cascade deletion. Success was printed after temporary-server shutdown and cleanup. This verifies the synthetic harness; applying the migration to the application database and deployed multi-worker/load checks remain separate operator tasks. Earlier host-startup and CRLF failures below are historical and are superseded by this successful run.

A local PostgreSQL 18 installation was found. The verification harness now supplies COMSPEC and Windows system paths in its explicit clean environment; initdb succeeds after this correction. In the Codex host context, pg_ctl still fails with Windows restricted-token error 87, including outside the sandbox. Real-server verification remains blocked here. The following script creates an isolated loopback-only temporary cluster with trust authentication and synthetic data; it never reads app configuration or credential stores. It exercises the actual aggregate migration over 100,000 fills, an index plan, two independent Serializable connections, a confirmed 40001 rollback/retry, cash/quantity/ledger reconciliation, immutability, and cascade deletion. It must pass outside this restricted host context before claiming real PostgreSQL verification. It does not apply the migration to the deployed application database.

```powershell
node scripts/verify-security-postgres.mjs "C:\Program Files\PostgreSQL\18\bin"
node scripts/verify-security-capacity.mjs
node node_modules/vitest/vitest.mjs run lib/desk/checkpoints.test.ts --configLoader runner --testNamePattern "holds the OS lock"
```

Operator verification completed October 28: the standard-library Python report-limit suite passed 3/3 tests, and the actual Node/Python checkpoint lease test passed 1/1 (11 unrelated tests filtered/skipped). This verifies same-worker admission, independent-helper OS-lock contention, preservation of the checkpoint while locked, and successful clearing after release. These operator results supersede the earlier host-side interpreter access blocker for the planned Python integration checks.

The filesystem calibration passed 512 synthetic requests retaining 512 users: approximately 1.9 ms median, 2.6 ms p95 and 3.1 ms p99 admission overhead on this machine. These are sequential filesystem timings, not application throughput or production capacity. Separate tests cover a sixteen-worker quota burst and a sixteen-worker supervisor burst. Existing quotas were retained because production provider latency, database load and hardware were not measured.

Production smoke/load acceptance must be performed against an app started outside Codex with the operator's normal configuration. Use synthetic users and paper trades; never issue live broker orders. Verify two app workers consume the same user/deployment quotas, 429/503 include Retry-After, regular reads recover after refill, report/section/download limits reject without truncation, oversized paper updates leave balances/ledger unchanged, and cancellation stays available during helper saturation. At expected peak concurrency, record request p50/p95/p99, error/overload rates, CPU/RSS, database latency/lock waits and process counts. Raise quotas only when those measurements show headroom; retest both normal load and saturation. A successful synthetic fixture suite is not a deployed smoke/load result. Share only sanitized results, without credentials, session cookies, headers, or real customer rows.

The Windows harness captures both stdout and stderr and reports hexadecimal native exit status. Cleanup preserves the original startup error. If shutdown cannot be confirmed, it retains the synthetic temporary cluster and prints its location rather than deleting potentially active storage. Harness regression checks: `node --test scripts/security-postgres-process.test.mjs` (9 passed), JavaScript syntax check, and targeted lint passed.


The harness prints the synthetic directory and each phase immediately, with a heartbeat every 10 seconds. Command deadlines are 60 seconds for initialization, 40 seconds for startup, 60 seconds per SQL client, and 25 seconds for each concurrent client (including time after READY). PostgreSQL also enforces 45-second statement, 5-second lock, and 20-second idle-transaction limits. Verification has a 180-second overall deadline plus a separate 20-second shutdown allowance. Completion follows process exit with a bounded output drain, so inherited pipe handles cannot hold it open indefinitely.

Press Ctrl+C once to cancel verification and allow bounded cleanup. If shutdown is uncertain, use only the printed pg_ctl command scoped to that synthetic data directory; do not stop unrelated PostgreSQL processes or remove active data. An interrupted initialization is retained conservatively. A forced terminal close may prevent cleanup. A prior interrupted run is not a verification pass. Regression tests cover inherited open pipes, stalled clients, readiness failure, cancellation, and the client deadline after READY.


Earlier October 27 operator run (superseded by the successful rerun): PostgreSQL started and the script passed the 100,000-fill migration/totals, index-plan, and serialization-conflict checks. Reconciliation returned the expected quantities (1.500000), cash (950.000000), and fill count (3), but Windows CRLF separators caused a strict string comparison failure. SQL output now normalizes CRLF to LF before assertions; numeric contents and other whitespace remain unchanged. Nine harness tests pass, including the exact reported output and a mismatched-balance rejection. The subsequent operator rerun completed rollback, ledger immutability, cascade deletion, and final success after shutdown. The real PostgreSQL synthetic verification is now passed.


October 28 Python verification: operator report-limit run passed all three tests. The checkpoint integration run reached the real helper but failed an obsolete /busy/ assertion because the newer per-user admission guard correctly rejected the rival first with DeskCheckpointBusy (429). Updated the test to assert the admission error by type/status, launch a bounded independent Python helper against the same synthetic user directory to exercise actual OS-lock contention, verify the checkpoint stays intact, then verify deletion succeeds after release. The bridge test uses an explicit synthetic child environment. Local route/admission checks: 28 passed. The subsequent operator run passed the actual Python bridge test (1 passed, 11 filtered/skipped; 402 ms). Planned Python integration verification is complete: report limits 3/3 and real checkpoint lease 1/1.


## October 28 local verification rerun

284 Vitest tests passed across 31 files, plus 9 PostgreSQL harness tests. One real Python bridge case was deliberately excluded from the local rerun and is already operator-verified as passed. TypeScript, targeted ESLint, and harness syntax passed. The 512-request synthetic filesystem calibration measured approximately 2.52 ms p50, 4.78 ms p95, 6.17 ms p99, and 15.48 ms maximum while other checks were running. This is local admission overhead, not production throughput; limits remain unchanged. A read-only local app probe returned ECONNREFUSED at 127.0.0.1:3000. No target migration, production build, real app smoke/load run, or deployment capacity tuning was performed.

Use [the deployment verification runbook](security-deployment-verification.md) for operator migration status/deploy commands, read-only query-plan checks, shared-storage visibility/concurrency checks, build/start commands, unauthenticated probes, bounded signed-in read measurements and remaining multi-worker acceptance criteria.


## Target migration-history blocker - October 28

Operator status listed all nine migrations pending; deploy stopped with P3005 (nonempty schema). Target deployment is not verified; no baseline/resolve command has been run by Codex. scripts/inspect-security-migration-state.sql provides a bounded catalog-only read-only diagnostic for operator SQL Editor or psql. It reports table/RLS/policy/column/index/role/trigger markers without application rows or secrets and explicitly does not prove baseline eligibility. Three new PGlite diagnostic tests, TypeScript, and targeted lint passed. Follow the P3005 runbook section before further deployment; do not mark all nine migrations applied.

## October 29 quality-review capacity changes

Paper reviews now return 10 rows per keyset page and at most 64 KiB of serialized JSON per narrative field. Position valuation supports at most 500 positions and 32 symbols per request; overflow returns an explicit 413 without partial book totals. Cash/positions come from one database snapshot. Quote scheduling uses four concurrent calls per admitted request and a 30-second scheduling window, with the shared eight-helper ceiling still enforced. Active children finish or hit their own deadline; the window is not a hard response timeout. Shared saturation returns 503/Retry-After. These defaults live in lib/paper/limits.ts and require staging measurements.

The separate historical accounting contract permits 18,300 calendar days and 18,301 daily bars; public chart policy is unchanged. Missing endpoints or gaps over seven days are unavailable, including long trading halts. No real-provider timing/coverage or production capacity measurements were obtained in this pass.

The October 29 focused suite passed 162 tests across 29 files and TypeScript passed. See the main security record for R1-R10 evidence and the extended Python test command. No staging, commits, deployment, or Redis work was performed.

## October 29 efficiency verification

The subsequent efficiency suite passed 218 tests across 34 files, and TypeScript passed. Rate admission now shares one policy across explicit memory and filesystem backends; denied filesystem requests avoid rewriting state. Report retrieval computes its JSON projection once (the synthetic query plan has one JSON array expansion instead of three). Analytics reads only calculation fields and groups rows in linear passes. Snapshots can occupy only control slot 1, leaving slot 0 available for cancellation within the existing two-process ceiling. Restart all older workers together when deploying this slot policy.

The new eight-worker synthetic benchmark retained 1,024 users. Its 1,024-request burst admitted 49 requests and rejected 975 with 503 due to scope-lock contention; p95 admission latency was 2.21 ms. The denied burst returned 62 quota rejections and 450 busy responses, with no admissions or persisted-state changes. Quota survived a worker restart. These measurements expose contention, not proven production capacity; quotas remain unchanged. Redis is not implemented. A backend change remains dependent on deployment topology and shared-storage measurements.

Run the bounded benchmark on the deployment machine, optionally pointing it at an existing shared-storage parent. It creates and cleans up only its own synthetic subdirectory:

```powershell
node scripts/verify-security-capacity.mjs
node scripts/verify-security-capacity.mjs "D:\your-shared-storage"
```

The earlier report-limit and checkpoint-lease Python checks passed in the operator's terminal. Additional budget, checkpoint, and lifecycle integration checks remain to be run with the installed Python dependencies:

```powershell
.\TradingAgents\.venv\Scripts\python.exe -I -m unittest discover -s test -p "test_desk_budgets.py" -v
.\TradingAgents\.venv\Scripts\python.exe -I -m unittest discover -s test -p "test_desk_checkpoints.py" -v
.\TradingAgents\.venv\Scripts\python.exe -I -m unittest discover -s test -p "test_desk_lifecycle.py" -v
```

Application smoke/load tests, target migration verification, cross-host coordination, and production capacity tuning still require the operator deployment checks above. Local synthetic results do not close those checks.
