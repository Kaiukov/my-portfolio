import { describe, expect, test, mock, jest, beforeEach } from "bun:test";
import { SQL } from "bun";
import { APP_VERSION } from "../src/version.js";

const mockQuerySingle = mock();
const mockQuery = mock();
const mockGetAssetMetadata: any = mock(async () => []);

mock.module("../src/db.js", () => ({
  query: mockQuery,
  querySingle: mockQuerySingle,
  getAssetMetadata: mockGetAssetMetadata,
  upsertAssetMetadata: mock(async () => {}),
  getSql: () => ({}),
  connect: () => {},
  close: () => {},
}));

mock.module("../src/tx.js", () => ({
  runTx: async <T>(fn: (tx: { unsafe: (sql: string, params?: unknown[]) => Promise<unknown[]> }) => Promise<T>): Promise<T> => {
    return fn({ unsafe: async (_sql: string, _params?: unknown[]) => [] });
  },
}));

function makeRow(overrides: Record<string, unknown> = {}) {
  return {
    asset: "AAPL",
    asset_type: "stock_usd",
    net_quantity: 10,
    value_usd: 1500,
    allocation_pct: 60,
    ...overrides,
  };
}

beforeEach(() => {
  mockQuery.mockReset();
  mockQuerySingle.mockReset();
  mockGetAssetMetadata.mockReset();
  mockQuery.mockResolvedValue([]);
  mockQuerySingle.mockResolvedValue({ portfolio_value: 0 });
  mockGetAssetMetadata.mockResolvedValue([]);
});

