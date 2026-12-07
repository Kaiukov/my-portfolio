import { describe, expect, test } from "bun:test";
import { SQL } from "bun";

const DB_URL = process.env.PORTFOLIO_DB_URL;
const MAYBE_SKIP = DB_URL ? describe : describe.skip;

MAYBE_SKIP("integration: portfolio_mwr_sql returns mwr and mwr_pct", () => {
  test("positive IRR: single-year 10% return", async () => {
    const sql = new SQL(DB_URL!, { max: 1 });
    try {
      await sql.begin(async (tx: any) => {
        await tx.unsafe(`CREATE TEMP TABLE transactions (LIKE public.transactions INCLUDING ALL) ON COMMIT DROP`);
        await tx.unsafe(`CREATE TEMP TABLE prices (LIKE public.prices INCLUDING ALL) ON COMMIT DROP`);

        await tx.unsafe(`
          INSERT INTO transactions (date, asset, action, quantity, price, fees, currency, fee_currency)
          VALUES
            ('2025-01-01', 'USD', 'DEPOSIT', 1000, NULL, 0, 'USD', NULL),
            ('2025-01-01', 'AAA', 'BUY',     10,   100, 0, 'USD', NULL)
        `);
        await tx.unsafe(`
          INSERT INTO prices (ticker, date, price)
          VALUES
            ('AAA', '2025-01-01', 100),
            ('AAA', '2026-01-01', 110)
        `);

        const [row] = await tx.unsafe(
          `SELECT * FROM portfolio_mwr_sql($1::date)`,
          ["2026-01-01"],
        ) as any[];

        expect(Number(row.mwr)).toBeCloseTo(0.1, 4);
        expect(Number(row.mwr_pct)).toBeCloseTo(10, 4);
      });
    } finally {
      await sql.end();
    }
  });

  test("negative IRR: single-year -5.25% return", async () => {
    const sql = new SQL(DB_URL!, { max: 1 });
    try {
      await sql.begin(async (tx: any) => {
        await tx.unsafe(`CREATE TEMP TABLE transactions (LIKE public.transactions INCLUDING ALL) ON COMMIT DROP`);
        await tx.unsafe(`CREATE TEMP TABLE prices (LIKE public.prices INCLUDING ALL) ON COMMIT DROP`);

        await tx.unsafe(`
          INSERT INTO transactions (date, asset, action, quantity, price, fees, currency, fee_currency)
          VALUES
            ('2025-01-01', 'USD', 'DEPOSIT', 1000, NULL, 0, 'USD', NULL),
            ('2025-01-01', 'BBB', 'BUY',     10,   100, 0, 'USD', NULL)
        `);
        await tx.unsafe(`
          INSERT INTO prices (ticker, date, price)
          VALUES
            ('BBB', '2025-01-01', 100),
            ('BBB', '2026-01-01', 94.75)
        `);

        const [row] = await tx.unsafe(
          `SELECT * FROM portfolio_mwr_sql($1::date)`,
          ["2026-01-01"],
        ) as any[];

        expect(Number(row.mwr)).toBeCloseTo(-0.0525, 4);
        expect(Number(row.mwr_pct)).toBeCloseTo(-5.25, 4);
      });
    } finally {
      await sql.end();
    }
  });

  test("rounding/truncation: mwr_pct is rounded to 4 dp in SQL", async () => {
    const sql = new SQL(DB_URL!, { max: 1 });
    try {
      await sql.begin(async (tx: any) => {
        await tx.unsafe(`CREATE TEMP TABLE transactions (LIKE public.transactions INCLUDING ALL) ON COMMIT DROP`);
        await tx.unsafe(`CREATE TEMP TABLE prices (LIKE public.prices INCLUDING ALL) ON COMMIT DROP`);

        await tx.unsafe(`
          INSERT INTO transactions (date, asset, action, quantity, price, fees, currency, fee_currency)
          VALUES
            ('2024-01-01', 'USD', 'DEPOSIT', 1000, NULL, 0, 'USD', NULL),
            ('2024-01-01', 'CCC', 'BUY',     10,   100, 0, 'USD', NULL)
        `);
        await tx.unsafe(`
          INSERT INTO prices (ticker, date, price)
          VALUES
            ('CCC', '2024-01-01', 100),
            ('CCC', '2026-01-01', 123.4567)
        `);

        const [row] = await tx.unsafe(
          `SELECT * FROM portfolio_mwr_sql($1::date)`,
          ["2026-01-01"],
        ) as any[];

        const mwr = Number(row.mwr);
        const mwrPct = Number(row.mwr_pct);

        expect(mwrPct).toBeCloseTo(11.0951, 4);
        expect(Math.abs(mwrPct - Math.round(mwr * 100 * 10000) / 10000)).toBeLessThan(1e-12);
        expect(mwrPct).not.toBe(mwr * 100);
      });
    } finally {
      await sql.end();
    }
  });

  test("single-flow / no data: mwr and mwr_pct are NULL", async () => {
    const sql = new SQL(DB_URL!, { max: 1 });
    try {
      await sql.begin(async (tx: any) => {
        await tx.unsafe(`CREATE TEMP TABLE transactions (LIKE public.transactions INCLUDING ALL) ON COMMIT DROP`);
        await tx.unsafe(`CREATE TEMP TABLE prices (LIKE public.prices INCLUDING ALL) ON COMMIT DROP`);

        const [row] = await tx.unsafe(
          `SELECT * FROM portfolio_mwr_sql($1::date)`,
          ["2026-01-01"],
        ) as any[];

        expect(row.mwr).toBeNull();
        expect(row.mwr_pct).toBeNull();
      });
    } finally {
      await sql.end();
    }
  });
});
