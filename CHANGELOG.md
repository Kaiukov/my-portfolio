# Changelog

All notable changes to this project are documented here.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.12.0] - 2026-12-25

### Added
- **#389** — transaction audit log. New table `transaction_log` records every
  `create` / `edit` / `delete` of a `transactions` row with the write channel
  (`cli`, `api`, `mcp`, `internal`), an optional caller-supplied actor (CLI
  `--actor` / `PORTFOLIO_ACTOR`, REST `X-Portfolio-Actor` header, MCP `actor`
  argument; `NULL` when not supplied), `logged_at`, the `transaction_id` and
  full before/after JSONB row snapshots. Entries are written inside the
  existing write transaction of add/edit/delete/exchange/wrap/split/staking
  reward, so a rollback leaves no log row and a commit always has one.
  Read-only access goes through one shared reader exposed on all three
  interfaces: CLI `transaction_log`, REST `GET /transaction_log` and MCP tool
  `transaction_log` (newest first, `limit` up to 200, `offset`, optional
  `transaction_id`).
- **#358** — `gross_invested` in `portfolio_status_sql()` and `status`:
  gross contributed capital = all `DEPOSIT` amounts, unaffected by
  withdrawals. `total_invested` keeps its net (deposits - withdrawals)
  meaning.

### Changed
- **#358** — `portfolio_status_sql()` return type gains `gross_invested`;
  the function is dropped by its `DATE` signature and re-created so the new
  shape applies on existing databases via `portfolio init`.

### Fixed
- **#378 §2** — `portfolio_decomposition_sql` double-counted BUY/SELL trade fees. FIFO already nets
  them into cost basis / realized proceeds, but the function also subtracted the whole status fee
  delta, so the documented identity failed (audit fixture as of 2026-01-05: components summed to
  6500 vs growth 6510). `total_fees_and_taxes` now counts only standalone `FEE`/`TAX` rows in the
  window (50), making the residual exactly 0. New additive fields: `total_embedded_trade_fees`
  (10 — trade fees already inside FIFO returns), `from_fx_usd` and `from_fx_pct` (non-USD cash
  revaluation). Identity is now `growth = contributions + returns + income + FX - fees`.

## [0.11.0] - 2026-09-11

