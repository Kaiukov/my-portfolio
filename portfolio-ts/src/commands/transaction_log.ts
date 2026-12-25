import { query, querySingle } from "../db.js";

export interface TransactionLogRow {
  log_id: number;
  logged_at: string | null;
  channel: string;
  actor: string | null;
  operation: string;
  transaction_id: number;
  before: unknown | null;
  after: unknown | null;
}

export interface TransactionLogResult {
  data: TransactionLogRow[];
  total: number;
}

export const TRANSACTION_LOG_DEFAULT_LIMIT = 50;
export const TRANSACTION_LOG_MAX_LIMIT = 200;

export function clampTransactionLogLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit) || limit <= 0) return TRANSACTION_LOG_DEFAULT_LIMIT;
  return Math.min(Math.trunc(limit), TRANSACTION_LOG_MAX_LIMIT);
}

function toInt(val: unknown): number {
  const n = Number(val);
  return Number.isFinite(n) ? n : 0;
}

function formatTimestamp(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  if (val instanceof Date) return val.toISOString();
  return String(val);
}

function parseSnapshot(val: unknown): unknown | null {
  if (val === null || val === undefined) return null;
  if (typeof val === "string") {
    try {
      return JSON.parse(val);
    } catch {
      return val;
    }
  }
  return val;
}

function parseLogRow(row: Record<string, unknown>): TransactionLogRow {
  return {
    log_id: toInt(row["log_id"]),
    logged_at: formatTimestamp(row["logged_at"]),
    channel: String(row["channel"] ?? ""),
    actor: row["actor"] === null || row["actor"] === undefined ? null : String(row["actor"]),
    operation: String(row["operation"] ?? ""),
    transaction_id: toInt(row["transaction_id"]),
    before: parseSnapshot(row["before"]),
    after: parseSnapshot(row["after"]),
  };
}

/**
 * Read-only view of the transaction audit log. Single query used by CLI, REST
 * API and MCP (through dispatchRead). Newest entries first.
 */
export async function getTransactionLog(
  limit: number = TRANSACTION_LOG_DEFAULT_LIMIT,
  offset: number = 0,
  transactionId?: number,
): Promise<TransactionLogResult> {
  const safeLimit = clampTransactionLogLimit(limit);
  const safeOffset = Number.isFinite(offset) && offset > 0 ? Math.trunc(offset) : 0;

  const whereClauses: string[] = [];
  const params: unknown[] = [];

  if (transactionId !== undefined) {
    whereClauses.push(`transaction_id = $${params.length + 1}`);
    params.push(transactionId);
  }

  const whereSQL = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";

  const countRow = await querySingle<{ count: number }>(
    `SELECT COUNT(*)::int AS count FROM transaction_log ${whereSQL}`,
    params,
  );
  const total = toInt(countRow?.count ?? 0);

  const pageParams = [...params, safeLimit, safeOffset];
  const rows = (await query(
    `SELECT log_id, logged_at, channel, actor, operation, transaction_id, before, after
     FROM transaction_log ${whereSQL}
     ORDER BY logged_at DESC, log_id DESC
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    pageParams,
  )) as Record<string, unknown>[];

  return { data: rows.map(parseLogRow), total };
}