describe("getAllocation", () => {
  test("returns allocation rows from portfolio_allocation_sql()", async () => {
    mockQuery.mockResolvedValue([
      makeRow(),
      makeRow({ asset: "GOOGL", value_usd: 1000, allocation_pct: 40 }),
    ]);
    mockQuerySingle.mockResolvedValue({ portfolio_value: 2500 });

    const { getAllocation } = await import("../src/commands/allocation.js");
    const result = await getAllocation();

    expect(result.rows).toHaveLength(2);
    expect(result.portfolio_value).toBe(2500);
    expect(result.rows[0].asset).toBe("AAPL");
    expect(result.rows[0].asset_type).toBe("stock_usd");
    expect(result.rows[0].net_quantity).toBe(10);
    expect(result.rows[0].value_usd).toBe(1500);
    expect(result.rows[0].allocation_pct).toBe(60);
    expect(result.as_of_date).toBeDefined();
  });

  test("passes as_of_date parameter to SQL", async () => {
    mockQuery.mockResolvedValue([makeRow()]);
    mockGetAssetMetadata.mockResolvedValue([]);

    const { getAllocation } = await import("../src/commands/allocation.js");
    const result = await getAllocation("2026-01-15");

    expect(result.as_of_date).toBe("2026-01-15");
    expect(mockQuery.mock.calls[0][1]).toEqual(["2026-01-15"]);
  });

  test("handles empty result", async () => {
    mockQuery.mockResolvedValue([]);

    const { getAllocation } = await import("../src/commands/allocation.js");
    const result = await getAllocation();

    expect(result.rows).toHaveLength(0);
    expect(result.portfolio_value).toBe(0);
    expect(result.as_of_date).toBeDefined();
  });

  test("handles null fields gracefully", async () => {
    mockQuery.mockResolvedValue([
      makeRow({ value_usd: null, allocation_pct: null }),
    ]);

    const { getAllocation } = await import("../src/commands/allocation.js");
    const result = await getAllocation();

    expect(result.rows).toHaveLength(0);
    expect(result.dust_filter!.hidden_count).toBe(1);
    expect(result.dust_filter!.hidden_assets).toEqual(["AAPL"]);
  });

  test("response contains all required fields", async () => {
    mockQuery.mockResolvedValue([makeRow()]);
    mockQuerySingle.mockResolvedValue({ portfolio_value: 1500 });

    const { getAllocation } = await import("../src/commands/allocation.js");
    const result = await getAllocation();

    expect(result).toHaveProperty("as_of_date");
    expect(result).toHaveProperty("portfolio_value");
    expect(result).toHaveProperty("rows");
    for (const row of result.rows) {
      expect(row).toHaveProperty("asset");
      expect(row).toHaveProperty("asset_type");
      expect(row).toHaveProperty("net_quantity");
      expect(row).toHaveProperty("value_usd");
      expect(row).toHaveProperty("allocation_pct");
    }
  });

  test("allocated ETF rows include sector_weights from asset metadata", async () => {
    mockQuery.mockResolvedValue([
      makeRow({ asset: "VTI", asset_type: "etf", asset_kind: "equity", value_usd: 50000, allocation_pct: 50 }),
    ]);
    mockQuerySingle.mockResolvedValue({ portfolio_value: 50000 });
    mockGetAssetMetadata.mockResolvedValue([
      {
        asset: "VTI",
        asset_kind: "etf",
        sector: null,
        industry: null,
        region: "United States",
        sector_weights: [
          { sector: "Technology", weight: 30 },
          { sector: "Financial Services", weight: 15 },
        ],
        source: "yahoo",
        fetched_at: "2026-06-01T00:00:00Z",
        is_stale: false,
      },
    ]);

    const { getAllocation } = await import("../src/commands/allocation.js");
    const result = await getAllocation();

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].asset).toBe("VTI");
    expect(result.rows[0].sector).toBeUndefined();
    expect(result.rows[0].sector_weights).toBeDefined();
    expect(result.rows[0].sector_weights!.length).toBe(2);
    expect(result.rows[0].sector_weights![0].sector).toBe("Technology");
    expect(result.rows[0].sector_weights![0].weight).toBe(30);
  });

  test("sector from metadata is reflected on direct holdings", async () => {
    mockQuery.mockResolvedValue([
      makeRow({ asset: "AAPL", asset_type: "stock", asset_kind: "equity", value_usd: 9750, allocation_pct: 24.375 }),
    ]);
    mockQuerySingle.mockResolvedValue({ portfolio_value: 9750 });
    mockGetAssetMetadata.mockResolvedValue([
      {
        asset: "AAPL",
        asset_kind: "stock",
        sector: "Technology",
        industry: "Consumer Electronics",
        region: "United States",
        sector_weights: null,
        source: "yahoo",
        fetched_at: "2026-06-01T00:00:00Z",
        is_stale: false,
      },
    ]);

    const { getAllocation } = await import("../src/commands/allocation.js");
    const result = await getAllocation();

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].sector).toBe("Technology");
    expect(result.rows[0].sector_weights).toBeUndefined();
  });

  test("handles JSON-string sector_weights from DB", async () => {
    mockQuery.mockResolvedValue([
      makeRow({ asset: "SPY", asset_type: "etf", asset_kind: "equity", value_usd: 30000, allocation_pct: 60 }),
    ]);
    mockQuerySingle.mockResolvedValue({ portfolio_value: 30000 });
    mockGetAssetMetadata.mockResolvedValue([
      {
        asset: "SPY",
        asset_kind: "etf",
        sector: null,
        industry: null,
        region: null,
        sector_weights: JSON.stringify([
          { sector: "Technology", weight: 28 },
          { sector: "Healthcare", weight: 13 },
        ]),
        source: "yahoo",
        fetched_at: "2026-06-01T00:00:00Z",
        is_stale: false,
      },
    ]);

    const { getAllocation } = await import("../src/commands/allocation.js");
    const result = await getAllocation();

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].sector).toBeUndefined();
    expect(result.rows[0].sector_weights).toBeDefined();
    expect(result.rows[0].sector_weights!.length).toBe(2);
  });

  test("no metadata returns allocation rows without sector info", async () => {
    mockQuery.mockResolvedValue([makeRow()]);
    mockQuerySingle.mockResolvedValue({ portfolio_value: 1500 });
    mockGetAssetMetadata.mockResolvedValue([]);

    const { getAllocation } = await import("../src/commands/allocation.js");
    const result = await getAllocation();

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].sector).toBeUndefined();
    expect(result.rows[0].sector_weights).toBeUndefined();
  });

  test("blank metadata rows fall back to read-only sector enrichment for known holdings", async () => {
    const blankRow = (asset: string) => ({
      asset,
      asset_kind: null,
      sector: null,
      industry: null,
      region: null,
      sector_weights: null,
      source: null,
      fetched_at: null,
      is_stale: false,
    });
    mockQuery.mockResolvedValue([
      makeRow({ asset: "SCHD", asset_type: "etf", asset_kind: "etf", value_usd: 2672.38, allocation_pct: 14.04 }),
      makeRow({ asset: "VGIT", asset_type: "etf", asset_kind: "fixed_income", value_usd: 2058.0, allocation_pct: 10.81 }),
      makeRow({ asset: "EURUSD=X", asset_type: "cash_fx", asset_kind: "fx", value_usd: 2571.15, allocation_pct: 13.51 }),
    ]);
    mockQuerySingle.mockResolvedValue({ portfolio_value: 7301.53 });
    mockGetAssetMetadata.mockResolvedValue([
      blankRow("SCHD"),
      blankRow("VGIT"),
      blankRow("EURUSD=X"),
    ]);

    const { getAllocation } = await import("../src/commands/allocation.js");
    const result = await getAllocation("2026-06-05");

    expect(result.rows[0].sector).toBeUndefined();
    expect(result.rows[0].sector_weights).toBeDefined();
    expect(result.rows[0].sector_weights![0]).toEqual({
      sector: "Consumer Defensive",
      weight: 19.39,
    });
    expect(result.rows[1].sector).toBe("Bonds");
    expect(result.rows[1].sector_weights).toBeUndefined();
    expect(result.rows[2].sector).toBe("FX");
  });

  test("maps SQL last_price and day_gain_usd columns to numbers", async () => {
    mockQuery.mockResolvedValue([
      makeRow({
        asset: "AAPL",
        net_quantity: 10,
        value_usd: 1500,
        last_price: "155",
        prev_price: "150",
        day_gain_usd: "48.39",
      }),
    ]);
    mockQuerySingle.mockResolvedValue({ portfolio_value: 1500 });

    const { getAllocation } = await import("../src/commands/allocation.js");
    const result = await getAllocation("2026-01-15");

    expect(result.as_of_date).toBe("2026-01-15");
    expect(result.rows[0].last_price).toBe(155);
    expect(result.rows[0].day_gain_usd).toBe(48.39);
  });

  test("omits last_price and day_gain_usd keys when SQL returns NULL", async () => {
    mockQuery.mockResolvedValue([
      makeRow({
        asset: "NEWCO",
        net_quantity: 100,
        value_usd: 2500,
        last_price: null,
        prev_price: null,
        day_gain_usd: null,
      }),
    ]);
    mockQuerySingle.mockResolvedValue({ portfolio_value: 2500 });

    const { getAllocation } = await import("../src/commands/allocation.js");
    const result = await getAllocation();
    const row = result.rows[0];

    expect("last_price" in row).toBe(false);
    expect("day_gain_usd" in row).toBe(false);
  });

  test("filters tiny dust positions by default, including negative dust, and keeps the 1% boundary", async () => {
    mockQuery.mockResolvedValueOnce([
      makeRow({ asset: "PAXG-USD", asset_type: "crypto", asset_kind: "crypto", net_quantity: 0, value_usd: 1, allocation_pct: 0.0066 }),
      makeRow({ asset: "BNB-USD", asset_type: "crypto", asset_kind: "crypto", net_quantity: 0, value_usd: 1, allocation_pct: -0.016 }),
      makeRow({ asset: "TON11419-USD", asset_type: "crypto", asset_kind: "crypto", net_quantity: 0, value_usd: 1, allocation_pct: -0.5 }),
      makeRow({ asset: "AAPL", asset_type: "stock", asset_kind: "equity", net_quantity: 0, value_usd: 100, allocation_pct: 1.0 }),
      makeRow({ asset: "MSFT", asset_type: "stock", asset_kind: "equity", net_quantity: 0, value_usd: 897, allocation_pct: 89.7 }),
    ]);
    mockQuerySingle.mockResolvedValue({ portfolio_value: 1000 });
    mockGetAssetMetadata.mockResolvedValue([]);

    const { getAllocation } = await import("../src/commands/allocation.js");
    const result = await getAllocation("2026-06-05");

    expect(result.rows.map((row) => row.asset)).toEqual(["AAPL", "MSFT"]);
    expect(result.portfolio_value).toBe(1000);
    expect(result.dust_filter!.threshold_pct).toBe(1);
    expect(result.dust_filter!.hidden_count).toBe(3);
    expect(result.dust_filter!.hidden_assets).toEqual([
      "PAXG-USD",
      "BNB-USD",
      "TON11419-USD",
    ]);
    expect(result.dust_filter!.include_dust).toBe(false);
    expect(result.dust_filter!.filtered).toBe(true);
  });

  test("includeDust returns the raw allocation rows while still reporting dust metadata", async () => {
    mockQuery.mockResolvedValueOnce([
      makeRow({ asset: "PAXG-USD", asset_type: "crypto", asset_kind: "crypto", net_quantity: 0, value_usd: 1, allocation_pct: 0.0066 }),
      makeRow({ asset: "AAPL", asset_type: "stock", asset_kind: "equity", net_quantity: 0, value_usd: 999, allocation_pct: 99.9934 }),
    ]);
    mockGetAssetMetadata.mockResolvedValue([]);

    const { getAllocation } = await import("../src/commands/allocation.js");
    const result = await getAllocation("2026-06-05", true);

    expect(result.rows.map((row) => row.asset)).toEqual(["PAXG-USD", "AAPL"]);
    expect(result.dust_filter!.include_dust).toBe(true);
    expect(result.dust_filter!.filtered).toBe(false);
    expect(result.dust_filter!.hidden_count).toBe(1);
    expect(result.dust_filter!.hidden_assets).toEqual(["PAXG-USD"]);
  });
});

