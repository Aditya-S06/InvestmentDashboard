# Deployment security verification - operator runbook

Updated October 28, 2026. Run from the repository root against staging or a dedicated synthetic test environment. No staging or commits are part of verification. Share only sanitized results, without credentials, cookies, private request headers, or real customer rows.

## Completed evidence

The October 28 local rerun passed 284 Vitest tests across 31 files, plus 9 PostgreSQL-process harness tests. One real Python bridge test was deliberately filtered from this local rerun because it already passed in the operator terminal. TypeScript, targeted ESLint, and PostgreSQL harness syntax passed. The 11 PowerShell snippets and one browser JavaScript snippet below also passed syntax checks; deployment commands were not executed. Independent-worker tests include a sixteen-worker quota burst, a sixteen-worker supervisor burst admitting exactly two supervisors, and retained reservations after a worker exits.

Earlier operator results: the PostgreSQL 18 isolated harness passed the 100,000-fill migration, index plan, independent serializable conflict/retry and reconciliation, rollback, immutable ledger, cascade and shutdown. Python report-limit tests passed 3/3; the real checkpoint lease test passed 1/1. These results do not establish target deployment migration status.

The new 512-request local filesystem calibration measured approximately 2.52 ms p50, 4.78 ms p95, 6.17 ms p99, and 15.48 ms maximum. It ran alongside other checks. It measures sequential limiter overhead only; do not use it to set application throughput or production limits. Limits were unchanged. A read-only probe of http://127.0.0.1:3000 returned ECONNREFUSED; application smoke/load checks were not run.

## 1. Verify and apply the target migration

Use the target environment's reviewed operator credentials. The existing scripts/operator-env.cjs loads .env.migrations for maintenance commands; configure that file through your normal private workflow if needed. Do not share its contents. First run:

```powershell
node --require ./scripts/operator-env.cjs node_modules/prisma/build/index.js migrate status
```

Read the output even if the command returns nonzero: pending migrations can cause a nonzero status. Confirm the intended target database and all pending migrations. The aggregate migration is named 20261026000000_paper_history_aggregates. If it is already applied, do not reapply the SQL manually. If Prisma reports an unbaselined/nonempty database, failed migrations, or migration-history drift, stop and resolve that through the reviewed database workflow. Do not use db push, migrate reset, or unreviewed migration-resolution commands.

### If migrate deploy reports P3005

The October 28 operator attempt listed all nine migrations as pending, then stopped with P3005 because the schema is not empty. Deployment has not been verified. Do not repeat deploy or mark every migration applied: table/column existence does not establish RLS, grants, restricted roles, triggers, indexes, backfill or validation effects.

Run [the metadata diagnostic](../scripts/inspect-security-migration-state.sql) against the same target. Open the SQL file and run its entire contents in that project's Supabase SQL Editor, or use your privately configured PostgreSQL service connection:

```powershell
& 'C:/Program Files/PostgreSQL/18/bin/psql.exe' -X --dbname='service=YOUR_TARGET_SERVICE' --set=ON_ERROR_STOP=on --file=scripts/inspect-security-migration-state.sql
```

To copy only the diagnostic SQL source for SQL Editor:

```powershell
Get-Content -LiteralPath scripts/inspect-security-migration-state.sql -Raw | Set-Clipboard
```

The query runs in a read-only repeatable-read transaction with five-second statement and two-second lock deadlines and returns one migration_state JSON object. It reads catalog metadata only: expected tables, RLS/policy names, selected column/index markers, restricted-role attributes and the named paper-ledger trigger. It never reads application rows, MFA/key values, migration logs, policy bodies or function bodies. Its baseline_eligibility_verified is deliberately false. Three isolated PGlite tests validate empty, partial and marker-bearing schemas; TypeScript and lint passed. No target diagnostic was run by Codex.

Share the migration_state object (or diagnostic error). This first-pass inventory does not prove exact migration equivalence. Use it to identify schema/security effects needing a fuller comparison or repair on a disposable clone before preparing a specific baseline/reconciliation plan. Preserve the existing migration files and data. migrate resolve --applied records history and makes Prisma skip SQL; it does not install missing changes. No resolve/reset/push command is part of this diagnostic step.

Back up the target database, rehearse pending migrations on a disposable copy, and stop old application workers/paper writes during the maintenance window. The aggregate migration takes write-blocking locks and validates the historical ledger. Then run:

