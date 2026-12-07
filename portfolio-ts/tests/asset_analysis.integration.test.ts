import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { buildEmptyAssetInfo, persistAssetBars } from "../src/asset_analysis/provider.js";
import type {
  AssetAnalysisProvider,
  PriceBar,
} from "../src/asset_analysis/types.js";
import { getAssetAnalysis } from "../src/commands/asset_analysis.js";
import { success } from "../src/response.js";

const DB_URL = process.env.PORTFOLIO_DB_URL;
const MAYBE_SKIP = DB_URL ? describe : describe.skip;

const TEMP_BAR_DDL = `CREATE TEMP TABLE asset_bars (
    ticker    VARCHAR NOT NULL,
    date      DATE    NOT NULL,
    open      DOUBLE PRECISION,
    high      DOUBLE PRECISION,
    low       DOUBLE PRECISION,
    close     DOUBLE PRECISION NOT NULL,
    volume    DOUBLE PRECISION,
    source    VARCHAR NOT NULL DEFAULT 'yahoo',
    PRIMARY KEY (ticker, date)
) ON COMMIT DROP`;

const PERSIST_TICKER = "TEST_ASSET_BARS_PERSIST";
const PARITY_TICKER = "TEST_ASSET_BARS_PARITY";

function addDays(dateStr: string, days: number): string {
  const date = new Date(`${dateStr}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function barsEnding(endDate: string, closes: number[]): PriceBar[] {
  const startDate = addDays(endDate, -(closes.length - 1));
  return closes.map((close, index) => ({
    date: addDays(startDate, index),
    open: close,
    high: close,
    low: close,
    close,
    volume: null,
  }));
}

async function insertRealBars(
  exec: { unsafe: (query: string, params?: unknown[]) => Promise<unknown> },
  ticker: string,
  bars: PriceBar[],
  source = "test",
): Promise<void> {
  if (bars.length === 0) return;
  const values: unknown[] = [];
  const tuples: string[] = [];
  for (const bar of bars) {
    const base = values.length;
    tuples.push(`($${base + 1}, $${base + 2}::date, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8})`);
    values.push(ticker, bar.date, bar.open, bar.high, bar.low, bar.close, bar.volume, source);
  }
  await exec.unsafe(
    `INSERT INTO asset_bars (ticker, date, open, high, low, close, volume, source)
     VALUES ${tuples.join(", ")}
     ON CONFLICT (ticker, date) DO UPDATE SET
       open = EXCLUDED.open,
       high = EXCLUDED.high,
       low = EXCLUDED.low,
       close = EXCLUDED.close,
       volume = EXCLUDED.volume,
       source = EXCLUDED.source`,
    values,
  );
}

MAYBE_SKIP("asset analysis SQL integration (DB-gated)", () => {
  let sql: SQL;

  beforeAll(async () => {
    const { connect } = await import("../src/db.js");
    connect(DB_URL);
    sql = new SQL(DB_URL as string);
  });

  afterAll(async () => {
    if (sql) {
      await sql.unsafe(`DELETE FROM asset_bars WHERE ticker = $1`, [PERSIST_TICKER]);
      await sql.unsafe(`DELETE FROM asset_bars WHERE ticker = $1`, [PARITY_TICKER]);
      await sql.end();
    }
    const { close } = await import("../src/db.js");
    await close();
  });

  async function queryTechnical(input: {
    closes: number[];
    endDate: string;
    asOfDate?: string;
    lookbackDays?: number;
    currentPrice?: number | null;
    navPrice?: number | null;
  }): Promise<Record<string, unknown>> {
    const bars = barsEnding(input.endDate, input.closes);
    return sql.begin(async (tx) => {
      await tx.unsafe(TEMP_BAR_DDL);
      await insertRealBars(tx, "TEST_ASSET_TECH_LOCAL", bars);
      const rows = await tx.unsafe(
        `SELECT * FROM asset_technical_sql($1, $2, $3, $4, $5)`,
        [
          "TEST_ASSET_TECH_LOCAL",
          input.asOfDate ?? input.endDate,
          input.lookbackDays ?? 400,
          input.currentPrice ?? null,
          input.navPrice ?? null,
        ],
      );
      return rows[0] as Record<string, unknown>;
    });
  }

  test("Wilder RSI(14) matches the hand-calculated fixture", async () => {
    const closes = [
      44.34, 44.09, 44.15, 43.61, 44.33, 44.83, 45.10, 45.42, 45.84, 46.08,
      45.89, 46.03, 45.61, 46.28, 46.28, 46.00, 46.03, 46.41, 46.22, 45.64,
    ];

    const row20 = await queryTechnical({ closes, endDate: "2026-01-20" });
    expect(row20.rsi_14 as number).toBeCloseTo(57.915021, 6);

    const row15 = await queryTechnical({
      closes: closes.slice(0, 15),
      endDate: "2026-01-15",
    });
    expect(row15.rsi_14 as number).toBeCloseTo(70.464135, 6);

    const row14 = await queryTechnical({
      closes: closes.slice(0, 14),
      endDate: "2026-01-14",
    });
    expect(row14.rsi_14).toBeNull();
  });

  test("moving-average ladder matches the trailing-close fixture", async () => {
    const ladder = (count: number) =>
      Array.from({ length: count }, (_, index) => index + 1);

    const row30 = await queryTechnical({
      closes: ladder(30),
      endDate: "2026-06-05",
      lookbackDays: 400,
    });
    expect(row30.ma_50).toBeNull();
    expect(row30.ma_200).toBeNull();
    expect(row30.price_vs_ma_50).toBeNull();
    expect(row30.ma_trend).toBe("Insufficient data");

    const row100 = await queryTechnical({
      closes: ladder(100),
      endDate: "2026-06-05",
      lookbackDays: 400,
    });
    expect(row100.ma_50 as number).toBeCloseTo(75.5, 6);
    expect(row100.ma_200).toBeNull();
    expect(row100.price_vs_ma_50 as number).toBeCloseTo(32.450331, 6);
    expect(row100.ma_trend).toBe("Insufficient data");

    const row250 = await queryTechnical({
      closes: ladder(250),
      endDate: "2026-06-05",
      lookbackDays: 400,
    });
    expect(row250.ma_50 as number).toBeCloseTo(225.5, 6);
    expect(row250.ma_200 as number).toBeCloseTo(150.5, 6);
    expect(row250.price_vs_ma_50 as number).toBeCloseTo(10.864745, 6);
    expect(row250.price_vs_ma_200 as number).toBeCloseTo(66.112957, 6);
    expect(row250.ma_50_vs_ma_200 as number).toBeCloseTo(49.833887, 6);
    expect(row250.ma_trend).toBe("Golden Cross (Bullish)");
  });

  test("52-week window ignores bars older than one calendar year", async () => {
    const bars: PriceBar[] = [
      { date: "2025-05-01", open: 999, high: 999, low: 999, close: 999, volume: null },
      { date: "2025-06-20", open: 10, high: 10, low: 10, close: 10, volume: null },
      { date: "2026-01-05", open: 20, high: 20, low: 20, close: 20, volume: null },
      { date: "2026-06-05", open: 10, high: 10, low: 10, close: 10, volume: null },
    ];

    const row = await sql.begin(async (tx) => {
      await tx.unsafe(TEMP_BAR_DDL);
      await insertRealBars(tx, "TEST_ASSET_TECH_LOCAL", bars);
      const rows = await tx.unsafe(
        `SELECT * FROM asset_technical_sql($1, $2, $3, $4, $5)`,
        ["TEST_ASSET_TECH_LOCAL", "2026-06-05", 400, null, null],
      );
      return rows[0] as Record<string, unknown>;
    });

    expect(row.high_52w as number).toBeCloseTo(20, 6);
    expect(row.low_52w as number).toBeCloseTo(10, 6);
    expect(row.range_percent as number).toBeCloseTo(0, 6);
    expect(row.from_high as number).toBeCloseTo(50, 6);

    const degenerateBars: PriceBar[] = [
      { date: "2025-05-01", open: 999, high: 999, low: 999, close: 999, volume: null },
      { date: "2026-01-05", open: 12, high: 12, low: 12, close: 12, volume: null },
    ];

    const degenerate = await sql.begin(async (tx) => {
      await tx.unsafe(TEMP_BAR_DDL);
      await insertRealBars(tx, "TEST_ASSET_TECH_LOCAL", degenerateBars);
      const rows = await tx.unsafe(
        `SELECT * FROM asset_technical_sql($1, $2, $3, $4, $5)`,
        ["TEST_ASSET_TECH_LOCAL", "2026-06-05", 400, null, null],
      );
      return rows[0] as Record<string, unknown>;
    });

    expect(degenerate.high_52w as number).toBeCloseTo(12, 6);
    expect(degenerate.low_52w as number).toBeCloseTo(12, 6);
    expect(degenerate.range_percent).toBeNull();
    expect(degenerate.from_high).toBeNull();
  });

  test("premium/discount handles missing and zero NAV", async () => {
    const closes = [100];

    const withNav = await queryTechnical({
      closes,
      endDate: "2026-06-05",
      currentPrice: 100,
      navPrice: 50,
    });
    expect(withNav.premium_discount as number).toBeCloseTo(100, 6);

    const withoutNav = await queryTechnical({
      closes,
      endDate: "2026-06-05",
      currentPrice: 100,
      navPrice: null,
    });
    expect(withoutNav.premium_discount).toBeNull();

    const zeroNav = await queryTechnical({
      closes,
      endDate: "2026-06-05",
      currentPrice: 100,
      navPrice: 0,
    });
    expect(zeroNav.premium_discount).toBeNull();
  });

  test("persistAssetBars upserts into asset_bars without touching prices", async () => {
    const bars = barsEnding("2026-06-05", [10, 11, 12]);
    const priceCountBefore = await sql.unsafe(`SELECT count(*)::int AS n FROM prices`);

    try {
      await persistAssetBars(PERSIST_TICKER, bars);
      await persistAssetBars(PERSIST_TICKER, bars);

      const stored = await sql.unsafe(
        `SELECT count(*)::int AS n FROM asset_bars WHERE ticker = $1`,
        [PERSIST_TICKER],
      );
      expect(Number(stored[0].n)).toBe(3);

      const priceCountAfter = await sql.unsafe(`SELECT count(*)::int AS n FROM prices`);
      expect(Number(priceCountAfter[0].n)).toBe(Number(priceCountBefore[0].n));
    } finally {
      await sql.unsafe(`DELETE FROM asset_bars WHERE ticker = $1`, [PERSIST_TICKER]);
    }
  });

  test("analysis parity envelope matches the frozen technical contract", async () => {
    const closes = Array.from({ length: 260 }, (_, index) =>
      Math.round((100 + 0.5 * index + 5 * Math.sin(index / 7)) * 1_000_000) / 1_000_000,
    );
    const bars = barsEnding("2026-06-05", closes);

    try {
      await sql.unsafe(`DELETE FROM asset_bars WHERE ticker = $1`, [PARITY_TICKER]);
      await insertRealBars(sql, PARITY_TICKER, bars);

      const info = {
        ...buildEmptyAssetInfo(PARITY_TICKER),
        type: "STOCK" as const,
        quote_type: "EQUITY",
        current_price: 226.282309,
        nav_price: 150,
        fifty_two_week_high: 226.282309,
        fifty_two_week_low: 100,
      };
      const stub: AssetAnalysisProvider = {
        async fetchAnalysisInput() {
          return {
            info,
            priceBars: bars,
            historyBars: bars,
            benchmarkBars: bars,
            trackingBenchmarkBars: bars,
            warnings: [],
            errors: [],
          };
        },
      };

      const data = await getAssetAnalysis(
        {
          ticker: PARITY_TICKER,
          asOfDate: "2026-06-05",
          lookbackDays: 366,
          benchmark: "QQQ",
          riskFreeRate: 0.03,
        },
        { provider: stub },
      );
      const envelope = success("asset_analysis", data);

      expect(envelope.ok).toBe(true);
      expect(envelope.command).toBe("asset_analysis");

      expect(Object.keys(data.technicals).sort()).toEqual([
        "ma200", "ma50", "ma50_vs_ma200", "ma_trend", "macd", "macd_histogram",
        "macd_signal", "macd_trend", "price_vs_ma200", "price_vs_ma50", "rsi",
        "rsi_signal", "stoch_d", "stoch_k", "stoch_signal", "stochrsi_d",
        "stochrsi_k", "stochrsi_signal", "williams_r_14", "williams_r_14_signal",
        "williams_r_2", "williams_r_2_signal",
      ]);

      expect(data.technicals.rsi as number).toBeCloseTo(93.066756, 6);
      expect(data.technicals.ma50 as number).toBeCloseTo(216.741335, 6);
      expect(data.technicals.ma200 as number).toBeCloseTo(179.502794, 6);
      expect(data.technicals.price_vs_ma50 as number).toBeCloseTo(4.402009, 6);
      expect(data.technicals.price_vs_ma200 as number).toBeCloseTo(26.060605, 6);
      expect(data.technicals.ma50_vs_ma200 as number).toBeCloseTo(20.745382, 6);
      expect(data.technicals.ma_trend).toBe("Golden Cross (Bullish)");

      expect(data.metrics.fifty_two_week_range_percent as number).toBeCloseTo(100, 6);
      expect(data.metrics.fifty_two_week_percent_from_high as number).toBeCloseTo(0, 6);
      expect(data.metrics.premium_discount as number).toBeCloseTo(50.854873, 6);
    } finally {
      await sql.unsafe(`DELETE FROM asset_bars WHERE ticker = $1`, [PARITY_TICKER]);
    }
  });
});
