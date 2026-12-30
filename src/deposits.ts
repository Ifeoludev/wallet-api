import type pg from "pg";
import { findAccount, systemAccountId } from "./accounts";
import { withTransaction } from "./db";
import { BusinessRuleError, ValidationError } from "./errors";
import { addEntry, recordTransfer } from "./ledger";

export function deposit(accountId: bigint, amount: bigint): Promise<bigint> {
  return withTransaction((client) => depositInTransaction(client, accountId, amount));
}

// The money comes from the system cash account of the same currency.
export async function depositInTransaction(
  client: pg.PoolClient,
  accountId: bigint,
  amount: bigint,
): Promise<bigint> {
  if (amount <= 0n) throw new ValidationError("Amount must be greater than zero");

  const account = await findAccount(client, accountId);
  if (account.type !== "user") {
    throw new BusinessRuleError("invalid_account", "Can only deposit into a user account");
  }
  const cashId = await systemAccountId(client, "cash", account.currency);

  const transferId = await recordTransfer(client, "deposit");
  await addEntry(client, transferId, cashId, amount, "debit");
  await addEntry(client, transferId, accountId, amount, "credit");
  return transferId;
}
