import { describe, expect, test, mock, beforeEach } from "bun:test";

const mockQuerySingle = mock();
const mockQuery = mock();
const mockRunTx = mock();

mock.module("../src/db.js", () => ({
  query: mockQuery,
  querySingle: mockQuerySingle,
  getAssetMetadata: mock(async () => []),
  upsertAssetMetadata: mock(async () => {}),
  getSql: () => ({}),
  connect: () => {},
  close: async () => {},
}));

mock.module("../src/tx.js", () => ({
  runTx: mockRunTx,
}));

const { runWithAuditContext, currentAuditContext, normalizeActor, recordTransactionAudit } =
  await import("../src/audit.js");

interface TxCall {
  sql: string;
  params?: unknown[];
}

function fakeTx(handler: (sql: string, params?: unknown[]) => unknown) {
  const calls: TxCall[] = [];
  const unsafe = mock(async (sql: string, params?: unknown[]) => {
    calls.push({ sql, params });
    return handler(sql, params);
  });
  return { tx: { unsafe }, calls };
}

function auditCalls(calls: TxCall[]): TxCall[] {
  return calls.filter((c) => c.sql.includes("INSERT INTO transaction_log"));
}

beforeEach(() => {
  mockQuerySingle.mockReset();
  mockQuery.mockReset();
  mockRunTx.mockReset();
});

describe("audit context", () => {
  test("defaults to channel internal with a NULL actor", () => {
    expect(currentAuditContext()).toEqual({ channel: "internal", actor: null });
  });

  test("runWithAuditContext sets the context for the call and restores it afterwards", async () => {
    const inner = await runWithAuditContext({ channel: "api", actor: " bot-1 " }, () =>
      currentAuditContext());
    expect(inner).toEqual({ channel: "api", actor: "bot-1" });
    expect(currentAuditContext()).toEqual({ channel: "internal", actor: null });

    const nested = await runWithAuditContext({ channel: "cli", actor: null }, () =>
      runWithAuditContext({ channel: "mcp", actor: "x" }, () => currentAuditContext()));
    expect(nested).toEqual({ channel: "mcp", actor: "x" });
  });

  test("normalizeActor keeps a value verbatim, maps empty/blank to null, caps length", () => {
    expect(normalizeActor("alice")).toBe("alice");
    expect(normalizeActor("  alice  ")).toBe("alice");
    expect(normalizeActor("")).toBeNull();
    expect(normalizeActor("   ")).toBeNull();
    expect(normalizeActor(undefined)).toBeNull();
    expect(normalizeActor("a".repeat(500))!.length).toBe(200);
  });
});

describe("recordTransactionAudit", () => {
  test("inserts one row with the current channel/actor and object snapshots", async () => {
    const row = { id: 7, asset: "AAA", price: 100 };
    const { calls } = fakeTx(() => []);
    const tx = { unsafe: mock(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return [];
    }) };

    await runWithAuditContext({ channel: "api", actor: "api-bot" }, () =>
      recordTransactionAudit(tx as never, {
        operation: "create",
        transactionId: 7,
        after: row,
      }));

    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain("INSERT INTO transaction_log");
    expect(calls[0].params!.slice(0, 4)).toEqual(["api", "api-bot", "create", 7]);
    expect(calls[0].params![4]).toBeNull();
    // Object, not a pre-stringified value (that would store a jsonb string scalar).
    expect(calls[0].params![5]).toBe(row);
  });

  test("outside any entry point the channel is internal and the actor NULL", async () => {
    const calls: TxCall[] = [];
    const tx = { unsafe: mock(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return [];
    }) };
    await recordTransactionAudit(tx as never, { operation: "delete", transactionId: 3, before: { id: 3 } });
    expect(calls[0].params!.slice(0, 4)).toEqual(["internal", null, "delete", 3]);
  });
});

