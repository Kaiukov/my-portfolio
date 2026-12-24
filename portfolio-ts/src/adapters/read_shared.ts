import { success, error, buildPagination, type Envelope } from "../response.js";
import { toWriteErrorEnvelope } from "./shared.js";
import { getStatus } from "../commands/status.js";
import { getSummary } from "../commands/summary.js";
import { getCash } from "../commands/cash.js";
import { getCashDrag } from "../commands/cash_drag.js";
import { getCurrencyExposure } from "../commands/currency_exposure.js";
import { getIncome } from "../commands/income.js";
import { getRealizedGains } from "../commands/realized_gains.js";
import { getAllocation } from "../commands/allocation.js";
import { getRebalance } from "../commands/rebalance.js";
import { getConcentration } from "../commands/concentration.js";
import { getDiversification } from "../commands/diversification.js";
import { getDecomposition } from "../commands/decomposition.js";
import { getPerformance } from "../commands/performance.js";
import { getMwr } from "../commands/mwr.js";
import { getTransactions } from "../commands/transactions.js";
import { getTransactionLog, clampTransactionLogLimit } from "../commands/transaction_log.js";
import { getReport } from "../commands/report.js";
import { getHealth } from "../commands/health.js";
import { verifyPrices } from "../commands/verify_prices.js";
import { getWidget } from "../commands/widget.js";
import { getPriceFreshness } from "../commands/freshness.js";
import { getAssetMetadataRecords } from "../commands/asset_metadata.js";
import { getProjection } from "../commands/projection.js";
import { getWithdrawal } from "../commands/withdrawal.js";
import { getAssetAnalysis } from "../commands/asset_analysis.js";
import { strField, intField, floatField } from "../mcp/adapter.js";

type JsonObject = Record<string, unknown>;

function asOfVal(args: JsonObject): string | undefined {
  return strField(args, "as_of") ?? strField(args, "asOf");
}

function boolField(args: JsonObject, ...keys: string[]): boolean {
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(args, key)) continue;
    const raw = args[key];
    if (typeof raw === "boolean") return raw;
    if (typeof raw === "number") {
      if (raw === 1) return true;
      if (raw === 0) return false;
      continue;
    }
    if (typeof raw === "string") {
      const normalized = raw.trim().toLowerCase();
      if (normalized === "true" || normalized === "1") return true;
      if (normalized === "false" || normalized === "0") return false;
    }
  }
  return false;
}

/**
 * Shared read dispatcher — single source of truth for CLI, API, and MCP.
 * Takes a command name and JSON args object, returns a full envelope.
 * This is the canonical read path; all adapters must delegate here.
 */