describe("getAllocation — CLI integration", () => {
  test("dispatches allocation command and returns success envelope", async () => {
    mockQuery.mockResolvedValue([makeRow()]);
    mockQuerySingle.mockResolvedValue({ portfolio_value: 1500 });

    const mod = await import("../src/cli.js");
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    const exitSpy = jest.spyOn(process, "exit").mockImplementation(() => undefined as never);

    await mod.dispatch(["bun", "src/cli.ts", "allocation"]);

    expect(logSpy).toHaveBeenCalled();
    const output = JSON.parse(logSpy.mock.calls[0][0]);
    expect(output.ok).toBe(true);
    expect(output.command).toBe("allocation");
    expect(output.data.as_of_date).toBeDefined();
    expect(output.data.portfolio_value).toBe(1500);
    expect(output.data.rows).toHaveLength(1);
    expect(output.meta.count).toBe(1);

    logSpy.mockRestore();
    exitSpy.mockRestore();
  });

  test("dispatches allocation with --as-of-date", async () => {
    mockQuery.mockResolvedValue([]);

    const mod = await import("../src/cli.js");
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    const exitSpy = jest.spyOn(process, "exit").mockImplementation(() => undefined as never);

    await mod.dispatch(["bun", "src/cli.ts", "allocation", "--as-of-date", "2026-01-15"]);

    expect(logSpy).toHaveBeenCalled();
    const output = JSON.parse(logSpy.mock.calls[0][0]);
    expect(output.ok).toBe(true);
    expect(output.command).toBe("allocation");
    expect(output.data.as_of_date).toBe("2026-01-15");

    logSpy.mockRestore();
    exitSpy.mockRestore();
  });

  test("allocation appears in help text", async () => {
    const mod = await import("../src/cli.js");
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    const exitSpy = jest.spyOn(process, "exit").mockImplementation(() => undefined as never);

    await mod.dispatch(["bun", "src/cli.ts", "--help"]);

    expect(logSpy).toHaveBeenCalled();
    const output = logSpy.mock.calls[0][0];
    expect(output).toContain("allocation");

    logSpy.mockRestore();
    exitSpy.mockRestore();
  });

  test("CLI JSON snapshot: full allocation success envelope for fixed --as-of-date", async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes("get_required_price_checkpoints_sql")) return [];
      if (sql.includes("stale_tickers_sql")) return [];
      if (sql.includes("portfolio_allocation_sql")) {
        return [
          makeRow({
            asset: "AAPL",
            asset_type: "stock_usd",
            asset_kind: "equity",
            net_quantity: 10,
            value_usd: 1500,
            allocation_pct: 60,
            last_price: 155,
            prev_price: 150,
            day_gain_usd: 48.39,
          }),
        ];
      }
      return [];
    });
    mockQuerySingle.mockImplementation(async (sql: string) => {
      if (sql.includes("MAX(date)")) return { prices_as_of: null };
      if (sql.includes("needs_recalc")) return { needs_recalc: false };
      if (sql.includes("portfolio_value_asof_sql")) return { portfolio_value: 1500 };
      return null;
    });

    const mod = await import("../src/cli.js");
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    const exitSpy = jest.spyOn(process, "exit").mockImplementation(() => undefined as never);

    await mod.dispatch(["bun", "src/cli.ts", "allocation", "--as-of-date", "2026-01-15"]);

    const output = JSON.parse(logSpy.mock.calls[0][0]);
    const normalized = {
      ...output,
      meta: { ...output.meta, generated_at: "<generated_at>" },
    };
    const expected = {
      ok: true,
      command: "allocation",
      data: {
        as_of_date: "2026-01-15",
        portfolio_value: 1500,
        rows: [
          {
            asset: "AAPL",
            asset_type: "stock_usd",
            asset_kind: "equity",
            net_quantity: 10,
            value_usd: 1500,
            allocation_pct: 60,
            last_price: 155,
            day_gain_usd: 48.39,
          },
        ],
      },
      meta: {
        generated_at: "<generated_at>",
        count: 1,
        version: APP_VERSION,
        prices_as_of: null,
        price_age_days: null,
        stale: false,
        needs_recalc: false,
        dust_filter: {
          threshold_pct: 1,
          include_dust: false,
          filtered: true,
          raw_count: 1,
          visible_count: 1,
          hidden_count: 0,
          hidden_assets: [],
        },
      },
    };
    expect(JSON.stringify(normalized)).toBe(JSON.stringify(expected));

    logSpy.mockRestore();
    exitSpy.mockRestore();
  });
});

