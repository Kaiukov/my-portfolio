import { describe, expect, test, mock, jest } from "bun:test";
import { currentAuditContext } from "../src/audit.js";

mock.module("../src/db.js", () => ({
  query: mock(),
  querySingle: mock(),
  getAssetMetadata: mock(async () => []),
  upsertAssetMetadata: mock(async () => {}),
  getSql: () => ({}),
  connect: () => {},
  close: async () => {},
}));

mock.module("../src/tx.js", () => ({
  runTx: mock(),
}));

const capturedContexts: unknown[] = [];
const mockAddTransaction = mock(async () => {
  capturedContexts.push(currentAuditContext());
  return { transaction: { id: 1 }, recalculated: true };
});

mock.module("../src/commands/add.js", () => ({
  addTransaction: mockAddTransaction,
  addDryRun: mock(async () => ({ dry_run: true, preview: {} })),
}));

const ADD_ARGS = ["add", "--date", "2026-01-10", "--asset", "AAA", "--action", "BUY", "--quantity", "1", "--price", "10", "--exchange", "X"];

describe("CLI audit channel and actor", () => {
  test("uses channel cli and the --actor value", async () => {
    const mod = await import("../src/cli.js");
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    try {
      await mod.dispatch(["bun", "src/cli.ts", ...ADD_ARGS, "--actor", "cli-bot"]);
    } finally {
      logSpy.mockRestore();
    }
    expect(capturedContexts.at(-1)).toEqual({ channel: "cli", actor: "cli-bot" });
  });

  test("falls back to PORTFOLIO_ACTOR and leaves actor NULL when neither is set", async () => {
    const mod = await import("../src/cli.js");
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    const previous = process.env["PORTFOLIO_ACTOR"];
    try {
      process.env["PORTFOLIO_ACTOR"] = "env-actor";
      await mod.dispatch(["bun", "src/cli.ts", ...ADD_ARGS]);
      expect(capturedContexts.at(-1)).toEqual({ channel: "cli", actor: "env-actor" });

      delete process.env["PORTFOLIO_ACTOR"];
      await mod.dispatch(["bun", "src/cli.ts", ...ADD_ARGS]);
      expect(capturedContexts.at(-1)).toEqual({ channel: "cli", actor: null });
    } finally {
      if (previous === undefined) delete process.env["PORTFOLIO_ACTOR"];
      else process.env["PORTFOLIO_ACTOR"] = previous;
      logSpy.mockRestore();
    }
  });

  test("read command transaction_log goes through dispatchRead and prints the envelope", async () => {
    const mod = await import("../src/cli.js");
    const printed: string[] = [];
    const logSpy = jest.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      printed.push(String(args[0]));
    });
    try {
      await mod.dispatch(["bun", "src/cli.ts", "transaction_log", "--limit", "5", "--transaction-id", "9"]);
    } finally {
      logSpy.mockRestore();
    }
    const envelope = JSON.parse(printed[0]);
    expect(envelope.command).toBe("transaction_log");
  });
});
