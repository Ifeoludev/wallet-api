import { randomUUID } from "node:crypto";
import type pg from "pg";
import { findAccount, lockAccounts, systemAccountId, type Account } from "./accounts";
import { pool, withTransaction, type Db } from "./db";
import { BusinessRuleError, NotFoundError } from "./errors";
import { addEntry, recordTransfer } from "./ledger";
import * as paystack from "./paystack";

export type PaymentStatus = "pending" | "success" | "failed" | "reversed";

export type Payment = {
  reference: string;
  kind: "deposit" | "withdrawal";
  account_id: bigint;
  amount: bigint; // kobo
  status: PaymentStatus;
  bank_code: string | null;
  account_number: string | null;
  account_name: string | null;
  transfer_id: bigint | null;
  created_at: Date;
  updated_at: Date;
};

export type BankDetails = { bankCode: string; accountNumber: string; accountName: string };

type WebhookEvent = {
  event?: string;
  data?: { reference?: string; amount?: number; currency?: string };
};

// Entries are written user → withdrawal_hold → paystack, so these transactions
// always lock accounts in the same order and can't deadlock each other.

// No money moves here. The account is credited only when Paystack confirms the payment.
export async function startDeposit(
  accountId: bigint,
  amount: bigint,
  email: string,
): Promise<{ reference: string; authorizationUrl: string }> {
  checkNairaUser(await findAccount(pool, accountId));
  const reference = randomUUID();
  // Saved before calling Paystack, so a payment can never arrive for a reference we don't know.
  await pool.query("INSERT INTO payments (reference, kind, account_id, amount) VALUES ($1, 'deposit', $2, $3)", [
    reference,
    accountId,
    amount,
  ]);
  try {
    const authorizationUrl = await paystack.initializeTransaction({ email, amount, reference });
    return { reference, authorizationUrl };
  } catch (err) {
    await setStatus(pool, reference, "failed");
    throw err;
  }
}

// The money leaves the balance now, so it can't be spent again while Paystack sends it.
export async function holdWithdrawal(
  client: pg.PoolClient,
  accountId: bigint,
  amount: bigint,
  bank: BankDetails,
): Promise<{ reference: string; transferId: bigint }> {
  const account = (await lockAccounts(client, [accountId])).get(accountId)!;
  checkNairaUser(account);
  if (account.balance < amount) {
    throw new BusinessRuleError("insufficient_funds", "Not enough money in the account");
  }
  const holdId = await systemAccountId(client, "withdrawal_hold", "NGN");

  const transferId = await recordTransfer(client, "withdrawal");
  await addEntry(client, transferId, accountId, amount, "debit");
  await addEntry(client, transferId, holdId, amount, "credit");

  const reference = randomUUID();
  await client.query(
    `INSERT INTO payments (reference, kind, account_id, amount, bank_code, account_number, account_name, transfer_id)
     VALUES ($1, 'withdrawal', $2, $3, $4, $5, $6, $7)`,
    [reference, accountId, amount, bank.bankCode, bank.accountNumber, bank.accountName, transferId],
  );
  return { reference, transferId };
}

// Runs after the hold is committed, once per withdrawal.
export async function sendPayout(reference: string): Promise<void> {
  const payment = await getPayment(reference);
  let status: string;
  try {
    const recipient = await paystack.createRecipient({
      name: payment.account_name!,
      accountNumber: payment.account_number!,
      bankCode: payment.bank_code!,
    });
    status = await paystack.initiateTransfer({ amount: payment.amount, recipient, reference });
  } catch (err) {
    // Paystack said no, so the money never left: give it back.
    // If we couldn't reach Paystack, leave it pending for the webhook or a verify.
    if (err instanceof paystack.PaystackError && err.rejected) {
      await applyWithdrawalResult(reference, "failed");
    } else {
      console.error(`Payout ${reference} outcome unknown:`, err);
    }
    return;
  }
  await applyWithdrawalResult(reference, status);
}

