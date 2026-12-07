# Project specific instructions

## Overview

TypeScript/Bun CLI (`portfolio`) for portfolio tracking with PostgreSQL. Source lives in `portfolio-ts/src/`; `portfolio_db/sql/` is SQL-only and remains the financial source of truth.

- runtime: Bun + TypeScript
- package manager: Bun
- install: `bun install`
- test: `bun test`
- typecheck: `bun run typecheck`
- binary: `portfolio`

## Database Setup

### Local PostgreSQL (development)

```bash
# macOS (install via Homebrew)
brew install postgresql@16
brew services start postgresql@16

# Create portfolio database
createdb portfolio
createuser portfolio_user -P  # set password

# Connect and initialize schema
psql -d portfolio -U portfolio_user
# Then in psql:
# \i portfolio_db/sql/schema.sql
# \i portfolio_db/sql/functions.sql
# \i portfolio_db/sql/procedures.sql
# \i portfolio_db/sql/views.sql
# \i portfolio_db/sql/triggers.sql

# Set environment variable
export PORTFOLIO_DB_URL="postgresql://portfolio_user:password@localhost:5432/portfolio"
```

### Supabase PostgreSQL (cloud-hosted)

1. Create project at https://supabase.com
2. Copy PostgreSQL connection string (User > Database)
3. Run schema initialization scripts (same as above)
4. Set environment variable:
   ```bash
   export PORTFOLIO_DB_URL="postgresql://postgres:password@db.xxx.supabase.co:5432/postgres"
   ```

## Key commands

```bash
bun install
bun run typecheck
bun test
bun run start
portfolio --help
```

## Architecture layers

Three layers. Each owns its domain. No layer reaches into a layer below it that is not its direct dependency.

### PostgreSQL persistence (`portfolio-ts/src/db.ts`)
Owns: SQL, Bun SQL driver, connection lifecycle, `PORTFOLIO_DB_URL` resolution, repository/query helpers, and schema/bootstrap access. The schema and SQL functions in `portfolio_db/sql/` are the financial source of truth.
Rule: No caller outside `src/db.ts` may use the raw SQL handle directly.

### Shared service / use-case layer
Files: `portfolio-ts/src/commands/*`, `portfolio-ts/src/validators.ts`, `portfolio-ts/src/asset_kind.ts`, `portfolio-ts/src/tx.ts`, `portfolio-ts/src/tx_core.ts`, `portfolio-ts/src/sql_apply.ts`
Owns: business logic, financial invariants, transaction rules (SELL-as-of-date, exchange validation), recalculation orchestration, reporting, allocation, cash logic, performance metrics, price-cache behavior, asset/currency normalization.
Rule: No financial invariant lives in adapters. This layer is reused by both CLI and REST API without duplication.

### Adapter layer (`portfolio-ts/src/cli.ts`, `portfolio-ts/src/api/server.ts`, `portfolio-ts/src/mcp/`)
Owns: CLI argument parsing, HTTP routing, MCP tool dispatch, light user-facing validation (format checks, required flags), calling the shared use-case layer, serializing pure JSON responses via `src/response.ts`.
Rules:
- No SQL or Bun SQL imports.
- No business/financial logic.
- No duplication of service logic.
- CLI, REST API, and MCP are peer adapters and must stay behavior-aligned. See `portfolio-ts/PARITY.md` and `src/api/server.ts`.

## CLI JSON contract

All commands emit pure JSON with this envelope:
```json
{"ok": true, "command": "...", "data": ..., "meta": {"generated_at": "...", "count": N, ...}}
```
Errors: `{"ok": false, "command": "...", "error": {"code": "X", "message": "..."}, "meta": {...}}`

## Date format

- **All commands**: `YYYY-MM-DD` (ISO 8601, primary format)
- **Legacy `DD-MM-YYYY`** is still accepted on write commands (`--date`, `--from-date`) but deprecated - a stderr warning is emitted via `console.warn`.

## Command classification

