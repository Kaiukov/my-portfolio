import { querySingle } from "../db.js";
import { runTx } from "../tx.js";
import {
  ValidationError,
  NotFoundError,
  parseDate,
  validatePositiveFloat,
  validateNonNegativeFloat,
  validatePositiveInt,
  validateAssetSymbol,
  validateAction,
  validateCurrency,
  warnOnQuoteCurrencyMismatch,
  isStablecoin,
} from "../validators.js";
import { parseRow, type TransactionRow } from "./transactions.js";
import { recordTransactionAudit } from "../audit.js";

export interface EditChanges {
  dateStr?: string;
  asset?: string;
  action?: string;
  quantity?: number;
  price?: number;
  currency?: string;
  fees?: number;
  feeCurrency?: string;
  exchange?: string;
  dataSource?: string;
  account?: string;
}

export interface EditResult {
  before: TransactionRow;
  transaction: TransactionRow;
  recalculated: boolean;
  from_date: string;
}

export interface EditDryRunResult {
  dry_run: true;
  transaction_id: number;
  current: TransactionRow;
  proposed_changes: Record<string, string>;
}

async function fetchById(transId: number): Promise<TransactionRow | null> {
  const row = await querySingle<Record<string, unknown>>(
    `SELECT id, date, asset, action, quantity, asset_type, price, currency,
            fees, fee_currency, exchange, data_source, account, created_at, updated_at
     FROM transactions WHERE id = $1`,
    [transId],
  );
  return row ? parseRow(row) : null;
}

export async function editDryRun(
  transId: number,
  changes: EditChanges,
): Promise<EditDryRunResult> {
  validatePositiveInt(transId, "--id", "edit");

  const hasChanges = Object.values(changes).some((v) => v !== undefined);
  if (!hasChanges) {
    throw new ValidationError(
      "Provide at least one field to update.\n" +
        "Example: portfolio edit --id 42 --price 155.50",
    );
  }

  const existing = await fetchById(transId);
  if (!existing) throw new NotFoundError(`Transaction ID ${transId} not found`);

  const proposed: Record<string, string> = {};
  for (const [k, v] of Object.entries(changes)) {
    if (v !== undefined) proposed[k] = String(v);
  }

  return { dry_run: true, transaction_id: transId, current: existing, proposed_changes: proposed };
}

