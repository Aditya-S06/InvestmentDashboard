# Project Oracle on Google Cloud

**Decision proposed for the first personal deployment** — Run one always-on Linux Compute Engine VM with a persistent data disk. Keep the existing managed PostgreSQL database if it passes the checks below. Serve a domain you control over HTTPS and sign in with the existing app login and MFA. Your laptop can be off. This removes local startup time. Database queries, sign-in and market providers still affect response time.

This is a plan. No cloud resources, accounts, repository settings or workflows have been created. The starting assumptions are one primary user, occasional maintenance windows and no live order execution. A single VM is a single point of failure.

## Why this shape fits the code

```text
Browser → desk.your-domain.tld → reserved IP → Caddy on VM → Next.js on loopback
                                              ├─ PostgreSQL over verified TLS
                                              ├─ Python market and provider scripts
                                              └─ Desk supervisor → TradingAgents → persistent data disk

Reviewed commit + private code package → trusted build → private release image
Approved image → VM pulls by digest       Runtime identity → Secret Manager
```

The [runtime notes](../README.md) and [Desk runner](../lib/desk/runner.ts) require two Python environments, a pinned TradingAgents submodule and a detached supervisor. Desk writes per-user memory, reports and SQLite checkpoints. A browser disconnect or Node restart must leave the supervisor running. A host failure can interrupt a run. Never replay it automatically.

