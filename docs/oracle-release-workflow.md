# Oracle release workflow

Companion to the [Google Cloud deployment plan](google-cloud-deployment.md). This is the design for future workflows. None of these triggers are active. Practice on a synthetic staging environment first.

## One change from idea to production

Example ticket — show a clear disconnected state when market data is unavailable. Acceptance means the chart keeps its last timestamp, reports the failure and recovers after a successful retry. Use simulated responses. Write the test before changing the component.

1. Start from updated main in a clean shared-source checkout. Create a short-lived branch such as feat/chart-disconnected. Keep unrelated work separate.
2. Implement one change with tests. Run the same offline checks as CI in an isolated fixture workspace. Review only the intended files. Stage explicit paths and inspect the staged changes, including generated client code if relevant.
3. Commit and push after owner approval. Open a PR describing the issue, approach, test evidence, UI screenshots with synthetic data, data or permission changes and rollback. Never attach raw provider output or production logs.
4. Require green checks and review before merge. Protect main against direct pushes and force pushes. For a solo project, document a self-review and use a separate manual promotion step. Add independent review when another maintainer is available.
5. Merge once. Record the merged commit, private package version and resulting image digest. Deploy that image to staging. Promote the identical digest after acceptance. Confirm the change on the domain and record the outcome.

## Pipeline definitions to implement