export async function editTransaction(
  transId: number,
  changes: EditChanges,
): Promise<EditResult> {
  validatePositiveInt(transId, "--id", "edit");

  const hasChanges = Object.values(changes).some((v) => v !== undefined);
  if (!hasChanges) {
    throw new ValidationError(
      "Provide at least one field to update.\n" +
        "Example: portfolio edit --id 42 --price 155.50",
    );
  }

  if (changes.action !== undefined) validateAction(changes.action);
  if (changes.asset !== undefined) validateAssetSymbol(changes.asset, changes.action ?? "");
  if (changes.currency !== undefined) validateCurrency(changes.currency, "--currency");
  if (changes.quantity !== undefined) validatePositiveFloat(changes.quantity, "--quantity", "edit");
  if (changes.price !== undefined) validatePositiveFloat(changes.price, "--price", "edit");
  if (changes.fees !== undefined) validateNonNegativeFloat(changes.fees, "--fees", "edit");

  const existing = await fetchById(transId);
  if (!existing) {
    throw new NotFoundError(
      `Transaction ID ${transId} not found.\n` +
        "Hint: run portfolio transactions to list IDs",
    );
  }

  const before = existing;
  const newDate = changes.dateStr ? parseDate(changes.dateStr, "--date") : existing.date;
  const newAction = (changes.action ?? existing.action).toUpperCase();
  const newQuantity = changes.quantity ?? existing.quantity;
  const newAsset = changes.asset ?? existing.asset;
  const assetRow = await querySingle<{ asset_type: string }>(
    "SELECT get_asset_type_sql($1) AS asset_type",
    [newAsset],
  );
  const newAssetType = assetRow?.asset_type ?? existing.asset_type;

  if (newAction === "BUY" || newAction === "SELL") {
    warnOnQuoteCurrencyMismatch(newAsset, changes.currency ?? existing.currency ?? undefined);
  }

  if (newAction === "FEE" || newAction === "TAX" || newAction === "DIVIDEND" || newAction === "INTEREST") {
    const finalPrice = changes.price !== undefined ? changes.price : existing.price;
    if (finalPrice != null) {
      throw new ValidationError(`${newAction} does not accept a price`);
    }
    if (!isStablecoin(newAsset)) {
      const cashRow = await querySingle<{ ok: boolean }>(
        "SELECT is_cash_like_sql($1) AS ok",
        [newAsset],
      );
      if (!cashRow?.ok) {
        throw new ValidationError(
          `${newAction} requires a cash asset, got ${newAsset}`,
        );
      }
    }
  }

  if (newAction === "STAKING_REWARD") {
    const finalPrice = changes.price !== undefined ? changes.price : existing.price;
    if (finalPrice != null) {
      throw new ValidationError("STAKING_REWARD does not accept a price");
    }
    const finalFees = changes.fees !== undefined ? changes.fees : existing.fees;
    if (finalFees != null && finalFees !== 0) {
      throw new ValidationError("STAKING_REWARD does not accept fees");
    }
    const cashLikeRow = await querySingle<{ ok: boolean }>(
      "SELECT is_cash_like_sql($1) AS ok",
      [newAsset],
    );
    if (newAssetType !== "crypto" || cashLikeRow?.ok) {
      throw new ValidationError(
        `STAKING_REWARD requires a non-cash crypto asset, got ${newAsset}`,
      );
    }
  }

  if (newAction === "SELL") {
    const row = await querySingle<{ net: string }>(
      `SELECT COALESCE(SUM(CASE WHEN action = 'BUY' THEN quantity
                               WHEN action = 'SELL' THEN -quantity
                               ELSE 0 END), 0)::text AS net
       FROM transactions WHERE asset = $1 AND date <= $2 AND id != $3`,
      [newAsset, newDate, transId],
    );
    const net = Number(row?.net ?? 0);
    if (newQuantity > net) {
      throw new ValidationError(
        `Cannot SELL ${newQuantity} of ${newAsset}: only ${net} shares held as of ${newDate}`,
      );
    }
  }

  const fromDate = newDate < existing.date ? newDate : existing.date;


  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const updated = await runTx(async (tx: any) => {
    const [atRow] = (await tx.unsafe(
      "SELECT get_asset_type_sql($1) AS asset_type",
      [newAsset],
    )) as { asset_type: string }[];
    const assetType = atRow?.asset_type ?? newAssetType;

    // Full row before the update, for the audit snapshot.
    const [beforeRow] = (await tx.unsafe(
      `SELECT id, date, asset, action, quantity, asset_type, price, currency,
              fees, fee_currency, exchange, data_source, account, exchange_group_id,
              created_at, updated_at
       FROM transactions WHERE id = $1`,
      [transId],
    )) as Record<string, unknown>[];

    const newFees = changes.fees !== undefined ? changes.fees : existing.fees;
    const newFeeCurrency = changes.feeCurrency !== undefined ? changes.feeCurrency : existing.fee_currency;

    const [updRow] = (await tx.unsafe(
      `UPDATE transactions SET
         date = $1, asset = $2, action = $3, quantity = $4, asset_type = $5,
         price = $6, currency = $7, fees = $8, fee_currency = $9,
         exchange = $10, data_source = $11, account = $12, updated_at = NOW()
       WHERE id = $13
       RETURNING id, date, asset, action, quantity, asset_type, price, currency,
                 fees, fee_currency, exchange, data_source, account, exchange_group_id,
                 created_at, updated_at`,
      [
        newDate,
        newAsset,
        newAction,
        newQuantity,
        assetType,
        changes.price !== undefined ? changes.price : existing.price,
        changes.currency ?? existing.currency,
        newFees,
        newFeeCurrency,
        changes.exchange ?? existing.exchange,
        changes.dataSource ?? existing.data_source,
        changes.account ?? existing.account,
        transId,
      ],
    )) as Record<string, unknown>[];

    await tx.unsafe("SELECT refresh_daily_returns_sql($1)", [fromDate]);

    await recordTransactionAudit(tx, {
      operation: "edit",
      transactionId: transId,
      before: beforeRow ?? (existing as unknown as Record<string, unknown>),
      after: updRow,
    });

    return updRow;
  });

  return { before, transaction: parseRow(updated), recalculated: true, from_date: fromDate };
}