```powershell
node --require ./scripts/operator-env.cjs node_modules/prisma/build/index.js migrate deploy
if ($LASTEXITCODE -ne 0) { throw 'Migration failed; do not start the new app.' }
node --require ./scripts/operator-env.cjs node_modules/prisma/build/index.js migrate status
```

migrate deploy applies ALL pending migrations, not just the aggregate migration. Expected final status: database schema up to date, including the named aggregate migration. If ledger reconciliation fails, keep writes stopped and reconcile the source ledger; do not bypass the validation.

Create a synthetic paper account/trade through the app after deployment. Use its owner/trade IDs for the read-only plan check. Configure a PostgreSQL service for this target outside Codex using your normal credentials, then replace the three nonsecret placeholders below:

```powershell
& 'C:/Program Files/PostgreSQL/18/bin/psql.exe' -X --dbname='service=YOUR_TARGET_SERVICE' --set=ON_ERROR_STOP=on --set=owner_id=SYNTHETIC_OWNER_ID --set=trade_id=SYNTHETIC_TRADE_ID --file=scripts/verify-paper-history-plans.sql
```

Expected: queries return successfully, result limits remain 101/201/5001, and inconsistent_trade_count is 0 for the synthetic owner. Assess index plans on representative large histories; small tables may correctly choose sequential scans. The operator role passing this check does not establish runtime-role permissions: also perform paper operations through the application.

## 2. Verify shared coordination storage

All workers must use common persistent backing storage for ORACLE_WORK_RATE_LIMIT_DIR and ORACLE_PROCESS_ADMISSION_DIR. Workers coordinating the same Desk artifacts must also share the appropriate DESK_DATA_ROOT. Windows paths below are examples; replace them with actual mounted paths. Two hosts may use different mount path strings for the same storage.

For terminal-started app workers, set these before starting EACH worker. For a service/container deployment, set the equivalent settings in the actual service/container configuration; setting them only in an unrelated terminal does not configure the app.

```powershell
$env:ORACLE_WORK_RATE_LIMIT_DIR = 'C:/oracle-shared/work-rate-limits'
$env:ORACLE_PROCESS_ADMISSION_DIR = 'C:/oracle-shared/process-admission'
$env:DESK_DATA_ROOT = 'C:/oracle-shared/desk'
```

Verify shared visibility from the actual worker hosts/containers. The following probe uses only newly created files and never touches live lock/state files.

On worker A, set $rateDir and $processDir to its real mount paths, then run:

```powershell
$rateDir = 'C:/oracle-shared/work-rate-limits'
$processDir = 'C:/oracle-shared/process-admission'
$probeId = 'security-probe-' + [guid]::NewGuid().ToString('N')
foreach ($dir in @($rateDir, $processDir)) {
  if (-not (Test-Path -LiteralPath $dir -PathType Container)) { throw 'Configured storage is missing' }
  $probe = Join-Path $dir $probeId
  New-Item -ItemType Directory -Path $probe -ErrorAction Stop | Out-Null
  Set-Content -LiteralPath (Join-Path $probe 'from-a.txt') -Value $probeId -NoNewline
}
$probeId
```

On worker B, set $rateDir/$processDir to B's corresponding mounts and copy the printed nonsecret probe ID:

```powershell
$probeId = 'COPY_THE_PROBE_ID_FROM_A'
foreach ($dir in @($rateDir, $processDir)) {
  $probe = Join-Path $dir $probeId
  if ((Get-Content -LiteralPath (Join-Path $probe 'from-a.txt') -Raw) -ne $probeId) { throw 'Shared visibility failed' }
  Set-Content -LiteralPath (Join-Path $probe 'from-b.txt') -Value $probeId -NoNewline
}
```

Back on A, confirm B's writes and remove ONLY the probe files/directories:

```powershell
if ($probeId -notmatch '^security-probe-[a-f0-9]{32}$') { throw 'Invalid probe ID' }
foreach ($dir in @($rateDir, $processDir)) {
  $probe = Join-Path $dir $probeId
  if ((Get-Content -LiteralPath (Join-Path $probe 'from-b.txt') -Raw) -ne $probeId) { throw 'Round-trip visibility failed' }
  Remove-Item -LiteralPath (Join-Path $probe 'from-a.txt')
  Remove-Item -LiteralPath (Join-Path $probe 'from-b.txt')
  [System.IO.Directory]::Delete($probe, $false)
}
```