describe("write commands record audit rows inside their transaction", () => {
  test("addTransaction: create with full after snapshot", async () => {
    mockQuerySingle.mockResolvedValue({ asset_type: "stock_usd", price: 100 });
    const row = {
      id: 11, date: "2026-01-10", asset: "AAA", action: "BUY", quantity: 1,
      asset_type: "stock_usd", price: 100, currency: "USD", fees: null, fee_currency: null,
      exchange: "X", data_source: "", account: null, exchange_group_id: null,
      created_at: new Date("2026-01-10T00:00:00Z"), updated_at: null,
    };
    const { tx, calls } = fakeTx((sql) => {
      if (sql.includes("INSERT INTO transactions")) return [{ id: 11 }];
      if (sql.includes("SELECT id, date")) return [row];
      return [];
    });
    mockRunTx.mockImplementation(async (fn: (t: unknown) => Promise<unknown>) => fn(tx));

    const { addTransaction } = await import("../src/commands/add.js");
    await runWithAuditContext({ channel: "mcp", actor: "mcp-agent" }, () =>
      addTransaction({ dateStr: "2026-01-10", asset: "AAA", action: "BUY", quantity: 1, price: 100, exchange: "X" }));

    const audits = auditCalls(calls);
    expect(audits).toHaveLength(1);
    expect(audits[0].params!.slice(0, 4)).toEqual(["mcp", "mcp-agent", "create", 11]);
    expect(audits[0].params![4]).toBeNull();
    expect(audits[0].params![5]).toEqual(row);
  });

  test("editTransaction: edit with before and after snapshots", async () => {
    const existing = {
      id: 5, date: "2026-01-01", asset: "AAA", action: "BUY", quantity: 1,
      asset_type: "stock_usd", price: 100, currency: "USD", fees: null, fee_currency: null,
      exchange: "X", data_source: "", account: null, created_at: "2026-01-01T00:00:00.000Z", updated_at: null,
    };
    mockQuerySingle
      .mockResolvedValueOnce(existing)
      .mockResolvedValueOnce({ asset_type: "stock_usd" });
    const beforeRow = { ...existing, exchange_group_id: null };
    const afterRow = { ...existing, price: 101, exchange_group_id: null };
    const { tx, calls } = fakeTx((sql) => {
      if (sql.includes("get_asset_type_sql")) return [{ asset_type: "stock_usd" }];
      if (sql.includes("SELECT id, date") && sql.includes("WHERE id = $1")) return [beforeRow];
      if (sql.includes("UPDATE transactions")) return [afterRow];
      return [];
    });
    mockRunTx.mockImplementation(async (fn: (t: unknown) => Promise<unknown>) => fn(tx));

    const { editTransaction } = await import("../src/commands/edit.js");
    await runWithAuditContext({ channel: "cli", actor: null }, () =>
      editTransaction(5, { price: 101 }));

    const audits = auditCalls(calls);
    expect(audits).toHaveLength(1);
    expect(audits[0].params!.slice(0, 4)).toEqual(["cli", null, "edit", 5]);
    expect(audits[0].params![4]).toEqual(beforeRow);
    expect(audits[0].params![5]).toEqual(afterRow);
  });

  test("deleteTransaction: delete with the removed row snapshot", async () => {
    mockQuerySingle.mockResolvedValue({
      id: 42, date: new Date("2026-01-15"), action: "BUY", exchange_group_id: null,
    });
    const removed = { id: 42, date: "2026-01-15", asset: "AAA", action: "BUY", quantity: 1 };
    const { tx, calls } = fakeTx((sql) => {
      if (sql.includes("DELETE FROM transactions")) return [removed];
      return [];
    });
    mockRunTx.mockImplementation(async (fn: (t: unknown) => Promise<unknown>) => fn(tx));

    const { deleteTransaction } = await import("../src/commands/delete.js");
    await runWithAuditContext({ channel: "api", actor: "api-bot" }, () =>
      deleteTransaction(42, true));

    const audits = auditCalls(calls);
    expect(audits).toHaveLength(1);
    expect(audits[0].params!.slice(0, 4)).toEqual(["api", "api-bot", "delete", 42]);
    expect(audits[0].params![4]).toEqual(removed);
    expect(audits[0].params![5]).toBeNull();
  });

  test("group delete: one delete entry per removed leg", async () => {
    mockQuerySingle.mockResolvedValue({
      id: 99, date: new Date("2026-02-01"), action: "EXCHANGE_FROM", exchange_group_id: "g-1",
    });
    const legs = [
      { id: 99, action: "EXCHANGE_FROM", exchange_group_id: "g-1" },
      { id: 100, action: "EXCHANGE_TO", exchange_group_id: "g-1" },
    ];
    const { tx, calls } = fakeTx((sql) => {
      if (sql.includes("DELETE FROM transactions")) return legs;
      return [];
    });
    mockRunTx.mockImplementation(async (fn: (t: unknown) => Promise<unknown>) => fn(tx));

    const { deleteTransaction } = await import("../src/commands/delete.js");
    await runWithAuditContext({ channel: "mcp", actor: null }, () => deleteTransaction(99, true));

    const audits = auditCalls(calls);
    expect(audits.map((a) => a.params!.slice(2, 4))).toEqual([
      ["delete", 99],
      ["delete", 100],
    ]);
    expect(audits[0].params![4]).toEqual(legs[0]);
  });

  test("exchangeCurrency: one create entry per leg", async () => {
    mockQuerySingle
      .mockResolvedValueOnce({ normalized: "USD" })
      .mockResolvedValueOnce({ normalized: "EUR" })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: true });
    const rows: Record<number, Record<string, unknown>> = {
      7: { id: 7, action: "EXCHANGE_FROM", exchange_group_id: "g-9" },
      8: { id: 8, action: "EXCHANGE_TO", exchange_group_id: "g-9" },
    };
    const { tx, calls } = fakeTx((sql, params) => {
      if (sql.includes("get_asset_type_sql")) return [{ asset_type: "cash_base" }];
      if (sql.includes("EXCHANGE_FROM")) return [{ id: 7 }];
      if (sql.includes("EXCHANGE_TO")) return [{ id: 8 }];
      if (sql.includes("FROM transactions WHERE id = $1")) return [rows[Number(params![0])]];
      return [];
    });
    mockRunTx.mockImplementation(async (fn: (t: unknown) => Promise<unknown>) => fn(tx));

    const { exchangeCurrency } = await import("../src/commands/exchange.js");
    await runWithAuditContext({ channel: "cli", actor: "cli-exchange" }, () =>
      exchangeCurrency({ dateStr: "2026-01-10", fromAsset: "USD", toAsset: "EUR", quantity: 10, rate: 0.9 }));

    const audits = auditCalls(calls);
    expect(audits.map((a) => a.params!.slice(2, 4))).toEqual([
      ["create", 7],
      ["create", 8],
    ]);
    expect(audits[0].params![5]).toEqual(rows[7]);
  });

  test("applySplit: create with snapshot", async () => {
    mockQuerySingle.mockResolvedValue({ ok: false });
    const row = { id: 30, action: "SPLIT", quantity: 2 };
    const { tx, calls } = fakeTx((sql) => {
      if (sql.includes("get_asset_type_sql")) return [{ asset_type: "stock_usd" }];
      if (sql.includes("INSERT INTO transactions")) return [{ id: 30 }];
      if (sql.includes("SELECT id, date")) return [row];
      return [];
    });
    mockRunTx.mockImplementation(async (fn: (t: unknown) => Promise<unknown>) => fn(tx));

    const { applySplit } = await import("../src/commands/split.js");
    await runWithAuditContext({ channel: "api", actor: null }, () =>
      applySplit({ dateStr: "2026-01-12", asset: "AAA", ratio: 2 }));

    const audits = auditCalls(calls);
    expect(audits).toHaveLength(1);
    expect(audits[0].params!.slice(2, 4)).toEqual(["create", 30]);
    expect(audits[0].params![5]).toEqual(row);
  });

  test("applyStakingReward: create with snapshot", async () => {
    mockQuerySingle.mockResolvedValue({ asset_type: "crypto", cash_like: false });
    const row = { id: 31, action: "STAKING_REWARD", quantity: 0.001 };
    const { tx, calls } = fakeTx((sql) => {
      if (sql.includes("INSERT INTO transactions")) return [{ id: 31 }];
      if (sql.includes("SELECT id, date")) return [row];
      return [];
    });
    mockRunTx.mockImplementation(async (fn: (t: unknown) => Promise<unknown>) => fn(tx));

    const { applyStakingReward } = await import("../src/commands/reward.js");
    await runWithAuditContext({ channel: "cli", actor: "cli-reward" }, () =>
      applyStakingReward({ dateStr: "2026-01-11", asset: "BTC-USD", quantity: 0.001, exchange: "Binance" }));

    const audits = auditCalls(calls);
    expect(audits).toHaveLength(1);
    expect(audits[0].params!.slice(0, 4)).toEqual(["cli", "cli-reward", "create", 31]);
  });
});

