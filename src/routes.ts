import { Router, type Response } from "express";
import type pg from "pg";
import { createAccount, getAccount, type Account } from "./accounts";
import { depositInTransaction } from "./deposits";
import { ValidationError } from "./errors";
import { hashRequest, runIdempotent, type WorkResult } from "./idempotency";
import { getPayment, holdWithdrawal, sendPayout, startDeposit, verifyPayment, type Payment } from "./payments";
import { assertConfigured } from "./paystack";
import { transferInTransaction, type Transfer } from "./transfers";
import {
  parseAmount,
  parseBankDetails,
  parseCurrency,
  parseEmail,
  parseId,
  parseIdempotencyKey,
} from "./validation";

export const router = Router();

router.post("/accounts", async (req, res) => {
  const account = await createAccount(parseCurrency(req.body?.currency));
  res.status(201).json(accountJson(account));
});

router.get("/accounts/:id", async (req, res) => {
  const account = await getAccount(parseId(req.params.id, "id"));
  res.json(accountJson(account));
});

router.post("/accounts/:id/deposits", async (req, res) => {
  const key = parseIdempotencyKey(req.get("Idempotency-Key"));
  const accountId = parseId(req.params.id, "id");
  const amount = parseAmount(req.body?.amount);

  const request = {
    endpoint: "POST /accounts/:id/deposits",
    account_id: accountId.toString(),
    amount: amount.toString(),
  };
  await respondOnce(res, key, request, async (client) => {
    const transferId = await depositInTransaction(client, accountId, amount);
    return {
      status: 201,
      body: { transfer_id: transferId.toString(), account_id: request.account_id, amount: request.amount },
      transferId,
    };
  });
});

router.post("/transfers", async (req, res) => {
  const key = parseIdempotencyKey(req.get("Idempotency-Key"));
  const fromId = parseId(req.body?.from_account_id, "from_account_id");
  const toId = parseId(req.body?.to_account_id, "to_account_id");
  const amount = parseAmount(req.body?.amount);
  // Checked before the key is claimed, so the client can fix the request and reuse the key.
  if (fromId === toId) throw new ValidationError("from_account_id and to_account_id must be different");

  const request = {
    endpoint: "POST /transfers",
    from_account_id: fromId.toString(),
    to_account_id: toId.toString(),
    amount: amount.toString(),
  };
  await respondOnce(res, key, request, async (client) => {
    const transfer = await transferInTransaction(client, fromId, toId, amount);
    return { status: 201, body: transferJson(transfer), transferId: transfer.id };
  });
});

// No Idempotency-Key needed: nothing moves until Paystack confirms, and each try gets its own reference.
router.post("/accounts/:id/paystack-deposits", async (req, res) => {
  assertConfigured();
  const accountId = parseId(req.params.id, "id");
  const amount = parseAmount(req.body?.amount);
  const email = parseEmail(req.body?.email);

  const { reference, authorizationUrl } = await startDeposit(accountId, amount, email);
  res.status(201).json({ reference, authorization_url: authorizationUrl, status: "pending" });
});

router.post("/accounts/:id/withdrawals", async (req, res) => {
  assertConfigured();
  const key = parseIdempotencyKey(req.get("Idempotency-Key"));
  const accountId = parseId(req.params.id, "id");
  const amount = parseAmount(req.body?.amount);
  const bank = parseBankDetails(req.body);

  const request = {
    endpoint: "POST /accounts/:id/withdrawals",
    account_id: accountId.toString(),
    amount: amount.toString(),
    bank_code: bank.bankCode,
    account_number: bank.accountNumber,
    account_name: bank.accountName,
  };
  const work = async (client: pg.PoolClient) => {
    const { reference, transferId } = await holdWithdrawal(client, accountId, amount, bank);
    return {
      status: 202, // accepted: Paystack finishes it later
      body: { reference, account_id: request.account_id, amount: request.amount, status: "pending" },
      transferId,
    };
  };
  // Only the first request sends the money, after the hold is saved.
  await respondOnce(res, key, request, work, (body) => sendPayout((body as { reference: string }).reference));
});

router.get("/payments/:reference", async (req, res) => {
  res.json(paymentJson(await getPayment(req.params.reference)));
});

// Asks Paystack for the result, in case its webhook couldn't reach us.
router.post("/payments/:reference/verify", async (req, res) => {
  assertConfigured();
  res.json(paymentJson(await verifyPayment(req.params.reference)));
});

// Runs `work` at most once per key; a repeated key gets the saved reply.
async function respondOnce(
  res: Response,
  key: string,
  request: Record<string, string>,
  work: (client: pg.PoolClient) => Promise<WorkResult>,
  afterFirstSuccess?: (body: unknown) => Promise<void>,
): Promise<void> {
  const result = await runIdempotent(key, hashRequest(request), work);
  if (!result.replayed && result.status < 300) await afterFirstSuccess?.(result.body);
  if (result.replayed) res.set("Idempotent-Replayed", "true");
  res.status(result.status).json(result.body);
}

// bigint can't go through JSON, so ids and amounts are sent as strings.
function accountJson(account: Account) {
  return {
    id: account.id.toString(),
    type: account.type,
    currency: account.currency,
    balance: account.balance.toString(),
    created_at: account.created_at,
  };
}

function paymentJson(p: Payment) {
  return {
    reference: p.reference,
    kind: p.kind,
    account_id: p.account_id.toString(),
    amount: p.amount.toString(),
    status: p.status,
    created_at: p.created_at,
    updated_at: p.updated_at,
  };
}

function transferJson(t: Transfer) {
  return {
    id: t.id.toString(),
    from_account_id: t.fromAccountId.toString(),
    to_account_id: t.toAccountId.toString(),
    amount: t.amount.toString(),
    currency: t.currency,
    received_amount: t.receivedAmount.toString(),
    received_currency: t.receivedCurrency,
    exchange_rate: t.rate
      ? { numerator: t.rate.numerator.toString(), denominator: t.rate.denominator.toString() }
      : null,
  };
}