| Proposed file and trigger | Trust boundary | Required output |
| --- | --- | --- |
| .github/workflows/checks.yml on pull_request and protected main pushes | Disposable Linux runner, contents read, no secrets, no cloud identity, no production network, no privileged runner | Independent test, lint, typecheck, Python and fixture build results tied to the exact commit |
| deploy/cloudbuild-release.yaml on approved protected-main revision | [Cloud Build GitHub trigger](https://docs.cloud.google.com/build/docs/automating-builds/create-manage-triggers) with dedicated builder. Read private package and publish release images only. | Tested image digest, manifest, component inventory and scan results |
| deploy/cloudbuild-stage.yaml on successful trusted release | Staging-only deploy identity. Verify release provenance and allowed repository. | Staging smoke report linked to digest |
| deploy/cloudbuild-promote.yaml on manual selection of a staged digest | [Approval-gated Cloud Build trigger](https://docs.cloud.google.com/build/docs/securing-builds/gate-builds-on-approval) with production-only deploy identity | Approval, previous and new digest, deployment result and rollback record |

Use Cloud Build's GitHub integration for trusted builds. No Google key in GitHub. If moving deployment to GitHub Actions later, use [federated identity](https://docs.cloud.google.com/iam/docs/workload-identity-federation-with-deployment-pipelines) with numeric owner and repo restrictions, approved branch, workflow and environment restrictions and [environment protections](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments) where supported. Do not maintain two production deployment paths.

### 1. PR checks

Pin actions to reviewed commit SHAs. Disable persisted checkout credentials. Validate submodule origin and pin before fetching. Do not run untrusted changes in a privileged pull_request_target job. Isolate caches by trust level. Cancel superseded PR runs. Never cancel a production migration mid-flight.

The following is a **target Linux job sequence** after the fixture and dependency work lands. It requires a clean disposable environment with synthetic settings only. The fixture bundle is a future CI deliverable. The examples in the repo are incomplete.

```bash
set -euo pipefail
git submodule update --init --recursive
node scripts/provision-private.mjs --from /ci/fixtures/oracle
node scripts/provision-private.mjs --check
npm ci
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
python3 -m venv TradingAgents/.venv
TradingAgents/.venv/bin/python -m pip install ./TradingAgents
npm test
npm run typecheck
npm run lint
.venv/bin/python -m unittest discover -s test -p 'test_*.py'
npm run build
```

Use a patched Node 24.x at least 24.22.1 and an exact Python version compatible with both projects. Replace the two pip installs with locked equivalents once available. Allow only required dependency downloads, then run offline tests with provider mocks. Resolve build-time font downloads explicitly. Run independent checks as separate jobs so one failure does not hide the others.

The project instructions record 189 lint errors and 10 Python errors, nine missing dotenv imports and one forbidden network call. These are historical counts. Reproduce them and identify the interpreter and importing module before changing dependencies. Replace unintended network calls with fixtures. Keep failures visible and block release until resolved. The existing Windows sentinel build in the [README](../README.md) is useful prior evidence with limited coverage.

### 2. Build the private release

1. Verify the merged SHA passed required checks. Review changes to build scripts, dependency hooks, Dockerfile, submodule and CI definitions before granting access to the private bundle. Keep trusted trigger definitions under separate restricted control. Reject arbitrary branches and user-supplied shell commands.
2. Use a fresh checkout and pinned submodule. Fetch the matching private package by approved version and verify digest against the restricted manifest before extraction. Reject unexpected paths, symlinks, traversal and credential-bearing content. Use the real package in a fresh workspace with the README provisioning helper and its check. Never overlay it on the PR fixtures.
3. Verify that Insights access, limiter, harness, tools and both private API routes are implemented. The helper only checks structure. Test authorization and rate limits with synthetic accounts and mock providers. Reject fixture markers, example implementations or missing components. Define a separate explicit contract for any additional private Webull code.
4. Build with synthetic configuration. Run npm run build, then npm start in the image from the app root. Keep environment-specific values server-side at runtime. Verify no staging origin is baked into public assets. Test both Python interpreters and actual runtime files. Check for confidential content in browser assets, source maps, intermediate layers, logs and caches before publishing.
5. Push to the restricted image repository. Record the digest and provenance. Link the commit, submodule SHA, dependency locks, private package digest, test results and compatible schema range. Reject unapproved or mutable tags for deployment.

### 3. Deploy and promote

Start with an operator running a reviewed host-side deploy command over IAP. Automate after a successful rehearsal. A later deploy job can publish an approved signed release manifest for a host agent to verify and pull. Limit the job to its own environment, with no arbitrary root shell, runtime secret access or database ownership. Keep approver permissions separate from trigger editing and service-account impersonation.

1. Serialize deployments per environment. Validate the exact digest and manifest. Record current version and secret version references. Confirm backups and mounted storage. Pre-pull the candidate before interrupting service.
2. For schema changes, have the database operator apply compatible additions once using the established ledger. Verify role grants and RLS. Backfill and validate before switching readers. Drop old fields only in a later release outside the rollback window. Stop if the old version could no longer read the schema.
3. Pause scheduling and new Desk runs. Wait for active jobs to finish and confirm no remaining writers. On drain timeout postpone the release. Put the proxy in maintenance mode, replace the container and bind the same persistent data directory. Never run two writers against the same checkpoint tree.
4. Check local readiness, login page, restricted API denial, DB connectivity and Python startup. Restore traffic and scheduling only when healthy. Run the [launch checklist](google-cloud-deployment.md#launch-checklist) in staging. Include a Node restart during a simulated Desk run and a separate drained container replacement.
5. Require staging evidence, approved production digest, recovery point and operator sign-off. Repeat the deployment steps in production. Check HTTPS, login, timestamps and error rates. Record results. Keep live order execution disabled throughout.

### 4. Roll back

If sign-in breaks, data crosses account boundaries, quotes appear fresh incorrectly, jobs duplicate or readiness fails, stop promotion. For suspected unauthorized access, isolate the origin first and preserve restricted audit evidence. A code rollback alone cannot undo disclosure.

Pause writes and scheduling. Check schema and key compatibility. Restore the previous approved image digest with compatible, still-valid configuration and the existing data mount. Repeat readiness and smoke checks before reopening. If incompatible, stay in maintenance and use a reviewed forward fix or isolated restore and reconciliation. Never blindly restore over new records. Do not rerun interrupted research automatically.

## Release record template

```text
Change and acceptance criteria
PR and merged commit
TradingAgents pin and private bundle digest
Candidate and previous image digests
Checks and staging evidence
Schema compatibility and backup reference
Configuration version references only
Approver and maintenance window
Production verification and measured latency
Rollback decision, incident notes and follow-up owner
```

For the first exercise, ship the disconnected-state change to staging, deliberately reject an unhealthy candidate, restore the known-good digest and confirm a synthetic journal entry survives. Record elapsed recovery time before granting production deployment access.