Repeat for other hosts. Visibility alone does not prove filesystem atomicity. Confirm the storage provider supports strongly consistent atomic mkdir/rename, and exercise the existing independent-worker tests on that filesystem. Run these from the checkout on a worker host, with the actual storage paths above:

```powershell
$savedTemp = $env:TEMP; $savedTmp = $env:TMP; $savedTmpdir = $env:TMPDIR
try {
  foreach ($case in @(
    @{ Dir = $rateDir; Test = 'lib/security/shared-work-rate-limit.test.ts' },
    @{ Dir = $processDir; Test = 'lib/security/process-admission.test.ts' }
  )) {
    $env:TEMP = $case.Dir; $env:TMP = $case.Dir; $env:TMPDIR = $case.Dir
    node node_modules/vitest/vitest.mjs run $case.Test --configLoader runner
    if ($LASTEXITCODE -ne 0) { throw 'Shared-filesystem concurrency test failed' }
  }
} finally {
  $env:TEMP = $savedTemp; $env:TMP = $savedTmp; $env:TMPDIR = $savedTmpdir
}
```

These tests use their own temporary subdirectories and explicit synthetic child environments. They test local processes against the real mounted filesystem; combine them with the cross-host visibility checks and actual requests routed to both workers. Never delete live limiter state or process reservations to make tests pass.

## 3. Build and start the application

Run outside Codex because these commands load your real app configuration. After the target migration succeeds:

```powershell
npm run build
if ($LASTEXITCODE -ne 0) { throw 'Build failed; do not start the new app.' }
npm run start -- --port 3000
```

For a local two-worker staging rehearsal, use another terminal with the SAME coordination settings and run npm run start -- --port 3001. This starts two workers of the same built checkout, not a second dev server. For deployed services, use the existing reviewed deployment process. Wait for readiness; do not start a second process on an occupied port.

From another terminal, check unauthenticated API rejection. Replace the base URL for the target or repeat against each worker. curl -q ignores local curl configuration; no cookies or credentials are supplied:

```powershell
$baseUrl = 'http://127.0.0.1:3000'
foreach ($path in @('/api/paper/trades?limit=1', '/api/desk/runs', '/api/health')) {
  Write-Output $path
  curl.exe -q --silent --show-error --output NUL --max-time 10 --write-out 'status=%{http_code} seconds=%{time_total}\n' ($baseUrl + $path)
}
```

Expected: 401 or 403, without running protected work. A redirect is not a substitute for checking the actual API authentication contract. No successful authenticated read or application capacity claim follows from this unauthenticated check.

## 4. Authenticated smoke and bounded read load

Sign in through the normal UI with a synthetic user. Do not extract session cookies or paste tokens into terminal commands. Authenticated checks require that signed-in browser session; the terminal-only unauthenticated check above cannot replace them.

Using existing synthetic fixtures, verify paper list/details/history, one fill then reduce/close, and a report's summary/full/ticker/section views. Check an explicitly unavailable oversized report and its ZIP report-status.json entry. With a second synthetic owner, verify ownership rejection without data disclosure. Use only paper trading; do not open live broker order controls.

For bounded read-only request timing, open the signed-in staging app's browser console and run this snippet. It sends 30 requests to the bounded paper listing (limit=1), at concurrency 1/2/4; logs only status, duration and Retry-After, not response content or authentication state. Each request has a ten-second deadline. Further stages stop on an unexpected status. This measures complete HTTP response latency, not final UI rendering or production peak capacity.

```javascript
await (async () => {
  if (!confirm('Run 30 read-only requests against this staging app?')) return;
  const percentile = (values, p) => values[Math.ceil(values.length * p) - 1];
  for (const concurrency of [1, 2, 4]) {
    const results = [];
    let issued = 0;
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (issued < 10) {
        issued++;
        const start = performance.now();
        const response = await fetch('/api/paper/trades?limit=1', {
          credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(10000),
        });
        await response.arrayBuffer();
        results.push({ status: response.status, ms: performance.now() - start,
          retryAfter: response.headers.get('Retry-After') });
      }
    }));
    const durations = results.map(r => r.ms).sort((a, b) => a - b);
    console.log({ concurrency, requests: results.length,
      p50Ms: percentile(durations, 0.50), p95Ms: percentile(durations, 0.95),
      p99Ms: percentile(durations, 0.99), statuses: results.map(r => r.status),
      retryAfter: results.filter(r => r.status === 429 || r.status === 503).map(r => r.retryAfter) });
    if (results.some(r => r.status !== 200)) throw new Error('Stop and inspect the sanitized status/timing results');
  }
})();
```