- **Read-only** (never trigger network calls): `report`, `transactions`, `status`, `allocation`, `cash`, `summary`, `concentration`, `performance`, `mwr`, `verify_prices`, `health`, `widget`
- **Mutating** (auto-recalculate after write): `add`, `edit`, `delete`, `exchange`, `wrap`, `unwrap`
- **Maintenance / file-level**: `repair_prices`, `recalculate`, `sync`, `refresh`, `backup`, `init`, `cron`, `schedule`

## Common traps

- `add` requires `--exchange` (non-optional)
- `delete` requires `--confirm` (unless `--dry-run`)
- `wrap` / `unwrap` require sufficient source holdings on the as-of date
- `edit`, `repair_prices`, `recalculate` support `--dry-run`
- `process.exit(1)` makes code after it unreachable in `src/cli.ts`
- The historical `migrate` command (legacy CSV import) is intentionally dropped in the Bun runtime
- `recalculate` uses cached prices only; `repair_prices` fetches from network
- `performance --benchmark` falls back to `PORTFOLIO_BENCHMARK_TICKERS` env var -> `SPY`
- `status`, `cash`, `summary`, `allocation`, `performance`, `mwr` must stay aligned to one reporting snapshot
- `verify_prices` is diagnostic only; `repair_prices` is remediation
- CLI help text vs code: code is the source of truth when they conflict

## Financial correctness rules

These are the invariants future changes must preserve.

### Single source of truth - `validators.ts`, `asset_kind.ts`, and PostgreSQL SQL

All currencies, FX tickers, cash bucket defaults, cash display names, and action groupings live in `portfolio-ts/src/validators.ts`, `portfolio-ts/src/asset_kind.ts`, and the SQL functions under `portfolio_db/sql/`. Service and adapter code may import or re-export those symbols, but they must not maintain parallel copies or drift from the canonical definitions.

### Metric documentation

Every metric MUST document:
- Does it include cash flows? (use `investment_return` = no, `portfolio_daily_return` = yes)
- Does it include fees/taxes?
- Base currency (always USD)
- How are dates aligned with benchmark?

Drawdown metrics (`performance` → `max_drawdown`, `avg_drawdown`, `avg_drawdown_duration`, `calmar_ratio`)
are cash-flow-neutral: they are derived from a wealth index built on `investment_return`
(`index[t] = index[t-1] * (1 + investment_return[t]/100)`), never from the raw account valuation.
- Cash flows: excluded — a deposit cannot hide a loss and a withdrawal cannot create a drawdown.
- Fees/taxes: included, exactly as in `investment_return`.
- Base currency: USD.
- `dd_pct[t] = 100 * (1 - index[t] / peak[t])`; `avg_drawdown` averages observations with `dd_pct > 0`.
- `avg_drawdown_duration` is the average number of observations in a drawdown run, not calendar days.
- A total loss (`investment_return <= -100`) gives `index = 0` and a drawdown of exactly 100%.
- `calmar_ratio = cagr / abs(max_drawdown)`, and 0.0 when `max_drawdown` is 0 (no drawdown).

### Fees policy

BUY/SELL fees are part of the financial model and must flow consistently through cash movement, cost basis, realized gain, and total profit. Standalone `FEE` transactions remain part of reporting totals.

### Decomposition identity

`portfolio_decomposition_sql` must satisfy exactly:

```
total_growth_usd = from_contributions_usd
                 + from_returns_usd
                 + total_income
                 + from_fx_usd
                 + from_conversion_spread_usd
                 - total_fees_and_taxes
```

