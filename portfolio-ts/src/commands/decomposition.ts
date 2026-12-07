import { querySingle } from "../db.js";

export interface DecompositionData {
  as_of_date: string;
  total_growth_usd: number;
  total_growth_pct: number;
  from_contributions_usd: number;
  from_contributions_pct: number | null;
  from_returns_usd: number;
  from_returns_pct: number | null;
  initial_value: number;
  current_value: number;
  net_deposits: number;
  total_gain: number;
  total_income: number;
  total_fees_and_taxes: number;
  total_embedded_trade_fees: number;
  from_fx_usd: number;
  from_fx_pct: number | null;
  from_conversion_spread_usd: number;
  from_conversion_spread_pct: number | null;
}

function num(val: unknown): number {
  const n = Number(val);
  return Number.isFinite(n) ? n : 0;
}

function nullableNum(val: unknown): number | null {
  if (val === null || val === undefined) return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function str(val: unknown): string {
  if (val === null || val === undefined) return "";
  return String(val);
}

export async function getDecomposition(
  asOfDate?: string,
): Promise<DecompositionData> {
  const actualDate = asOfDate ?? new Date().toISOString().split("T")[0];

  const row = await querySingle<Record<string, unknown>>(
    "SELECT * FROM portfolio_decomposition_sql($1)",
    [actualDate],
  );

  if (!row) {
    return {
      as_of_date: actualDate,
      total_growth_usd: 0,
      total_growth_pct: 0,
      from_contributions_usd: 0,
      from_contributions_pct: null,
      from_returns_usd: 0,
      from_returns_pct: null,
      initial_value: 0,
      current_value: 0,
      net_deposits: 0,
      total_gain: 0,
      total_income: 0,
      total_fees_and_taxes: 0,
      total_embedded_trade_fees: 0,
      from_fx_usd: 0,
      from_fx_pct: null,
      from_conversion_spread_usd: 0,
      from_conversion_spread_pct: null,
    };
  }

  return {
    as_of_date: str(row["as_of_date"]),
    total_growth_usd: num(row["total_growth_usd"]),
    total_growth_pct: num(row["total_growth_pct"]),
    from_contributions_usd: num(row["from_contributions_usd"]),
    from_contributions_pct: nullableNum(row["from_contributions_pct"]),
    from_returns_usd: num(row["from_returns_usd"]),
    from_returns_pct: nullableNum(row["from_returns_pct"]),
    initial_value: num(row["initial_value"]),
    current_value: num(row["current_value"]),
    net_deposits: num(row["net_deposits"]),
    total_gain: num(row["total_gain"]),
    total_income: num(row["total_income"]),
    total_fees_and_taxes: num(row["total_fees_and_taxes"]),
    total_embedded_trade_fees: num(row["total_embedded_trade_fees"]),
    from_fx_usd: num(row["from_fx_usd"]),
    from_fx_pct: nullableNum(row["from_fx_pct"]),
    from_conversion_spread_usd: num(row["from_conversion_spread_usd"]),
    from_conversion_spread_pct: nullableNum(row["from_conversion_spread_pct"]),
  };
}
