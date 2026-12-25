import { querySingle } from "../db.js";
import { runTx } from "../tx.js";
import {
  ValidationError,
  parseDate,
  validatePositiveFloat,
  isStablecoin,
} from "../validators.js";
import { recordTransactionAudit } from "../audit.js";

const AUDIT_ROW_COLUMNS =
  `id, date, asset, action, quantity, asset_type, price, currency,
   fees, fee_currency, exchange, data_source, account, exchange_group_id,
   created_at, updated_at`;

export interface ExchangeResult {
  from: { asset: string; quantity: number };
  to: { asset: string; quantity: number };
  rate: number;
  date: string;
  transaction_ids: [number, number];
  exchange_group_id: string;
}

export async function exchangeCurrency(params: {
  dateStr: string;
  fromAsset: string;
  toAsset: string;
  quantity: number;
  rate: number;
}): Promise<ExchangeResult> {
  const date = parseDate(params.dateStr, "--date");
  validatePositiveFloat(params.quantity, "--quantity", "exchange");
  validatePositiveFloat(params.rate, "--rate", "exchange");

  const fromNorm = await querySingle<{ normalized: string }>(
    "SELECT normalize_cash_asset_sql($1, get_asset_type_sql($1)) AS normalized",
    [params.fromAsset],
  );
  const toNorm = await querySingle<{ normalized: string }>(
    "SELECT normalize_cash_asset_sql($1, get_asset_type_sql($1)) AS normalized",
    [params.toAsset],
  );

  if (fromNorm?.normalized === toNorm?.normalized) {
    throw new ValidationError(
      `--from and --to must be different assets; both are ${JSON.stringify(params.fromAsset)}.\n` +
        "Expected: --from <currency> --to <different currency>\n" +
        "Example:  portfolio exchange --date 01-01-2026 --from USD --to EURUSD=X --quantity 1000 --rate 0.92",
    );
  }

  // Cash-like validation via PostgreSQL — avoids duplicating domain logic
  let fromCashOk: boolean;
  let toCashOk: boolean;

  if (isStablecoin(params.fromAsset)) {
    fromCashOk = true;
  } else {
    const row = await querySingle<{ ok: boolean }>(
      "SELECT is_cash_like_sql($1) AS ok",
      [params.fromAsset],
    );
    fromCashOk = !!row?.ok;
  }

  if (isStablecoin(params.toAsset)) {
    toCashOk = true;
  } else {
    const row = await querySingle<{ ok: boolean }>(
      "SELECT is_cash_like_sql($1) AS ok",
      [params.toAsset],
    );
    toCashOk = !!row?.ok;
  }

  if (!fromCashOk) {
    throw new ValidationError(
      `Exchange --from asset must be cash-like, got ${JSON.stringify(params.fromAsset)}`,
    );
  }
  if (!toCashOk) {
    throw new ValidationError(
      `Exchange --to asset must be cash-like, got ${JSON.stringify(params.toAsset)}`,
    );
  }

  const targetAmount = params.quantity * params.rate;
  const exchangeGroupId = crypto.randomUUID();

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const result = await runTx(async (tx: any) => {
    const [fromAt] = (await tx.unsafe(
      "SELECT get_asset_type_sql($1) AS asset_type",
      [params.fromAsset],
    )) as { asset_type: string }[];
    const [toAt] = (await tx.unsafe(
      "SELECT get_asset_type_sql($1) AS asset_type",
      [params.toAsset],
    )) as { asset_type: string }[];

    const [fromIns] = (await tx.unsafe(
      `INSERT INTO transactions
       (date, asset, action, quantity, asset_type, price, currency,
        fees, fee_currency, exchange, data_source, account, exchange_group_id)
       VALUES ($1, $2, 'EXCHANGE_FROM', $3, $4, NULL, '', NULL, NULL, '', $5, NULL, $6)
       RETURNING id`,
      [
        date,
        params.fromAsset,
        -params.quantity,
        fromAt.asset_type,
        `→ ${params.toAsset} @ ${params.rate}`,
        exchangeGroupId,
      ],
    )) as { id: number }[];

    const [toIns] = (await tx.unsafe(
      `INSERT INTO transactions
       (date, asset, action, quantity, asset_type, price, currency,
        fees, fee_currency, exchange, data_source, account, exchange_group_id)
       VALUES ($1, $2, 'EXCHANGE_TO', $3, $4, NULL, '', NULL, NULL, '', $5, NULL, $6)
       RETURNING id`,
      [
        date,
        params.toAsset,
        targetAmount,
        toAt.asset_type,
        `← ${params.fromAsset} @ ${params.rate}`,
        exchangeGroupId,
      ],
    )) as { id: number }[];

    await tx.unsafe("SELECT refresh_daily_returns_sql($1)", [date]);

    for (const id of [fromIns.id, toIns.id]) {
      const [row] = (await tx.unsafe(
        `SELECT ${AUDIT_ROW_COLUMNS} FROM transactions WHERE id = $1`,
        [id],
      )) as Record<string, unknown>[];
      await recordTransactionAudit(tx, { operation: "create", transactionId: id, after: row });
    }

    return { fromId: fromIns.id, toId: toIns.id };
  });

  return {
    from: { asset: params.fromAsset, quantity: params.quantity },
    to: { asset: params.toAsset, quantity: Math.round(targetAmount * 1e6) / 1e6 },
    rate: params.rate,
    date,
    transaction_ids: [result.fromId, result.toId],
    exchange_group_id: exchangeGroupId,
  };
}
