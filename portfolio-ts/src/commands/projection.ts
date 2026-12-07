/*
 * Projection — SQL-backed engine
 *
 * getProjection() reads portfolio_projection_sql() and maps the returned row into
 * SqlProjectionResult. All projection math lives in SQL.
 *
 * The pure-TypeScript reference engine (annuity formulas, month-by-month modes)
 * now lives in tests/support/projection_reference.ts. It is test-only and is not
 * part of production.
 */

import { querySingle } from "../db.js";

// ── SQL-backed projection (API/MCP compatibility) ──

export interface SqlProjectionResult {
  current_value: number;
  annual_return_rate: number;
  monthly_contribution: number;
  inflation_rate: number;
  target_value: number | null;
  years_to_goal: number | null;
  projected_goal_value: number | null;
  projection_years: number | null;
  projected_value_nominal: number | null;
  projected_value_real: number | null;
  total_contributions: number | null;
  return_portion: number | null;
  required_return_rate: number | null;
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

export interface ProjectionOptions {
  asOfDate?: string;
  monthlyContribution?: number;
  annualReturnRate?: number;
  targetValue?: number;
  projectionYears?: number;
  inflationRate?: number;
}

export async function getProjection(opts: ProjectionOptions = {}): Promise<SqlProjectionResult> {
  const asOfDate = opts.asOfDate ?? new Date().toISOString().split("T")[0];
  const monthlyContribution = opts.monthlyContribution ?? 1000;
  const annualReturnRate = opts.annualReturnRate ?? null;
  const targetValue = opts.targetValue ?? null;
  const projectionYears = opts.projectionYears !== undefined ? opts.projectionYears : 10;
  const inflationRate = opts.inflationRate ?? 0.0;

  const row = await querySingle<Record<string, unknown>>(
    `SELECT * FROM portfolio_projection_sql(
      $1::date, $2::double precision, $3::double precision,
      $4::double precision, $5::integer, $6::double precision
    )`,
    [asOfDate, monthlyContribution, annualReturnRate, targetValue, projectionYears, inflationRate],
  );

  if (!row) {
    return {
      current_value: 0,
      annual_return_rate: 0,
      monthly_contribution: monthlyContribution,
      inflation_rate: inflationRate,
      target_value: targetValue,
      years_to_goal: null,
      projected_goal_value: null,
      projection_years: null,
      projected_value_nominal: null,
      projected_value_real: null,
      total_contributions: null,
      return_portion: null,
      required_return_rate: null,
    };
  }

  return {
    current_value: num(row["current_value"]),
    annual_return_rate: num(row["annual_return_rate"]),
    monthly_contribution: num(row["monthly_contribution"]),
    inflation_rate: num(row["inflation_rate"]),
    target_value: nullableNum(row["target_value"]),
    years_to_goal: nullableNum(row["years_to_goal"]),
    projected_goal_value: nullableNum(row["projected_goal_value"]),
    projection_years: row["projection_years"] !== null && row["projection_years"] !== undefined
      ? Number(row["projection_years"]) : null,
    projected_value_nominal: nullableNum(row["projected_value_nominal"]),
    projected_value_real: nullableNum(row["projected_value_real"]),
    total_contributions: nullableNum(row["total_contributions"]),
    return_portion: nullableNum(row["return_portion"]),
    required_return_rate: nullableNum(row["required_return_rate"]),
  };
}
