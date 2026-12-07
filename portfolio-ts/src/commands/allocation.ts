import { query, querySingle, getAssetMetadata } from "../db.js";
import type { AssetMetadataRow } from "../db.js";
import { getAssetMetadataFallback } from "../asset_metadata_fallback.js";
import { filterDustHoldings, type DustFilterMeta } from "../dust.js";

export interface SectorWeight {
  sector: string;
  weight: number;
}

export interface AllocationRow {
  asset: string;
  asset_type: string;
  asset_kind: string;
  net_quantity: number;
  value_usd: number;
  allocation_pct: number;
  sector?: string;
  sector_weights?: SectorWeight[];
  last_price?: number;
  day_gain_usd?: number;
}

export interface AllocationResult {
  as_of_date: string;
  portfolio_value: number;
  rows: AllocationRow[];
  dust_filter?: DustFilterMeta;
}

function num(val: unknown): number {
  const n = Number(val);
  return Number.isFinite(n) ? n : 0;
}

function str(val: unknown): string {
  if (val === null || val === undefined) return "";
  return String(val);
}

function optionalNum(val: unknown): number | undefined {
  if (val === null || val === undefined) return undefined;
  const n = Number(val);
  return Number.isFinite(n) ? n : undefined;
}

function parseSectorWeights(raw: unknown): SectorWeight[] | undefined {
  if (!raw) return undefined;
  if (Array.isArray(raw)) {
    const result: SectorWeight[] = [];
    for (const item of raw) {
      if (
        item &&
        typeof item === "object" &&
        typeof (item as Record<string, unknown>).sector === "string" &&
        typeof (item as Record<string, unknown>).weight === "number"
      ) {
        const sw = item as { sector: string; weight: number };
        result.push({ sector: sw.sector, weight: sw.weight });
      }
    }
    return result.length > 0 ? result : undefined;
  }
  if (typeof raw === "string") {
    try {
      return parseSectorWeights(JSON.parse(raw));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function hasSectorMetadata(
  sector: string | null | undefined,
  sectorWeights: SectorWeight[] | undefined,
): boolean {
  return Boolean(sector) || Boolean(sectorWeights && sectorWeights.length > 0);
}

export async function getAllocation(
  asOfDate?: string,
  includeDust = false,
): Promise<AllocationResult> {
  const actualDate = asOfDate ?? new Date().toISOString().split("T")[0];

  const rawRows = await query<Record<string, unknown>>(
    "SELECT asset, asset_type, asset_kind, net_quantity, value_usd, allocation_pct, last_price, prev_price, day_gain_usd FROM portfolio_allocation_sql($1)",
    [actualDate],
  );

  const assetNames = [...new Set(rawRows.map((r) => str(r["asset"])).filter(Boolean))];

  let metaMap = new Map<string, AssetMetadataRow>();
  if (assetNames.length > 0) {
    try {
      const metaRows = await getAssetMetadata();
      if (metaRows && Array.isArray(metaRows)) {
        for (const m of metaRows) {
          metaMap.set(m.asset, m);
        }
      }
    } catch {
      // graceful degradation — metadata is best-effort enrichment
    }
  }

  const allocRows: AllocationRow[] = rawRows.map((r) => {
    const asset = str(r["asset"]);
    const meta = metaMap.get(asset);
    const parsedSectorWeights = parseSectorWeights(meta?.sector_weights);
    const fallback = !hasSectorMetadata(meta?.sector, parsedSectorWeights)
      ? getAssetMetadataFallback(asset, str(r["asset_kind"]))
      : undefined;
    const row: AllocationRow = {
      asset,
      asset_type: str(r["asset_type"]),
      asset_kind: str(r["asset_kind"]),
      net_quantity: num(r["net_quantity"]),
      value_usd: num(r["value_usd"]),
      allocation_pct: num(r["allocation_pct"]),
      sector: meta?.sector ?? fallback?.sector ?? undefined,
      sector_weights: parsedSectorWeights ?? fallback?.sector_weights,
    };
    const lastPrice = optionalNum(r["last_price"]);
    if (lastPrice !== undefined) row.last_price = lastPrice;
    const dayGain = optionalNum(r["day_gain_usd"]);
    if (dayGain !== undefined) row.day_gain_usd = dayGain;
    return row;
  });

  const { rows: filteredRows, meta: dustFilter } = filterDustHoldings(allocRows, includeDust);

  const totalRow = await querySingle<{ portfolio_value: unknown }>(
    "SELECT portfolio_value_asof_sql($1) AS portfolio_value",
    [actualDate],
  );
  const portfolio_value = num(totalRow?.portfolio_value);

  return { as_of_date: actualDate, portfolio_value, rows: filteredRows, dust_filter: dustFilter };
}
