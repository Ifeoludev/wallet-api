import type pg from "pg";
import {
  findAccount,
  lockAccounts,
  systemAccountId,
  type Account,
  type Currency,
} from "./accounts";
import { withTransaction } from "./db";
import { BusinessRuleError, ValidationError } from "./errors";
import { addEntry, recordTransfer } from "./ledger";
import { convert, getRate, type Rate } from "./rates";

export type Transfer = {
  id: bigint;
  fromAccountId: bigint;
  toAccountId: bigint;
  amount: bigint;
  currency: Currency;
  receivedAmount: bigint;
  receivedCurrency: Currency;
  rate: Rate | null; // null when no conversion
};

// Test hook: lets the atomicity test crash a transfer halfway.
export type TransferOptions = { failBeforeCredit?: boolean };

type Conversion = { fromSideId: bigint; toSideId: bigint; rate: Rate };

export function transfer(
  fromId: bigint,
  toId: bigint,
  amount: bigint,
  options: TransferOptions = {},
): Promise<Transfer> {
  return withTransaction((client) => transferInTransaction(client, fromId, toId, amount, options));
}

export async function transferInTransaction(
  client: pg.PoolClient,
  fromId: bigint,
  toId: bigint,
  amount: bigint,
  options: TransferOptions = {},
): Promise<Transfer> {
  if (amount <= 0n) throw new ValidationError("Amount must be greater than zero");
  if (fromId === toId) throw new ValidationError("Cannot transfer to the same account");

  const conversion = await findConversion(client, fromId, toId);
  const ids = conversion ? [fromId, toId, conversion.fromSideId, conversion.toSideId] : [fromId, toId];
  const locked = await lockAccounts(client, ids);
  const from = locked.get(fromId)!;
  const to = locked.get(toId)!;
  checkTransferAllowed(from, to, amount);

  const received = conversion ? convert(amount, conversion.rate) : amount;
  if (received <= 0n) {
    throw new BusinessRuleError(
      "amount_too_small",
      `${amount} ${from.currency} is less than 1 ${to.currency} unit at the current rate`,
    );
  }

  const transferId = await recordTransfer(client, "transfer", conversion?.rate);
  await addEntry(client, transferId, fromId, amount, "debit");
  if (options.failBeforeCredit) throw new Error("Simulated crash between debit and credit");
  if (conversion) {
    // Each currency balances on its own through its conversion account.
    await addEntry(client, transferId, conversion.fromSideId, amount, "credit");
    await addEntry(client, transferId, conversion.toSideId, received, "debit");
  }
  await addEntry(client, transferId, toId, received, "credit");

  return {
    id: transferId,
    fromAccountId: fromId,
    toAccountId: toId,
    amount,
    currency: from.currency,
    receivedAmount: received,
    receivedCurrency: to.currency,
    rate: conversion?.rate ?? null,
  };
}

// Reading the currency without a lock is fine: it never changes.
async function findConversion(
  client: pg.PoolClient,
  fromId: bigint,
  toId: bigint,
): Promise<Conversion | null> {
  const from = await findAccount(client, fromId);
  const to = await findAccount(client, toId);
  if (from.currency === to.currency) return null;

  return {
    fromSideId: await systemAccountId(client, "conversion", from.currency),
    toSideId: await systemAccountId(client, "conversion", to.currency),
    rate: await getRate(client, from.currency, to.currency),
  };
}

// Call only after locking, so the balance can't change before we spend it.
function checkTransferAllowed(from: Account, to: Account, amount: bigint): void {
  if (from.type !== "user" || to.type !== "user") {
    throw new BusinessRuleError("invalid_account", "Transfers are only between user accounts");
  }
  if (from.balance < amount) {
    throw new BusinessRuleError("insufficient_funds", "Not enough money in the sender's account");
  }
}