export async function dispatchRead(
  toolName: string,
  args: JsonObject,
): Promise<Envelope> {
  try {
    if (toolName === "status") {
      const asOf = asOfVal(args);
      const includeDust = boolField(args, "include_dust", "includeDust", "include-dust");
      const freshnessMeta = await getPriceFreshness(asOf);
      const [status, allocation] = await Promise.all([
        getStatus(asOf),
        getAllocation(asOf, includeDust),
      ]);
      return success(
        "status",
        status,
        null,
        undefined,
        {
          ...(freshnessMeta as unknown as Record<string, unknown>),
          dust_filter: allocation.dust_filter,
        },
      );
    }

    if (toolName === "summary") {
      const asOf = asOfVal(args);
      const includeDust = boolField(args, "include_dust", "includeDust", "include-dust");
      const freshnessMeta = await getPriceFreshness(asOf);
      const [summary, allocation] = await Promise.all([
        getSummary(asOf),
        getAllocation(asOf, includeDust),
      ]);
      // Summary.holding_count is a presentation count: visible holdings only unless dust is included.
      const data = {
        ...summary,
        holding_count: includeDust ? summary.holding_count : allocation.rows.length,
      };
      return success(
        "summary",
        data,
        null,
        undefined,
        {
          ...(freshnessMeta as unknown as Record<string, unknown>),
          dust_filter: allocation.dust_filter,
        },
      );
    }

    if (toolName === "cash") {
      const asOf = asOfVal(args);
      const freshnessMeta = await getPriceFreshness(asOf);
      const data = await getCash(asOf);
      return success("cash", data, data.rows.length, undefined, freshnessMeta as unknown as Record<string, unknown>);
    }

    if (toolName === "cash_drag") {
      const asOf = asOfVal(args);
      const fromDate = strField(args, "from_date") ?? strField(args, "fromDate");
      const benchmarkReturnRate = floatField(args, "benchmark_return_rate", "benchmarkReturnRate");
      const cashReturnRate = floatField(args, "cash_return_rate", "cashReturnRate");
      const freshnessMeta = await getPriceFreshness(asOf);
      const data = await getCashDrag({ asOfDate: asOf, fromDate, benchmarkReturnRate, cashReturnRate });
      return success("cash_drag", data, null, undefined, freshnessMeta as unknown as Record<string, unknown>);
    }

    if (toolName === "currency_exposure") {
      const asOf = asOfVal(args);
      const freshnessMeta = await getPriceFreshness(asOf);
      const data = await getCurrencyExposure(asOf);
      return success("currency_exposure", data, data.rows.length, undefined, freshnessMeta as unknown as Record<string, unknown>);
    }

    if (toolName === "income") {
      const asOf = asOfVal(args);
      const fromDate = strField(args, "from_date") ?? strField(args, "fromDate");
      const asset = strField(args, "asset");
      const data = await getIncome(asOf, fromDate, asset);
      return success("income", data, data.rows.length);
    }

    if (toolName === "realized_gains") {
      const fromDate = strField(args, "from_date") ?? strField(args, "fromDate");
      const toDate = strField(args, "to_date") ?? strField(args, "toDate");
      const asset = strField(args, "asset");
      const byYear = (args["by_year"] ?? args["byYear"]) === true;
      const data = await getRealizedGains({ fromDate, toDate, asset, byYear });
      return success("realized_gains", data, data.rows.length);
    }

    if (toolName === "allocation") {
      const asOf = asOfVal(args);
      const includeDust = boolField(args, "include_dust", "includeDust", "include-dust");
      const freshnessMeta = await getPriceFreshness(asOf);
      const data = await getAllocation(asOf, includeDust);
      const { dust_filter, ...visibleData } = data;
      return success(
        "allocation",
        visibleData,
        visibleData.rows.length,
        undefined,
        {
          ...(freshnessMeta as unknown as Record<string, unknown>),
          dust_filter,
        },
      );
    }

    if (toolName === "rebalance") {
      const targetStr = strField(args, "target");
      if (!targetStr) {
        return error("rebalance", "VALIDATION_ERROR", "target is required (e.g. { target: \"VTI=50,VXUS=20,BND=30\" })");
      }
      const asOf = asOfVal(args);
      const data = await getRebalance(targetStr, asOf);
      return success("rebalance", data, data.rows.length);
    }

    if (toolName === "concentration") {
      const asOf = asOfVal(args);
      const includeDust = boolField(args, "include_dust", "includeDust", "include-dust");
      const topN = intField(args, "top_n", "topN");
      const freshnessMeta = await getPriceFreshness(asOf);
      const data = await getConcentration(asOf, topN, includeDust);
      const { dust_filter, ...visibleData } = data;
      return success(
        "concentration",
        visibleData,
        null,
        undefined,
        {
          ...(freshnessMeta as unknown as Record<string, unknown>),
          dust_filter,
        },
      );
    }

    if (toolName === "diversification") {
      const asOf = asOfVal(args);
      const lookbackDays = intField(args, "lookback_days", "lookbackDays") ?? 252;
      const minCorrelation = (args["min_correlation"] ?? args["minCorrelation"]) as number | undefined;
      const freshnessMeta = await getPriceFreshness(asOf);
      const data = await getDiversification(asOf, lookbackDays, minCorrelation ?? 0.0);
      return success("diversification", data, null, undefined, freshnessMeta as unknown as Record<string, unknown>);
    }

    if (toolName === "decomposition") {
      const asOf = asOfVal(args);
      const freshnessMeta = await getPriceFreshness(asOf);
      const data = await getDecomposition(asOf);
      return success("decomposition", data, null, undefined, freshnessMeta as unknown as Record<string, unknown>);
    }

    if (toolName === "performance") {
      const asOfDate = asOfVal(args);
      const benchmark = strField(args, "benchmark");
      const fromDate = strField(args, "from_date") ?? strField(args, "fromDate");
      const period = strField(args, "period");
      const inflationRate = strField(args, "inflation_rate") ?? strField(args, "inflationRate");
      const freshnessMeta = await getPriceFreshness(asOfDate);
      const { data, benchmark: resolvedBenchmark } = await getPerformance({ asOfDate, benchmark, fromDate, period, inflationRate });
      const meta = { ...(freshnessMeta as unknown as Record<string, unknown>), benchmark: resolvedBenchmark };
      return success("performance", data, null, undefined, meta);
    }

    if (toolName === "mwr") {
      const asOf = asOfVal(args);
      const freshnessMeta = await getPriceFreshness(asOf);
      const data = await getMwr(asOf);
      return success("mwr", data, null, undefined, freshnessMeta as unknown as Record<string, unknown>);
    }

    if (toolName === "transactions") {
      const limit = intField(args, "limit") ?? 50;
      const offset = intField(args, "offset") ?? 0;
      const startDate = strField(args, "start_date") ?? strField(args, "startDate");
      const endDate = strField(args, "end_date") ?? strField(args, "endDate");
      const { data, total } = await getTransactions(limit, offset, startDate, endDate);
      const pagination = buildPagination(limit, offset, total);
      return success("transactions", data, data.length, pagination);
    }

    if (toolName === "transaction_log") {
      const limit = clampTransactionLogLimit(intField(args, "limit"));
      const offset = Math.max(0, intField(args, "offset") ?? 0);
      const transactionId = intField(args, "transaction_id", "transactionId", "transaction-id");
      const { data, total } = await getTransactionLog(limit, offset, transactionId);
      const pagination = buildPagination(limit, offset, total);
      return success("transaction_log", data, data.length, pagination);
    }

    if (toolName === "report") {
      const limit = intField(args, "limit") ?? 50;
      const offset = intField(args, "offset") ?? 0;
      const startDate = strField(args, "start_date") ?? strField(args, "startDate");
      const endDate = strField(args, "end_date") ?? strField(args, "endDate");
      const { data, total } = await getReport(limit, offset, startDate, endDate);
      const pagination = buildPagination(limit, offset, total);
      return success("report", data, data.length, pagination);
    }

    if (toolName === "health") {
      const maxAgeDays = intField(args, "max_age_days", "maxAgeDays");
      const data = await getHealth(maxAgeDays);
      return success("health", data);
    }

    if (toolName === "verify_prices") {
      const maxAgeDays = intField(args, "max_age_days", "maxAgeDays");
      const data = await verifyPrices(maxAgeDays);
      return success("verify_prices", data);
    }

    if (toolName === "widget") {
      const days = intField(args, "days") ?? 30;
      const asOf = asOfVal(args);
      const data = await getWidget(days, asOf);
      return success("widget", data, data.series.length);
    }

    if (toolName === "asset_metadata") {
      const asset = strField(args, "asset");
      const refresh = (args["refresh"]) === true || args["refresh"] === "true";
      const data = await getAssetMetadataRecords({ asset, refresh });
      return success("asset_metadata", data, data.assets.length);
    }

    if (toolName === "projection") {
      const asOfDate = asOfVal(args);
      const monthlyContribution = floatField(args, "monthly_contribution", "monthlyContribution", "monthly-contribution");
      const annualReturnRate = floatField(args, "annual_return_rate", "annualReturnRate", "annual-return-rate");
      const targetValue = floatField(args, "target_value", "targetValue", "target-value");
      const projectionYears = intField(args, "projection_years", "projectionYears", "projection-years");
      const inflationRate = floatField(args, "inflation_rate", "inflationRate", "inflation-rate");
      const data = await getProjection({
        asOfDate,
        monthlyContribution,
        annualReturnRate,
        targetValue,
        projectionYears,
        inflationRate,
      });
      return success("projection", data);
    }

    if (toolName === "withdrawal") {
      const asOfDate = asOfVal(args);
      const annualWithdrawal = floatField(args, "annual_withdrawal", "annualWithdrawal", "annual-withdrawal");
      const withdrawalRate = floatField(args, "withdrawal_rate", "withdrawalRate", "withdrawal-rate");
      const timeHorizonYears = intField(args, "time_horizon_years", "timeHorizonYears", "time-horizon-years");
      const expectedReturn = floatField(args, "expected_return", "expectedReturn", "expected-return");
      const inflationRate = floatField(args, "inflation_rate", "inflationRate", "inflation-rate");
      const data = await getWithdrawal({
        asOfDate,
        annualWithdrawal,
        withdrawalRate,
        timeHorizonYears,
        expectedReturn,
        inflationRate,
      });
      return success("withdrawal", data);
    }

    if (toolName === "asset_analysis") {
      const ticker = strField(args, "ticker");
      const asset = strField(args, "asset");
      if (!ticker && !asset) {
        return error("asset_analysis", "VALIDATION_ERROR", "ticker or asset is required");
      }
      const period = strField(args, "period");
      const lookbackDays = intField(args, "lookback_days", "lookbackDays");
      const benchmark = strField(args, "benchmark");
      const asOfDate =
        strField(args, "as_of") ??
        strField(args, "as_of_date") ??
        strField(args, "asOf") ??
        strField(args, "asOfDate");
      const riskFreeRate = floatField(args, "risk_free_rate", "riskFreeRate");
      const data = await getAssetAnalysis({
        ticker,
        asset,
        period: period as Parameters<typeof getAssetAnalysis>[0]["period"],
        lookbackDays,
        benchmark,
        asOfDate,
        riskFreeRate,
      });
      return success("asset_analysis", data);
    }

    return error("mcp", "NOT_FOUND", `Unsupported MCP read tool: ${toolName}`);
  } catch (err) {
    return toWriteErrorEnvelope(toolName, err).body;
  }
}