describe("read tool transaction_log", () => {
  test("returns a paginated envelope newest first via the shared reader", async () => {
    mockQuerySingle.mockResolvedValue({ count: 5 });
    mockQuery.mockResolvedValue([
      {
        log_id: 10, logged_at: new Date("2026-01-11T10:00:00Z"), channel: "mcp", actor: null,
        operation: "delete", transaction_id: 4, before: "{\"id\":4}", after: null,
      },
      {
        log_id: 9, logged_at: new Date("2026-01-11T09:00:00Z"), channel: "cli", actor: "alice",
        operation: "create", transaction_id: 5, before: null, after: { id: 5 },
      },
    ]);

    const { dispatchRead } = await import("../src/adapters/read_shared.js");
    const envelope: any = await dispatchRead("transaction_log", { limit: 2, offset: 1 });

    expect(envelope.ok).toBe(true);
    const data = envelope.data as Array<Record<string, unknown>>;
    expect(envelope.command).toBe("transaction_log");
    expect(data).toHaveLength(2);
    expect(data[0].log_id).toBe(10);
    expect(data[0].before).toEqual({ id: 4 });
    expect(data[1].after).toEqual({ id: 5 });
    expect(envelope.meta.pagination).toEqual({
      limit: 2, offset: 1, total: 5, has_more: true, next_offset: 3,
    });

    const countSql = mockQuerySingle.mock.calls[0][0] as string;
    expect(countSql).toContain("FROM transaction_log");
    const listSql = mockQuery.mock.calls[0][0] as string;
    expect(listSql).toContain("ORDER BY logged_at DESC, log_id DESC");
  });

  test("filters by transaction_id", async () => {
    mockQuerySingle.mockResolvedValue({ count: 1 });
    mockQuery.mockResolvedValue([]);

    const { dispatchRead } = await import("../src/adapters/read_shared.js");
    await dispatchRead("transaction_log", { transaction_id: 42 });

    expect(mockQuerySingle.mock.calls[0][1]).toEqual([42]);
    expect(mockQuery.mock.calls[0][1]).toEqual([42, 50, 0]);
  });

  test("clamps limit to the maximum and rejects nothing silently", async () => {
    mockQuerySingle.mockResolvedValue({ count: 0 });
    mockQuery.mockResolvedValue([]);

    const { dispatchRead } = await import("../src/adapters/read_shared.js");
    const envelope: any = await dispatchRead("transaction_log", { limit: 100000 });
    expect(envelope.meta.pagination?.limit).toBe(200);
    expect(mockQuery.mock.calls[0][1]).toEqual([200, 0]);
  });
});

