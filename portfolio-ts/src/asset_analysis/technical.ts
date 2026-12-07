import { querySingle } from "../db.js";
import type { TechnicalSnapshot } from "./types.js";

const NUMBER_FIELDS = [
  "rsi_14", "ma_50", "ma_200", "price_vs_ma_50", "price_vs_ma_200",
  "ma_50_vs_ma_200", "high_52w", "low_52w", "range_percent", "from_high",
  "premium_discount",
] as const;

type NumberField = (typeof NUMBER_FIELDS)[number];

function numOrNull(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return null;
}

// Loads the tranche's indicators from PostgreSQL (asset_bars). Best-effort:
// when the database or the function is unavailable the caller falls back to
// NULL fields, never to a duplicate TypeScript implementation.
export async function fetchTechnicalSnapshot(input: {
  ticker: string;
  asOfDate: string;
  lookbackDays: number;
  currentPrice: number | null;
  navPrice: number | null;
}): Promise<TechnicalSnapshot | null> {
  try {
    const row = await querySingle<Record<string, unknown>>(
      "SELECT * FROM asset_technical_sql($1, $2, $3, $4, $5)",
      [input.ticker, input.asOfDate, input.lookbackDays, input.currentPrice, input.navPrice],
    );
    if (!row) return null;
    const numbers = {} as Record<NumberField, number | null>;
    for (const field of NUMBER_FIELDS) numbers[field] = numOrNull(row[field]);
    return {
      rsi_14: numbers.rsi_14,
      ma_50: numbers.ma_50,
      ma_200: numbers.ma_200,
      price_vs_ma_50: numbers.price_vs_ma_50,
      price_vs_ma_200: numbers.price_vs_ma_200,
      ma_50_vs_ma_200: numbers.ma_50_vs_ma_200,
      ma_trend: row["ma_trend"] === null || row["ma_trend"] === undefined
        ? null
        : String(row["ma_trend"]),
      high_52w: numbers.high_52w,
      low_52w: numbers.low_52w,
      range_percent: numbers.range_percent,
      from_high: numbers.from_high,
      premium_discount: numbers.premium_discount,
    };
  } catch {
    return null;
  }
}