- `from_contributions_usd` — net deposits/withdrawals delta over the window.
- `from_returns_usd` — FIFO realized + unrealized P/L delta. It **excludes cash FX revaluation** (cash is not a FIFO lot) and is rounded to cents by `portfolio_fifo_metrics_sql`, so a residual within `0.01` is the documented tolerance.
- `total_income` — dividends + interest delta.
- `from_fx_usd` — revaluation of non-USD cash balances in the window (zero for USD-only portfolios, so the older 4-term identity still holds there). This term is `prev_balance * d_rate` only: every balance change is valued at the trade-date rate by its own component.
- `from_conversion_spread_usd` — signed sum over cash↔cash `EXCHANGE_TO`/`EXCHANGE_FROM` legs in the window of each leg's USD value at the trade-date market rate (`cash_amount_to_usd_sql`). Negative = converting cost money (sold below / bought above the market quote); positive = favourable execution. It is not a `FEE` row: the ledger records two legs, the report owns the price difference. Grouping-agnostic: legs are summed individually, so `exchange_group_id IS NULL` legs are attributed identically to grouped ones. Non-cash `EXCHANGE_TO`/`EXCHANGE_FROM` legs are excluded on purpose — they are asset swaps handled atomically by `portfolio_fifo_metrics_sql` (PR #387), so their value difference is already inside `from_returns_usd`; adding them here would double-count. This is why `from_fx_usd` cannot hold it: the FX term is `prev_balance * d_rate` only, and a conversion was the one balance change with no component.
- `total_fees_and_taxes` — only standalone `FEE`/`TAX` transactions in the window `(start_date, as_of]`.
- `total_embedded_trade_fees` — informational only: BUY/SELL fees already netted inside `from_returns_usd`; it is not part of the identity. `total_fees_and_taxes + total_embedded_trade_fees` equals the old double-counting fee number.

Trade fees are **not** subtracted a second time. FIFO already puts BUY fees into lot cost basis and subtracts SELL fees from proceeds, so subtracting the full `portfolio_status_sql` fee delta from growth would double-count them (the #378 §2 bug). Never compensate a residual by adjusting a component.

### Risk and benchmark math

Risk metrics and monthly aggregation must use `investment_return`. Benchmark-relative metrics must be joined on `date`, not aligned by array position.

### Monthly return naming

Public performance output uses `median_monthly_return`. Do not reintroduce `avg_monthly_return` in emitted JSON.

### Transaction rules

SELL validation is as-of-date based. `exchange_currency` validation lives in the service layer. CLI and API checks are only UX validation.

### Mutation safety

`add`, `edit`, `exchange`, and `delete` must restore state if recalculation fails.

### Service layer purity

Service code must not print directly. Structured output and errors go through the logging and JSON response layers.

### Price cache errors

Missing or failed price fetches and inserts must surface in verification and repair output.

### Test template

Every calculation bug fix needs:
1. A hand-calculated fixture test
2. A regression test for the broken scenario
3. A CLI JSON snapshot test

### Open issue #22 items

- **DONE**: Time-based stale-price max-age enforced - `recalculate` checks `prices_need_fetch` via `maintenance_check`, refuses unless `--force`; `sync` runs `daily_maintenance_check()` before repair. Default threshold: `STALE_MAX_AGE_DAYS = 5` (#84, supersedes #22 finding #9, #66 findings #6/#7).
- **DONE**: Date-format split was unified - all commands accept ISO `YYYY-MM-DD`; legacy `DD-MM-YYYY` accepted with deprecation warning.

## Style

```ts
// camelCase for variables, methods, and functions
// UPPER_SNAKE_CASE for constants
// PascalCase for classes and types
// 2-space indentation
// Keep `bun run typecheck` green under strict TypeScript
```

## Related files

- `portfolio-ts/src/cli.ts` - CLI entrypoint and command dispatch
- `portfolio-ts/src/api/server.ts` - REST API adapter
- `portfolio-ts/src/db.ts` - Bun SQL connection lifecycle and query helpers
- `portfolio-ts/src/commands/*` - command/use-case implementations
- `portfolio-ts/src/validators.ts` - validation rules and shared action/currency sets
- `portfolio-ts/src/asset_kind.ts` - asset metadata and kind normalization
- `portfolio-ts/src/tx.ts`, `portfolio-ts/src/tx_core.ts`, `portfolio-ts/src/sql_apply.ts` - shared transaction helpers
- `portfolio-ts/src/response.ts` - canonical JSON envelope helpers
- `portfolio-ts/PARITY.md` - command parity and dropped legacy commands
- `portfolio_db/sql/*` - PostgreSQL schema and financial source of truth; do not modify casually
- `docs/transaction-spec.md`, `docs/api-response-standardization-plan.md` - output and behavior specs


## Server for test 

- ssh to `root@dev` 
- PROD server is `root@192.168.1.104` deploy only by user permission.
