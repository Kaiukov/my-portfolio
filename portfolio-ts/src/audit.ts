import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Transaction audit log.
 *
 * Every write command runs inside one of the three entry points (CLI, REST API,
 * MCP) which set the audit context once. Commands call
 * `recordTransactionAudit()` inside their existing `runTx`, so an audit row is
 * written in the same DB transaction as the mutation it describes: a rollback
 * leaves no log row, and a commit always has one.
 */

export type AuditChannel = "cli" | "api" | "mcp" | "internal";
export type AuditOperation = "create" | "edit" | "delete";

export interface AuditContext {
  channel: AuditChannel;
  actor: string | null;
}

const DEFAULT_CONTEXT: AuditContext = { channel: "internal", actor: null };

const auditStorage = new AsyncLocalStorage<AuditContext>();

/** An actor label is stored verbatim; empty or whitespace-only means "not given". */
export function normalizeActor(actor: unknown): string | null {
  if (typeof actor !== "string") return null;
  const trimmed = actor.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 200) : null;
}

/**
 * Run `fn` with an audit context. The context is attached to the async call
 * chain, so it reaches the command and the helper without threading a parameter
 * through every function signature.
 */
export function runWithAuditContext<T>(
  ctx: { channel?: AuditChannel; actor?: string | null },
  fn: () => T,
): T {
  const context: AuditContext = {
    channel: ctx.channel ?? DEFAULT_CONTEXT.channel,
    actor: normalizeActor(ctx.actor),
  };
  return auditStorage.run(context, fn);
}

export function currentAuditContext(): AuditContext {
  return auditStorage.getStore() ?? DEFAULT_CONTEXT;
}

interface AuditTx {
  unsafe: (sql: string, params?: unknown[]) => Promise<unknown>;
}

export interface AuditEntry {
  operation: AuditOperation;
  transactionId: number;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
}

/**
 * Insert one audit row inside the caller's transaction. `before`/`after` are
 * full `transactions` row snapshots (all columns).
 */
export async function recordTransactionAudit(tx: AuditTx, entry: AuditEntry): Promise<void> {
  const { channel, actor } = currentAuditContext();
  // Pass the snapshot objects as-is: Bun encodes JS objects as JSON for jsonb
  // parameters (pre-stringifying would store a JSON string scalar instead).
  await tx.unsafe(
    `INSERT INTO transaction_log (channel, actor, operation, transaction_id, before, after)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb)`,
    [
      channel,
      actor,
      entry.operation,
      entry.transactionId,
      entry.before ?? null,
      entry.after ?? null,
    ],
  );
}
