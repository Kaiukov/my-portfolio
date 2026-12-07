import { query } from "../db.js";
import { getDustAllocationThresholdPct, ValidationError } from "../validators.js";

export const TARGET_SUM_EPSILON = 0.01;
export const DRIFT_HOLD_THRESHOLD = 0.01;

export interface TargetEntry {
  asset: string;
  target_pct: number;
}

export interface DriftRow {
  asset: string;
  current_pct: number;
  target_pct: number;
  drift_pct: number;
  current_value_usd: number;
  target_value_usd: number;
  suggested_delta_usd: number;
  action: "BUY" | "SELL" | "HOLD";
}

export interface RebalanceResult {
  as_of_date: string;
  total_portfolio_value: number;
  total_absolute_drift: number;
  rows: DriftRow[];
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function parseTargetString(targetStr: string): TargetEntry[] {
  if (!targetStr || !targetStr.trim()) {
    throw new ValidationError("--target must be non-empty");
  }

  const parts = targetStr.split(",").map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) {
    throw new ValidationError("--target must specify at least one asset");
  }

  const entries: TargetEntry[] = [];
  let sum = 0;

  for (const part of parts) {
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) {
      throw new ValidationError(
        `Invalid target entry ${JSON.stringify(part)}: expected ASSET=PCT`,
      );
    }
    const asset = part.slice(0, eqIdx).trim();
    const pctStr = part.slice(eqIdx + 1).trim();

    if (!asset) {
      throw new ValidationError(
        `Invalid target entry ${JSON.stringify(part)}: asset symbol is empty`,
      );
    }

    const pct = Number(pctStr);
    if (!Number.isFinite(pct)) {
      throw new ValidationError(
        `Invalid target entry ${JSON.stringify(part)}: percentage must be a number`,
      );
    }
    if (pct < 0) {
      throw new ValidationError(
        `Invalid target entry ${JSON.stringify(part)}: percentage must be non-negative`,
      );
    }

    sum += pct;
    entries.push({ asset: asset.toUpperCase(), target_pct: pct });
  }

  if (Math.abs(sum - 100) > TARGET_SUM_EPSILON) {
    throw new ValidationError(
      `Target percentages sum to ${round2(sum)}%, expected 100% (±${TARGET_SUM_EPSILON}%)`,
    );
  }

  return entries;
}

export async function getRebalance(
  targetStr: string,
  asOfDate?: string,
): Promise<RebalanceResult> {
  const targetEntries = parseTargetString(targetStr);
  const actualDate = asOfDate ?? new Date().toISOString().split("T")[0];

  const rawRows = await query<Record<string, unknown>>(
    `SELECT asset, current_pct, target_pct, drift_pct, current_value_usd,
            target_value_usd, suggested_delta_usd, action,
            total_portfolio_value, total_absolute_drift
       FROM portfolio_rebalance_sql($1::date, $2::text::jsonb, $3::double precision, $4::double precision)`,
    [
      actualDate,
      JSON.stringify(targetEntries),
      DRIFT_HOLD_THRESHOLD,
      getDustAllocationThresholdPct(),
    ],
  );

  const rows: DriftRow[] = rawRows.map((r) => ({
    asset: String(r["asset"]),
    current_pct: Number(r["current_pct"]),
    target_pct: Number(r["target_pct"]),
    drift_pct: Number(r["drift_pct"]),
    current_value_usd: Number(r["current_value_usd"]),
    target_value_usd: Number(r["target_value_usd"]),
    suggested_delta_usd: Number(r["suggested_delta_usd"]),
    action: String(r["action"]) as DriftRow["action"],
  }));

  const first = rawRows[0];
  return {
    as_of_date: actualDate,
    total_portfolio_value: first ? Number(first["total_portfolio_value"]) : 0,
    total_absolute_drift: first ? Number(first["total_absolute_drift"]) : 0,
    rows,
  };
}
