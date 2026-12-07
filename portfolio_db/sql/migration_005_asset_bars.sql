-- Migration 005: persisted daily price bars for asset-analysis indicators.
--
-- Adds the `asset_bars` table (daily OHLCV per analysis ticker) and a date index.
-- This migration is safe to re-run: every statement is guarded with IF NOT EXISTS
-- and it performs no data changes.

CREATE TABLE IF NOT EXISTS asset_bars (
    ticker    VARCHAR NOT NULL,
    date      DATE    NOT NULL,
    open      DOUBLE PRECISION,
    high      DOUBLE PRECISION,
    low       DOUBLE PRECISION,
    close     DOUBLE PRECISION NOT NULL,
    volume    DOUBLE PRECISION,
    source    VARCHAR NOT NULL DEFAULT 'yahoo',
    PRIMARY KEY (ticker, date)
);

CREATE INDEX IF NOT EXISTS asset_bars_date_idx ON asset_bars (date);
