import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const BASE_URL = process.env.PORTFOLIO_DB_URL;
const MAYBE_SKIP = BASE_URL ? describe : describe.skip;

const SCHEMA = `audit_it_${process.pid}_${Date.now()}`;
const SQL_DIR = join(import.meta.dir, "..", "..", "portfolio_db", "sql");
const SQL_FILES = ["schema.sql", "functions.sql", "procedures.sql", "views.sql", "triggers.sql"];
const ROOT = join(import.meta.dir, "..");

function scopedUrl(base: string, schema: string): string {
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}options=-c%20search_path%3D${schema}`;
}

function runCli(url: string, args: string[], extraEnv: Record<string, string> = {}) {
  const proc = Bun.spawnSync(["bun", "src/cli.ts", ...args], {
    cwd: ROOT,
    env: { ...process.env, PORTFOLIO_DB_URL: url, ...extraEnv },
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = proc.stdout.toString();
  return { code: proc.exitCode, envelope: stdout ? JSON.parse(stdout) : null, stderr: proc.stderr.toString() };
}

MAYBE_SKIP("integration: transaction audit log (#389)", () => {
  let admin: SQL;
  let scoped: string;

  beforeAll(async () => {
    admin = new SQL(BASE_URL!, { max: 1 });
    await admin.unsafe(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.unsafe(`CREATE SCHEMA ${SCHEMA}`);

    scoped = scopedUrl(BASE_URL!, SCHEMA);
    // In-process REST/MCP calls in this file connect through the shared db module.
    process.env["PORTFOLIO_DB_URL"] = scoped;
    const ddl = new SQL(scoped, { max: 1 });
    try {
      for (const file of SQL_FILES) {
        await ddl.unsafe(readFileSync(join(SQL_DIR, file), "utf-8"));
      }
    } finally {
      await ddl.end();
    }

    await admin.unsafe(
      `INSERT INTO ${SCHEMA}.prices (date, ticker, price) VALUES
         ('2026-01-05', 'AUDA', 100), ('2026-01-10', 'AUDA', 110), ('2026-01-11', 'AUDA', 111)`,
    );
  });

  afterAll(async () => {
    if (admin) {
      await admin.unsafe(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
      await admin.end();
    }
  });

  test("CLI add/edit/delete write audit rows with channel, actor and snapshots", async () => {
    const add = runCli(scoped, [
      "add", "--date", "2026-01-10", "--asset", "AUDA", "--action", "BUY",
      "--quantity", "2", "--price", "110", "--currency", "USD", "--exchange", "TestBroker",
      "--actor", "cli-bot",
    ]);
    expect(add.code).toBe(0);
    expect(add.envelope.ok).toBe(true);
    const txId = add.envelope.data.transaction.id as number;

    const edit = runCli(scoped, ["edit", "--id", String(txId), "--price", "111"]);
    expect(edit.code).toBe(0);
    expect(edit.envelope.ok).toBe(true);

    const del = runCli(scoped, ["delete", "--id", String(txId), "--confirm"]);
    expect(del.code).toBe(0);
    expect(del.envelope.ok).toBe(true);

    const rows = await admin.unsafe(
      `SELECT log_id::int AS log_id, channel, actor, operation, transaction_id::int AS transaction_id,
              COALESCE(before ? 'price', false) AS before_has_price,
              COALESCE(after ? 'price', false) AS after_has_price,
              before->>'price' AS before_price, after->>'price' AS after_price,
              COALESCE(after ? 'exchange_group_id', false) AS after_has_group
       FROM ${SCHEMA}.transaction_log ORDER BY log_id`,
    );
    expect(rows.length).toBe(3);

    expect(rows[0]).toMatchObject({
      channel: "cli", actor: "cli-bot", operation: "create", transaction_id: txId,
      before_has_price: false, after_has_price: true, after_price: "110", after_has_group: true,
    });
    expect(rows[1]).toMatchObject({
      channel: "cli", actor: null, operation: "edit", transaction_id: txId,
      before_has_price: true, after_has_price: true, before_price: "110", after_price: "111",
    });
    expect(rows[2]).toMatchObject({
      channel: "cli", actor: null, operation: "delete", transaction_id: txId,
      before_has_price: true, after_has_price: false, before_price: "111",
    });
  });

  test("REST API and MCP writes record their own channel", async () => {
    const { handleRequest } = await import("../src/api/server.js");
    const { mcpWrite } = await import("../src/mcp/adapter.js");

    const res = await handleRequest(
      new Request("http://localhost/transactions", {
        method: "POST",
        headers: { "content-type": "application/json", "x-portfolio-actor": "api-bot" },
        body: JSON.stringify({
          date: "2026-01-10", asset: "AUDA", action: "BUY", quantity: 1,
          price: 110, currency: "USD", exchange: "TestBroker",
        }),
      }),
    );
    const apiEnvelope = (await res.json()) as { ok: boolean; data?: { transaction?: { id: number } } };
    expect(apiEnvelope.ok).toBe(true);
    const apiTxId = apiEnvelope.data!.transaction!.id;

    const mcpEnvelope = (await mcpWrite("add_transaction", {
      date: "2026-01-10", asset: "AUDA", action: "BUY", quantity: 1,
      price: 110, currency: "USD", exchange: "TestBroker", actor: "mcp-agent",
    })) as { ok: boolean; data?: { transaction?: { id: number } } };
    expect(mcpEnvelope.ok).toBe(true);
    const mcpTxId = mcpEnvelope.data!.transaction!.id;

    const rows = await admin.unsafe(
      `SELECT channel, actor, operation, transaction_id::int AS transaction_id FROM ${SCHEMA}.transaction_log
       WHERE transaction_id IN ($1, $2) ORDER BY log_id`,
      [apiTxId, mcpTxId],
    );
    expect(rows.map((r: any) => [r.channel, r.actor, r.operation, r.transaction_id])).toEqual([
      ["api", "api-bot", "create", apiTxId],
      ["mcp", "mcp-agent", "create", mcpTxId],
    ]);
  });

  test("the log is readable through CLI, REST API and MCP from the same reader", async () => {
    const cli = runCli(scoped, ["transaction_log", "--limit", "3"]);
    expect(cli.code).toBe(0);
    expect(cli.envelope.ok).toBe(true);
    expect(cli.envelope.command).toBe("transaction_log");
    expect(cli.envelope.data.length).toBe(3);
    const total = cli.envelope.meta.pagination.total as number;
    expect(total).toBe(5);

    const { handleRequest } = await import("../src/api/server.js");
    const res = await handleRequest(new Request("http://localhost/transaction_log?limit=3"));
    const apiEnv = (await res.json()) as any;
    expect(res.status).toBe(200);
    expect(apiEnv.ok).toBe(true);
    expect(apiEnv.data.length).toBe(3);
    expect(apiEnv.meta.pagination.total).toBe(total);

    const { mcpRead } = await import("../src/mcp/read.js");
    const mcpEnv = (await mcpRead("transaction_log", { limit: 3 })) as any;
    expect(mcpEnv.ok).toBe(true);
    expect(mcpEnv.data.length).toBe(3);
    expect(mcpEnv.meta.pagination.total).toBe(total);

    // newest first: log_id descending
    expect(cli.envelope.data.map((r: any) => r.log_id)).toEqual(
      [...cli.envelope.data.map((r: any) => r.log_id)].sort((a: number, b: number) => b - a),
    );
  });

  test("a failing write leaves no audit row", async () => {
    const before = Number((await admin.unsafe(`SELECT COUNT(*)::int AS c FROM ${SCHEMA}.transaction_log`))[0].c);

    const add = runCli(scoped, [
      "add", "--date", "2026-01-10", "--asset", "AUDA", "--action", "BUY",
      "--quantity", "1", "--price", "110", "--currency", "USD", "--exchange", "TestBroker",
    ]);
    expect(add.envelope.ok).toBe(true);
    const txId = add.envelope.data.transaction.id as number;
    const afterAdd = Number((await admin.unsafe(`SELECT COUNT(*)::int AS c FROM ${SCHEMA}.transaction_log`))[0].c);
    expect(afterAdd).toBe(before + 1);

    // Removing the price makes the recalculation inside the transaction fail.
    await admin.unsafe(`DELETE FROM ${SCHEMA}.prices WHERE ticker = 'AUDA'`);
    const failedEdit = runCli(scoped, ["edit", "--id", String(txId), "--price", "112"]);
    expect(failedEdit.envelope.ok).toBe(false);

    const afterFail = Number((await admin.unsafe(`SELECT COUNT(*)::int AS c FROM ${SCHEMA}.transaction_log`))[0].c);
    expect(afterFail).toBe(afterAdd);

    const row = await admin.unsafe(`SELECT price FROM ${SCHEMA}.transactions WHERE id = $1`, [txId]);
    expect(Number(row[0].price)).toBe(110);
  });
});