Only 10 samples are taken per stage, so tail percentiles are exploratory. For the actual capacity run, agree on expected traffic, duration, maximum concurrency and acceptable latency/error rates first, then collect sustained staging measurements at that traffic. One user's low-volume read probe cannot exhaust or prove the deployment-wide bucket.

## 5. Remaining staging acceptance and tuning

Route synthetic traffic through the real load balancer to multiple workers. Verify shared per-user and deployment request quotas, 429/503 Retry-After, recovery after refill, streamed oversized bodies and stored oversized rows returning 413 without partial writes, and cancellation during helper saturation. Exercise the deployment bucket with multiple synthetic users under a bounded agreed load; do not lower/bypass auth, rate, trading, or audit controls to generate traffic.

Perform two simultaneous PAPER fills on the same synthetic account through separate app workers, then inspect account cash, trade qty, historyOpenQty/historyClosedQty/historyMaxQty/historyLastAt, and the fill ledger in the operator's database UI. Check rollback/retry reconciliation and the plan script's consistency count. The isolated psql SERIALIZABLE test already passed, but it does not establish deployed app retry behavior. Do not repeatedly submit a failed or ambiguous mutation without checking whether it committed.

At expected peak load, record request p50/p95/p99, status counts and overload/retry rates, worker CPU/RSS, database query duration and lock waits, helper/supervisor counts and external-provider quota use. A Windows process overview can be collected without command lines or environment values:

```powershell
Get-Process -Name node,postgres,python -ErrorAction SilentlyContinue | Select-Object Id,ProcessName,CPU,@{Name='WorkingSetMiB';Expression={[math]::Round($_.WorkingSet64 / 1MB, 1)}}
```

CPU here is cumulative process CPU seconds, not instantaneous utilization. Use your deployment/DB monitoring for sustained CPU percentage, query latency, lock waits, and process counts. Report the app version, worker count, storage topology, workload and sampling duration with the measurements. Keep capacities unchanged until the measured bottleneck and acceptable operating headroom are established. Any tuning needs another normal-load and saturation run before acceptance.

### Detailed first-eight baseline comparison (next operator step)

The latest target metadata shows all 22 application tables and identity markers, but no Prisma migration-history table and none of the ninth migration's history columns, indexes or ledger trigger. This is consistent with the first eight migrations, but does not prove their definitions or grants match.

Open scripts/compare-security-baseline.sql and paste the entire file into the same project's Supabase SQL Editor. It runs inside a read-only transaction and rolls back; it does not read application rows or write migration history. Share only its baseline_comparison JSON result. It compares 5,432 metadata entries generated offline by replaying the exact first eight migration files in PGlite: columns/default fingerprints, constraints, indexes, RLS/policy fingerprints, enums, effective table/column/type grants, PUBLIC table/column ACLs, and restricted-role flags/memberships. Results contain object names and issue categories, with a 100-difference output cap.

A zero difference_count is a useful prerequisite, not automatic authorization to baseline: PostgreSQL deparser differences can cause fingerprint mismatches, and this does not establish operational login configuration or absence of unrelated database objects. Resolve reported differences before marking existing migrations applied. Never mark 20261026000000_paper_history_aggregates applied based on these results; its SQL is genuinely absent on the target.

Regenerate only after migration source changes with node scripts/generate-security-baseline.mjs. The generator uses an in-memory synthetic database and does not load environment files. The generated SQL embeds source hashes for provenance. The regression tests use synthetic schemas only.


October 28 target operator result: the detailed first-eight comparison returned compared_objects=5432, difference_count=0, differences=[], differences_truncated=false. This supports baselining precisely the first eight migrations in the verified target. The diagnostic retains baseline_eligibility_verified=false by design; it does not authorize or execute writes. The ninth paper-history migration remains absent per the prior inventory and must be deployed, never marked applied. Next operator actions: record the eight verified migrations with migrate resolve --applied, check that only 20261026000000_paper_history_aggregates remains pending, then deploy during a maintenance window after backup/rehearsal. No target command has been executed by Codex.