describe("channel and actor from entry points", () => {
  test("MCP: channel mcp, actor from the tool argument, NULL when absent", async () => {
    const { mcpWrite } = await import("../src/mcp/adapter.js");
    const seen: unknown[] = [];
    const write: any = {
      addTransaction: mock(async () => {
        seen.push(currentAuditContext());
        return { transaction: { id: 1 }, recalculated: true };
      }),
    };

    await mcpWrite(
      "add_transaction",
      { date: "2026-01-10", asset: "AAA", action: "BUY", quantity: 1, price: 10, exchange: "X", actor: "mcp-agent" },
      { write },
    );
    await mcpWrite(
      "add_transaction",
      { date: "2026-01-10", asset: "AAA", action: "BUY", quantity: 1, price: 10, exchange: "X" },
      { write },
    );

    expect(seen).toEqual([
      { channel: "mcp", actor: "mcp-agent" },
      { channel: "mcp", actor: null },
    ]);
  });

  test("REST API: channel api and actor from X-Portfolio-Actor header", async () => {
    const { handleRequest } = await import("../src/api/server.js");
    const seen: unknown[] = [];
    const write: any = {
      addTransaction: mock(async () => {
        seen.push(currentAuditContext());
        return { transaction: { id: 1 }, recalculated: true };
      }),
    };
    const body = JSON.stringify({
      date: "2026-01-10", asset: "AAA", action: "BUY", quantity: 1, price: 10, exchange: "X",
    });

    await handleRequest(
      new Request("http://localhost/transactions", {
        method: "POST",
        headers: { "content-type": "application/json", "x-portfolio-actor": "api-bot" },
        body,
      }),
      { write },
    );
    await handleRequest(
      new Request("http://localhost/transactions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      }),
      { write },
    );

    expect(seen).toEqual([
      { channel: "api", actor: "api-bot" },
      { channel: "api", actor: null },
    ]);
  });

  test("REST API exposes GET /transaction_log through the shared reader", async () => {
    const { handleRequest } = await import("../src/api/server.js");
    mockQuerySingle.mockResolvedValue({ count: 1 });
    mockQuery.mockResolvedValue([
      {
        log_id: 1, logged_at: new Date("2026-01-10T00:00:00Z"), channel: "api", actor: "api-bot",
        operation: "create", transaction_id: 7, before: null, after: { id: 7 },
      },
    ]);

    const res = await handleRequest(new Request("http://localhost/transaction_log?transaction_id=7"));
    const envelope = (await res.json()) as Record<string, any>;

    expect(res.status).toBe(200);
    expect(envelope.ok).toBe(true);
    expect(envelope.command).toBe("transaction_log");
    expect(envelope.data[0].transaction_id).toBe(7);
    expect(mockQuery.mock.calls[0][1]).toEqual([7, 50, 0]);
  });
});