| Hosting option | Practical fit |
| --- | --- |
| [Compute Engine with Persistent Disk](https://docs.cloud.google.com/compute/docs/disks/persistent-disks) | Best first fit. Control process lifetimes, filesystem and outbound IP. You own patching, backups and recovery. |
| [Cloud Run](https://docs.cloud.google.com/run/docs/container-contract) | Good future web tier. Its writable container filesystem is in memory and instances can terminate. Minimum instances alone cannot preserve Desk. First move supervision to a durable worker, externalize state and coordinate limits, cancellation and retries. |
| Split web and worker | Consider after measuring usage. Keep Desk on a VM and put the stateless web tier on Cloud Run once there is an authenticated job interface. More moving parts for one user. |
| GKE | Defer until several independently scaled workloads justify cluster operations. |

Private code can stay outside Git on multiple hosts. The reason to choose a VM here is the running processes and disk. If code must never leave your computer, a cloud host cannot execute it independently. A private cloud package still places a copy on infrastructure you authorize.

## Decisions and work for the owner

1. **Set the boundary.** Choose the domain, monthly ceiling, acceptable downtime and how much data you could lose. Decide whether the app should be reachable from the public internet. This plan assumes a public HTTPS login for one owner. For a private-only desk, put an identity-aware gateway in front and block direct origin access before publishing. Keep app authorization in either case.
2. **Inventory private code by name and version only.** Confirm which parts may be stored privately in Google Cloud and which may be shipped to a browser. Review repository visibility and history privately. The checkout already tracks [Webull order logic](../lib/webull/orders.ts), [its Python client](../scripts/webull_client.py) and order routes. This does not establish what is on GitHub. Ignoring a tracked file cannot remove earlier copies. Pause pushing sensitive changes until the boundary is clear. If real credentials were exposed, revoke and replace them. Treat history cleanup as a separate coordinated operation.
3. **Choose the database.** Confirm whether the current database is hosted or laptop-local, its region, migration history, connection limits, TLS endpoint, backup coverage and restore procedure. Prefer keeping hosted Supabase initially. If local, migrate to managed Postgres before turning off the laptop. Test [Cloud SQL role restrictions](https://docs.cloud.google.com/sql/docs/postgres/roles-and-permissions) against the actual migrations on an isolated instance before choosing it. Budget for that instance separately.
4. **Own the sensitive setup.** You provision the private implementation, enter secret values directly into the secret store, establish the owner account, enroll MFA and retain recovery material offline. Never paste values into tickets, chat, workflow inputs or PRs. Confirm provider terms, cloud IP restrictions and region eligibility before enabling integrations.

## Provisioning order

**Before opening public ingress**, complete the identity and recovery gates below behind restricted access. Keep the proxy in maintenance mode during certificate setup until the final HTTPS checks pass.

| Step | Console action and evidence to retain |
| --- | --- |
| 1. Billing | Create separate staging and production projects with billing and MFA-protected administration. Choose a region close to the database and users. Set [budget alerts](https://docs.cloud.google.com/billing/docs/how-to/budgets) at 50%, 80% and 100% plus forecast alerts. Do not rely on notifications to stop charges. |
| 2. Cost review | In the [calculator](https://cloud.google.com/products/calculator), compare 730 hours/month of non-Spot e2-medium and e2-standard-2 Linux, 30 GB boot and 30 GB balanced data disk, snapshots, external IPv4, egress, logs, registry storage, builds and secrets. Start staging with 2 vCPU and 8 GB as a test size. Measure peak RSS and disk during a Desk run plus chart requests before sizing production. Add domain, DB and provider fees. Stop staging compute between rehearsals and account for retained disks and IPs. |
| 3. Services | Enable Compute Engine, Secret Manager, Artifact Registry, Cloud Build, IAP, OS Login, Logging and Monitoring as needed. Use existing DNS or Cloud DNS. Skip a load balancer, Kubernetes and Cloud SQL for the initial hosted-DB path. |
| 4. Access | Use a dedicated VPC. Set up [OS Login](https://docs.cloud.google.com/compute/docs/oslogin/set-up-oslogin) and [IAP TCP forwarding](https://docs.cloud.google.com/iap/docs/using-tcp-forwarding) for SSH. Permit TCP 22 only from the IAP range 35.235.240.0/20 to the intended VM. Remove broader SSH rules. No public 3000 or database ports. IAP for SSH does not protect the website. |
| 5. Host | Create a supported x86-64 Linux VM, attach a [dedicated service account](https://docs.cloud.google.com/compute/docs/access/service-accounts), enable automatic restart and patching, reserve a [static regional IP](https://docs.cloud.google.com/compute/docs/ip-addresses/configure-static-external-ip-address). Mount a separate non-auto-deleted disk by UUID at /srv/oracle/data. Require the mount before starting the app. Run as a non-root user. |
| 6. Staging | Install the container runtime and reverse proxy. Pull the approved release as described in the [release guide](oracle-release-workflow.md). Use synthetic accounts, isolated DB, test keys and mock providers. Keep access restricted while validating. |
| 7. HTTPS | Point a DNS A record to the reserved IP. For public HTTPS allow TCP 80 for redirect and certificate validation and 443 for HTTPS. Configure [Caddy](https://caddyserver.com/docs/automatic-https) for the exact hostname, proxy to 127.0.0.1:3000, preserve host and scheme, discard spoofed forwarding headers and verify streaming. Publish the container port only on loopback. Follow [Next.js self-hosting guidance](https://nextjs.org/docs/app/guides/self-hosting). |
| 8. Recovery | Set [disk snapshot schedules](https://docs.cloud.google.com/compute/docs/disks/scheduled-snapshots), coordinate quiesced SQLite backups and separate DB backups. Restore both in isolation. Configure [uptime checks](https://docs.cloud.google.com/monitoring/uptime-checks) on the login page with expected content, plus alerts for 5xx, memory, disk, restarts, failed jobs and backup failures. Leave admin health gated. |

## What goes where

| Material | Handling |
| --- | --- |
| Shared source | Git contains reviewed code, contracts, synthetic fixtures, dependency locks and deployment definitions. Never upload the working directory as a build context. |
| Private implementations | Owner publishes a versioned, credential-free package to a separate [Artifact Registry generic repository](https://docs.cloud.google.com/artifact-registry/docs/generic). Pin its digest in a restricted release manifest. Only trusted builds read it. Preserve a recoverable private source history outside the shared repo. |
| Built application | Private image repository. Anyone able to pull an image can inspect included code. Restrict image readers, build logs, caches and source maps. Anything bundled into client JavaScript is visible to the browser. Keep proprietary decisions server-side. |
| Runtime values | Follow [Secret Manager guidance](https://docs.cloud.google.com/secret-manager/docs/best-practices). Grant access per secret, pin versions, fetch at startup through the attached identity and adapt to the app's environment interface without writing values to disk, image layers, metadata scripts, logs or command lines. Restrict metadata access from children and containers. Keep the existing subprocess allowlists. |
| Persistent data | Mount the data disk into the runtime at a stable path. Set DESK_DATA_ROOT there. Audit all other writes and separate rebuildable caches from required state. Keep data out of releases and web roots. Never bake authentication storage into an image. |

### Database and identity gate

Migrate the verified owner's existing account or implement a one-time operator-only bootstrap using the app's account creation and password rules on a private host. Disable bootstrap immediately. Never open signup for this step. Disable any existing demo logins, invalidate their sessions and verify denial before public access. Complete owner MFA and recovery checks first.

Use a trusted host helper to retrieve pinned secrets and deliver them in memory to the parent process through a restricted one-time channel such as a Unix socket. Block VM metadata access from the entire app container. Never supply secret values in Docker configuration. Use synthetic canaries to verify container inspection, logs and unauthorized child environments stay clean. Permit only deliberately scoped per-task values to authorized children.

Keep production backups out of staging. Only authorized operators should restore production data in a separate isolated recovery environment with outbound jobs and broker integrations disabled. Rehearse staging restores with synthetic data.

Follow [identity hardening](identity-hardening.md) and [security guidance](../SECURITY.md). The short setup list alone is insufficient. Use restricted oracle_runtime for DATABASE_URL and runtime DIRECT_URL, and oracle_identity for AUTH_DATABASE_URL. Keep operator access separate. Verify actual role privileges, RLS, cross-user isolation and shared rate limits. Check pooled versus direct connections and total connection budgets. Do not expose Postgres broadly.

For an existing Supabase ledger, use its documented harden → verify → activate procedure under operator control. For a fresh Prisma database, test the complete migration chain and role provisioning. For an untracked existing schema, reconcile a baseline first. Never mix ledgers, run db push in production or seed demo accounts. Rehearse with synthetic data. For a move, freeze writes, take a backup, restore, compare counts and ownership, verify login and decryption, then switch. Keep the old DB read-only until acceptance. Reconcile any new writes before switching back.

Set NEXTAUTH_URL to the final HTTPS origin. Supply a stable random NEXTAUTH_SECRET, the existing encryption keyring and active key ID through the protected runtime path. Preserve needed old keys for encrypted rows and backups. Store recovery copies separately. Set ADMIN_EMAILS narrowly after verifying ownership, ALLOW_PUBLIC_SIGNUP=false and SEED_DEMO_USER=false. Check for existing demo accounts. Test MFA and offline recovery before exposure. Keep WEBULL_TRADING_ENABLED and WEBULL_LIVE_TRADING_ENABLED false. Omit broker credentials at launch and verify disabled behavior with mocks.

## Implementation backlog for Codex

Each row is a separate reviewable change. Start with the first two before paying for continuous hosting.

| PR | Work | Done when |
| --- | --- | --- |
| 1. Clean checkout | Map private imports, generated files, filesystem writes and provider processes. Define a credential-free fixture bundle for CI, with deny-by-default authorization. Review Webull boundaries before extracting any proprietary logic. | A fresh checkout plus fixtures installs and compiles without the developer's machine. Missing production code fails closed. No proprietary client assets. |
| 2. Test baseline | Reproduce lint and Python failures in isolated Linux CI. Fix root causes, pin Python dependencies including the separate Desk environment, remove accidental network dependencies from offline tests. | Required checks in the release guide pass without suppressions or live services. |
| 3. Packaging | Add a multi-stage Linux Dockerfile, strict allowlisted context, pinned submodule, two Python environments and non-root runtime. Include runtime Markdown, scripts, Prisma client and required native libraries. | Boot the production build with mock settings, verify charts, reports and subprocess imports and inspect image contents for unwanted files. |
| 4. Lifecycle | Implement a service manager keeping the Desk supervisor alive across Node restarts. Add drain mode for deployments, mount checks, bounded logs and graceful shutdown. Inventory YouTube polling and ensure one scheduler if enabled. | A Node-only restart preserves a job. Container replacement waits for drain. Reboot restores data and reports interrupted work without duplicate runs. |
| 5. Production boundaries | Add startup validation, secret injection, metadata isolation, trusted proxy handling and safe readiness checks. Review admin gates, encrypted storage and optional disconnected UI. | Negative auth, signup, cross-user, forwarded-header and mock broker tests pass. No sensitive responses or logs. |
| 6. Delivery | Add PR checks, trusted build and approved promotion definitions, deployment scripts and infrastructure definitions. | Staging deploys the reviewed digest and can roll back to the prior one. Production access is isolated from PRs. |
| 7. Launch | Run the acceptance and recovery exercises below. Record measured results and operator sign-off. | Owner opens the domain from another network with laptop off and can recover after a failed update. |

## Launch checklist

- [ ] Compare warm and first-after-restart login-to-watchlist timings, chart latency and quote timestamps across repeated visits. Record provider failures separately. Agree a target after measurement.
- [ ] Verify HTTPS redirects, secure cookies, MFA, logout, denied signup, unauthenticated API rejection, non-admin denial and two-user isolation.
- [ ] Check watchlist, charts, paper-only trades and journal persistence. Exercise loading, empty, error, stale and disconnected states. Test Desk and Insights with fixtures. No live broker actions.
- [ ] Confirm cloud provider access for permitted market reads, timeouts and rate limits. Resolve provider restrictions before enabling optional features.
- [ ] Reboot staging, restore a backup onto a replacement host, rehearse rollback and verify an alert arrives. Record actual recovery time and data loss window.
- [ ] Promote the tested digest, verify again from an independent device and watch logs and costs. Keep a maintenance window for the first update.