### Added
- **#368** — write-time guard for the instrument quote currency. `add` and `edit` now warn
  when a `BUY`/`SELL` records a `--currency` that contradicts the instrument's market
  suffix (`.DE` → EUR, `.L` → GBP, `.T` → JPY, `.SW` → CHF, `.TO` → CAD, `.AX` → AUD,
  `.HK` → HKD, `.SG` → SGD). Warning only — a foreign listing can legitimately settle in
  another currency (e.g. crypto settled in USDT, the #361 case), so valid writes are not
  blocked. Closes the class of silent cash-bucket misrouting behind #368.

### Fixed
- **#368** — phantom `+€599.43` / `+£55.44` in `portfolio_cash_sql()`.
  `migration_004_fix_eur_gbp_cash_classification.sql` (idempotent) reclassifies the six
  legacy rows whose instrument is EUR/GBP-listed but recorded with `currency = 'USD'`
  (ids 286, 308 → EUR; 296, 315, 328, 605 → GBP) and removes the two synthetic USD
  reconciliation inflows (2351, 2321) that only compensated that drift. Cash and
  `portfolio_value` fall by ≈ $772 on the affected portfolio; holdings are unchanged.

### Documentation
- **#368** — `docs/issue-368-cash-eur-gbp-classification.md` documents the root cause, the
  broker evidence, the ledger simulation, the regression battery and the rollout procedure.

## [0.10.0] - 2026-07-04

### Added
- **#334** — `STAKING_REWARD` transactions for non-cash crypto assets. Rewards now
  increase holdings without inventing cash movement or normal purchase cost basis,
  and the behavior is aligned across CLI, REST API, and MCP.
- **#335** — `wrap` / `unwrap` crypto conversions for basis-preserving asset moves
  such as `ETH-USD -> WBETH-USD`. The write path records the two-leg transaction
  group, recalculates from the event date, and preserves cost-basis continuity.

### Changed
- **#336** — read views now hide dust positions below `1%` allocation by default
  across allocation, summary, status, concentration, dashboard, and related adapter
  surfaces while preserving an explicit escape hatch for full-detail views.

### Fixed
- **#334/#335 integration follow-up** — wrap/unwrap now validates source holdings
  before writing, preventing negative source balances on invalid wraps.
- **#336 integration follow-up** — concentration metrics now derive from the same
  visible holdings set as allocation/status, so HHI and totals stay aligned when
  dust filtering hides tiny positions.
- **CI isolation follow-up** — GitHub CI now uses the canonical isolated Bun test
  script, matching the verified local/dev execution path and eliminating cross-file
  mock leakage in parity-heavy suites.
- **Live-DB parity follow-up** — diversification parity checks compare floating-point
  live-query metrics with tolerance instead of exact equality, removing a flaky
  `1e-15` class failure without weakening stable-field parity.
- **#326** — corrected the prod deploy runbook safety notes so production recreates use plain `docker compose up` from `/opt/portfolio`, preserving `docker-compose.override.yml` auto-merge and the real prod DB password.

## [0.9.0] - 2026-06-16

### Added
- **#307** — application version is now surfaced across every surface from the
  single `package.json` source of truth (`src/version.ts`): CLI `--version`/`-v`,
  `meta.version` in every JSON envelope (success and error), MCP `serverInfo.version`,
  and the `/health` response. No more hardcoded `"1.0.0"` in the MCP server.

### Changed
- **#293** — read/analytics commands now dispatch through a single shared
  read-registry (`src/adapters/read_shared.ts#dispatchRead`); CLI, REST API, and MCP
  all route reads through one source instead of three parallel implementations.
  Behavior-preserving except that the REST API error envelope now reports the real
  command name (e.g. `summary`) instead of the generic `api`.
- **#303 follow-up** — `test` script now runs `bun test --isolate`. The `bunfig.toml`
  `isolate = true` setting is not fully honored by bun 1.3.14 in a large
  DB-enabled run (cross-file `mock.module(db.js)` leakage reappeared, failing the
  real-DB `financial_parity`/`asset_metadata` tests); the explicit `--isolate`
  flag is reliable, so the canonical test command uses it.

## [0.8.0] - 2026-06-16

First tagged release. Retroactively versions the feature-complete pre-1.0 portfolio
tracker (CLI + REST API + MCP adapters over a PostgreSQL source of truth, with a
Cloudflare widget/dashboard and ChatGPT MCP tunnel). Bundles a financial-correctness
and MCP-hardening bug-fix batch validated against the dev PostgreSQL instance.

### Fixed
- **#306** — `portfolio_decomposition_sql` no longer mis-attributes dividend/interest
  income as market returns; `from_returns_usd` is now the realized+unrealized delta
  (dividend-only flat-price period → `from_returns_usd = 0`).
- **#301** — `realized-gains` emits canonical `YYYY-MM-DD` dates (UTC `formatDate`)
  instead of timezone-dependent `Date.toString()`; fixes day-shift on west-of-UTC
  servers (affects CLI, REST `GET /realized_gains`, MCP `realized_gains`).
- **#302 / #304** — `/mcp` HTTP transport is bounded: LRU session registry with
  `MCP_MAX_SESSIONS` cap + per-session idle TTL eviction, optional bearer auth
  (`PORTFOLIO_MCP_TOKEN`), closing the unauthenticated memory/connection-exhaustion
  DoS introduced with the stateful transport.
- **#297** — `POST /transactions?dry_run=true` no longer saves the transaction;
  it returns a `dry_run: true` preview via a shared validation path (`addDryRun`).
- **#300** — ChatGPT connector invocation loop resolved by the stateful per-session
  `/mcp` transport; tools now execute instead of re-emitting their schema.

### Changed
- **#303** — `bun test` runs with module isolation (`bunfig.toml` `isolate = true`),
  removing `mock.module(db.js)` cross-file leakage that produced spurious failures.
- **#305** — test-quality fixes: corrected hand-calculated income expectation,
  fixed `ANY($1::DATE[])` array binding to explicit placeholders, normalized raw
  `Date` assertions, and gated fixture-dependent projection/withdrawal DB tests
  behind `PORTFOLIO_TEST_FIXTURE_DB` for a deterministic suite.

[Unreleased]: https://github.com/Kaiukov/my-portfolio/compare/v0.12.0...HEAD
[0.12.0]: https://github.com/Kaiukov/my-portfolio/compare/v0.11.0...v0.12.0
[0.10.0]: https://github.com/Kaiukov/my-portfolio/compare/v0.8.0...v0.10.0
[0.8.0]: https://github.com/Kaiukov/my-portfolio/releases/tag/v0.8.0
