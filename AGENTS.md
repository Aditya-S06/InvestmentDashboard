# Project Oracle - Engineering Instructions

Self-hosted Next.js 16 market desk (watchlist, Yahoo via Python, optional admin Webull / Insights / YouTube). App root is the repo root. GitHub: https://github.com/Aditya-S06/InvestmentDashboard

## Architecture

- **Frontend.** Next.js 16 App Router and React 19. `app/dashboard/` contains the watchlist, charts, and the Paper, Journal, Webull, Desk, Insights, and YouTube Analysis views.
- **Backend.** Next.js route handlers under `app/api/` use TypeScript services under `lib/`. NextAuth handles sessions. Route handlers enforce user or admin access according to the rules below.
- **Database.** Prisma uses PostgreSQL, with Supabase or local PostgreSQL for development. `prisma/schema.prisma` defines the schema.
- **Market data.** Market routes in `app/api/market/` use Python to retrieve Yahoo Finance data through `yfinance`. `lib/market/` contains shared market logic for symbols, caching, and historical chart requests.
- **Brokerage.** Webull is the optional admin integration. Broker endpoints are under `app/api/broker/`, with the client, order logic, and audit code under `lib/webull/`.
- **Major modules.** `lib/paper/` manages simulated trades and positions, and `lib/journal/` supports trade journaling and reviews. `lib/desk/` manages research runs and reports, `lib/insights/` supports research briefs and chat, and `lib/youtube/` supports YouTube ingestion and summaries.

## Trading Safety

- Never place, submit, confirm, modify, cancel, or execute live brokerage orders.
- Never bypass trading gates, risk limits, kill switches, authentication, or authorization controls.
- Brokerage integrations must remain read-only during agent-assisted testing.
- Use mock or paper-only trading environments for testing.
- Never inspect real brokerage credentials.
- Report any defect that could enable unauthorized trading.

## Browser Testing

- Use the development application started by the user.
- Prefer isolated test accounts and synthetic market data.
- Do not inspect authentication or secret-bearing headers.
- Do not trigger actions affecting live brokerage orders.
- Verify loading, empty, error, and disconnected states.

## Performance

- Measure performance before proposing optimizations.
- Use comparable baseline and post-change measurements.
- Preserve financial-data accuracy and freshness.
- Avoid cosmetic speed improvements that hide stale data.

## Install / run / test

Node 24 (24.22.1 or later, see `.nvmrc`), Python 3.10+. From repo root:

```powershell
npm install
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
copy .env.example .env
```

Edit `.env`: set `NEXTAUTH_SECRET` to a long random string and fill `DATABASE_URL` / `DIRECT_URL` (or `npm run db:link`). Then:

```powershell
npx prisma generate
npx prisma db seed
npm run dev
```

http://localhost:3000. Optional local Postgres: `npm run db:up` then `npm run setup` instead of Supabase.

Demo seed: `john@doe.com` / `johndoe123`. Before a public instance set `SEED_DEMO_USER=false`. Keep `ALLOW_PUBLIC_SIGNUP=false` unless you intend open registration. See [SECURITY.md](SECURITY.md).

## Checks

Before reporting a code change as done, run the checks that cover it and show the results:

```powershell
npm test
npm run typecheck
npm run lint
```

For changes to the Python scripts:

```powershell
.\.venv\Scripts\python.exe -m unittest discover -s test -p "test_*.py"
```

Known failures as of 2026-12-24: `npm run lint` reports 189 errors, and the Python suite has 10 errors (9 `No module named 'dotenv'`, 1 `Network forbidden`). Report new failures separately from these.

## Env

Required: `DATABASE_URL`, `DIRECT_URL`, `NEXTAUTH_SECRET`, `NEXTAUTH_URL`. Template: `.env.example`.

**Do not commit** `.env`, `conf/token.txt`, `project_oracle_v.5/`, or Insights harness (`lib/insights/harness/`).

## Authz

`middleware.ts` runs on pages to set the CSP and redirects signed-out visitors from `/dashboard` and `/settings`. It skips `/api/`, so APIs self-gate:

- User data (watchlist, paper, journal, session market reads): `requireUser` and filter by `userId`
- Admin (broker, health, YouTube ingest/poll): `requireAdmin` / `requireBrokerAdmin`

Do not add an API route without one of those. Exceptions: NextAuth `/api/auth/*` and gated `POST /api/signup`.

## Copy

Use “indicator / signal / suggests”. Do not use “prediction”, “guaranteed”, or investment-advice claims.

## Prisma

Run `npx prisma generate` after schema changes. Apply SQL migrations with `migrate deploy`. `db push` alone misses row policies, grants and triggers.