// Safe to call any number of times: only a pending payment changes.
export async function applyDepositResult(
  reference: string,
  result: { status: string; amount: bigint; currency: string },
): Promise<void> {
  const next = finalStatus(result.status);
  if (!next) return;

  await withTransaction(async (client) => {
    const payment = await lockPayment(client, reference);
    if (!payment || payment.kind !== "deposit" || payment.status !== "pending") return;

    // Only credit exactly what we asked Paystack to collect.
    if (next !== "success" || result.amount !== payment.amount || result.currency !== "NGN") {
      if (next === "success") console.error(`Deposit ${reference} paid a different amount, needs review`);
      await setStatus(client, reference, "failed");
      return;
    }

    const paystackId = await systemAccountId(client, "paystack", "NGN");
    const transferId = await recordTransfer(client, "deposit");
    await addEntry(client, transferId, payment.account_id, payment.amount, "credit");
    await addEntry(client, transferId, paystackId, payment.amount, "debit");
    await client.query(
      "UPDATE payments SET status = 'success', transfer_id = $2, updated_at = now() WHERE reference = $1",
      [reference, transferId],
    );
  });
}

// Safe to call any number of times: a result we've already applied is ignored.
export async function applyWithdrawalResult(reference: string, paystackStatus: string): Promise<void> {
  const next = finalStatus(paystackStatus);
  if (!next) return;

  await withTransaction(async (client) => {
    const payment = await lockPayment(client, reference);
    if (!payment || payment.kind !== "withdrawal") return;
    const { account_id: userId, amount } = payment;

    if (payment.status === "pending" && next === "success") {
      // The money reached the bank: it now leaves our Paystack balance.
      const transferId = await recordTransfer(client, "withdrawal_settlement");
      await addEntry(client, transferId, await systemAccountId(client, "withdrawal_hold", "NGN"), amount, "debit");
      await addEntry(client, transferId, await systemAccountId(client, "paystack", "NGN"), amount, "credit");
    } else if (payment.status === "pending") {
      const transferId = await recordTransfer(client, "withdrawal_refund");
      await addEntry(client, transferId, userId, amount, "credit");
      await addEntry(client, transferId, await systemAccountId(client, "withdrawal_hold", "NGN"), amount, "debit");
    } else if (payment.status === "success" && next === "reversed") {
      // The bank sent it back after it had already left.
      const transferId = await recordTransfer(client, "withdrawal_refund");
      await addEntry(client, transferId, userId, amount, "credit");
      await addEntry(client, transferId, await systemAccountId(client, "paystack", "NGN"), amount, "debit");
    } else {
      return; // already handled
    }
    await setStatus(client, reference, next);
  });
}

// For when Paystack's webhook can't reach us, e.g. while running on localhost.
export async function verifyPayment(reference: string): Promise<Payment> {
  const payment = await getPayment(reference);
  if (payment.kind === "deposit") {
    await applyDepositResult(reference, await paystack.verifyTransaction(reference));
  } else {
    await applyWithdrawalResult(reference, await paystack.verifyTransfer(reference));
  }
  return getPayment(reference);
}

export async function handleWebhookEvent(event: WebhookEvent): Promise<void> {
  const data = event.data;
  if (!data?.reference) return;

  if (event.event === "charge.success") {
    const amount = Number.isSafeInteger(data.amount) ? BigInt(data.amount!) : -1n;
    await applyDepositResult(data.reference, { status: "success", amount, currency: data.currency ?? "" });
  } else if (event.event?.startsWith("transfer.")) {
    // transfer.success, transfer.failed, transfer.reversed
    await applyWithdrawalResult(data.reference, event.event.slice("transfer.".length));
  }
}

export async function getPayment(reference: string): Promise<Payment> {
  const result = await pool.query<Payment>("SELECT * FROM payments WHERE reference = $1", [reference]);
  const payment = result.rows[0];
  if (!payment) throw new NotFoundError(`Payment ${reference} not found`);
  return payment;
}

// Paystack also reports in-between states like "pending" or "otp"; those change nothing yet.
function finalStatus(paystackStatus: string): "success" | "failed" | "reversed" | null {
  if (paystackStatus === "success" || paystackStatus === "failed" || paystackStatus === "reversed") {
    return paystackStatus;
  }
  return null;
}

function checkNairaUser(account: Account): void {
  if (account.type !== "user" || account.currency !== "NGN") {
    throw new BusinessRuleError("invalid_account", "Paystack payments need an NGN user account");
  }
}

async function lockPayment(client: pg.PoolClient, reference: string): Promise<Payment | undefined> {
  const result = await client.query<Payment>("SELECT * FROM payments WHERE reference = $1 FOR UPDATE", [reference]);
  return result.rows[0];
}

async function setStatus(db: Db, reference: string, status: PaymentStatus): Promise<void> {
  await db.query("UPDATE payments SET status = $2, updated_at = now() WHERE reference = $1", [reference, status]);
}