const DB_URL = process.env.PORTFOLIO_DB_URL;
const MAYBE_SKIP = DB_URL ? describe : describe.skip;

const TX_DDL = `
  CREATE TEMP TABLE transactions (
    id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    date DATE NOT NULL,
    asset VARCHAR NOT NULL,
    action VARCHAR NOT NULL,
    quantity DOUBLE PRECISION NOT NULL,
    asset_type VARCHAR,
    price DOUBLE PRECISION,
    currency VARCHAR,
    fees DOUBLE PRECISION,
    fee_currency VARCHAR,
    exchange VARCHAR,
    data_source VARCHAR,
    account VARCHAR,
    exchange_group_id TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP
  ) ON COMMIT DROP
`;

const PRICES_DDL = `
  CREATE TEMP TABLE prices (
    date DATE NOT NULL,
    ticker VARCHAR NOT NULL,
    price DOUBLE PRECISION NOT NULL,
    PRIMARY KEY (date, ticker)
  ) ON COMMIT DROP
`;

MAYBE_SKIP("portfolio_allocation_sql — price/day-gain parity contract", () => {
  test("computes last_price, prev_price and price-only day_gain_usd", async () => {
    const sql = new SQL(DB_URL!, { max: 1 });
    try {
      await sql.begin(async (tx: any) => {
        await tx.unsafe(TX_DDL);
        await tx.unsafe(PRICES_DDL);
        await tx.unsafe(`
          INSERT INTO transactions (date, asset, action, quantity, price, fees, currency, fee_currency)
          VALUES ('2026-01-01', 'AAPL', 'BUY', 10, 100, 0, 'USD', NULL)
        `);
        await tx.unsafe(`
          INSERT INTO prices (date, ticker, price)
          VALUES ('2026-01-02', 'AAPL', 100), ('2026-01-05', 'AAPL', 110)
        `);

        const rows: any[] = await tx.unsafe(
          `SELECT * FROM portfolio_allocation_sql('2026-01-06'::DATE)`,
        );
        const row = rows.find((r) => r.asset === "AAPL");
        expect(row).toBeDefined();
        expect(row.last_price).toBe(110);
        expect(row.prev_price).toBe(100);
        expect(row.value_usd).toBe(1100);
        expect(row.day_gain_usd).toBeCloseTo(1100 - 1100 / 1.1, 6);

        // RETURNS TABLE columns live in pg_proc.proargnames (after the input
        // argument), not pg_attribute — assert the exact declared order.
        const order: any[] = await tx.unsafe(`
          SELECT array_to_string(proargnames[2:], ',') AS cols
          FROM pg_proc
          WHERE oid = 'portfolio_allocation_sql(date)'::regprocedure
        `);
        expect(order[0].cols).toBe(
          "asset,asset_type,asset_kind,net_quantity,value_usd,allocation_pct,last_price,prev_price,day_gain_usd",
        );
      });
    } finally {
      await sql.end();
    }
  });

  test("single price row yields NULL prev_price and day_gain_usd", async () => {
    const sql = new SQL(DB_URL!, { max: 1 });
    try {
      await sql.begin(async (tx: any) => {
        await tx.unsafe(TX_DDL);
        await tx.unsafe(PRICES_DDL);
        await tx.unsafe(`
          INSERT INTO transactions (date, asset, action, quantity, price, fees, currency, fee_currency)
          VALUES ('2026-01-01', 'AAPL', 'BUY', 10, 100, 0, 'USD', NULL)
        `);
        await tx.unsafe(`
          INSERT INTO prices (date, ticker, price)
          VALUES ('2026-01-05', 'AAPL', 110)
        `);

        const rows: any[] = await tx.unsafe(
          `SELECT * FROM portfolio_allocation_sql('2026-01-06'::DATE)`,
        );
        const row = rows.find((r) => r.asset === "AAPL");
        expect(row.last_price).toBe(110);
        expect(row.prev_price).toBeNull();
        expect(row.day_gain_usd).toBeNull();
      });
    } finally {
      await sql.end();
    }
  });

  test("prev_price is the previous price DATE, not as_of_date - 1", async () => {
    const sql = new SQL(DB_URL!, { max: 1 });
    try {
      await sql.begin(async (tx: any) => {
        await tx.unsafe(TX_DDL);
        await tx.unsafe(PRICES_DDL);
        await tx.unsafe(`
          INSERT INTO transactions (date, asset, action, quantity, price, fees, currency, fee_currency)
          VALUES ('2026-01-01', 'AAPL', 'BUY', 10, 100, 0, 'USD', NULL)
        `);
        await tx.unsafe(`
          INSERT INTO prices (date, ticker, price)
          VALUES
            ('2026-01-01', 'AAPL', 100),
            ('2026-01-02', 'AAPL', 105),
            ('2026-01-05', 'AAPL', 110)
        `);

        const rows: any[] = await tx.unsafe(
          `SELECT * FROM portfolio_allocation_sql('2026-01-06'::DATE)`,
        );
        const row = rows.find((r) => r.asset === "AAPL");
        expect(row.last_price).toBe(110);
        expect(row.prev_price).toBe(105);
        expect(row.day_gain_usd).toBeCloseTo(1100 - 1100 / (110 / 105), 6);
      });
    } finally {
      await sql.end();
    }
  });

  test("no look-ahead: decoy future price is ignored and pre-price snapshot is NULL", async () => {
    const sql = new SQL(DB_URL!, { max: 1 });
    try {
      await sql.begin(async (tx: any) => {
        await tx.unsafe(TX_DDL);
        await tx.unsafe(PRICES_DDL);
        await tx.unsafe(`
          INSERT INTO transactions (date, asset, action, quantity, price, fees, currency, fee_currency)
          VALUES ('2025-12-01', 'AAPL', 'BUY', 10, 100, 0, 'USD', NULL)
        `);
        await tx.unsafe(`
          INSERT INTO prices (date, ticker, price)
          VALUES
            ('2026-01-01', 'AAPL', 100),
            ('2026-01-02', 'AAPL', 110),
            ('2026-02-01', 'AAPL', 999)
        `);

        const rows: any[] = await tx.unsafe(
          `SELECT * FROM portfolio_allocation_sql('2026-01-15'::DATE)`,
        );
        const row = rows.find((r) => r.asset === "AAPL");
        expect(row.last_price).toBe(110);
        expect(row.prev_price).toBe(100);
        expect(row.day_gain_usd).toBeCloseTo(1100 - 1100 / 1.1, 6);

        const beforeRows: any[] = await tx.unsafe(
          `SELECT * FROM portfolio_allocation_sql('2025-12-31'::DATE)`,
        );
        // No price on/before 2025-12-31 makes the holding zero-valued, so the
        // existing value_usd <> 0 filter omits its row entirely. The decoy-future
        // assertions above are what pin no-look-ahead (last_price 110, not 999).
        const before = beforeRows.find((r) => r.asset === "AAPL");
        expect(before).toBeUndefined();
      });
    } finally {
      await sql.end();
    }
  });

  test("FX must NOT leak into day gain — metric is price-only", async () => {
    const sql = new SQL(DB_URL!, { max: 1 });
    try {
      await sql.begin(async (tx: any) => {
        await tx.unsafe(TX_DDL);
        await tx.unsafe(PRICES_DDL);
        await tx.unsafe(`
          INSERT INTO transactions (date, asset, action, quantity, price, fees, currency, fee_currency)
          VALUES ('2026-01-01', 'VGEU.DE', 'BUY', 10, 100, 0, 'EUR', NULL)
        `);
        await tx.unsafe(`
          INSERT INTO prices (date, ticker, price)
          VALUES
            ('2026-01-02', 'VGEU.DE', 100),
            ('2026-01-05', 'VGEU.DE', 110),
            ('2026-01-02', 'EURUSD=X', 1.0),
            ('2026-01-05', 'EURUSD=X', 1.2)
        `);

        const rows: any[] = await tx.unsafe(
          `SELECT * FROM portfolio_allocation_sql('2026-01-06'::DATE)`,
        );
        const row = rows.find((r) => r.asset === "VGEU.DE");
        expect(row.value_usd).toBeCloseTo(10 * 110 * 1.2, 6);
        // Owner decision: day_gain_usd is price-only and excludes FX revaluation.
        // An FX-inclusive answer would be 1320 - 10*110*1.0 = 220, not 120.
        expect(row.day_gain_usd).toBeCloseTo(1320 - 1320 / 1.1, 6);
      });
    } finally {
      await sql.end();
    }
  });
});
