// Paystack deposits and withdrawals, against a fake Paystack running locally.
// npm run test:paystack
import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import { createAccount, getBalance, systemAccountId } from "../src/accounts";
import { app } from "../src/app";
import { pool } from "../src/db";
import { deposit } from "../src/deposits";
import { reconcile } from "../src/reconcile";

let ok = true;
function check(passed: boolean, message: string) {
  console.log(`${passed ? "PASS" : "FAIL"}: ${message}`);
  if (!passed) ok = false;
}

// ---- A fake Paystack: same paths and response shapes, answers we control ----
const SECRET = "sk_test_fake_secret";
const fake = {
  amounts: new Map<string, number>(), // reference -> amount asked for at initialize
  transactionStatus: "success",
  transferStatus: "pending",
  rejectTransfer: false,
  transferCalls: 0,
};
const paystackApp = express();
paystackApp.use(express.json());
paystackApp.use((req, res, next) => {
  if (req.get("authorization") !== `Bearer ${SECRET}`) {
    res.status(401).json({ status: false, message: "Invalid key" });
    return;
  }
  next();
});
paystackApp.post("/transaction/initialize", (req, res) => {
  fake.amounts.set(req.body.reference, req.body.amount);
  res.json({
    status: true,
    data: { authorization_url: `https://checkout.paystack.com/${req.body.reference}`, reference: req.body.reference },
  });
});
paystackApp.get("/transaction/verify/:reference", (req, res) => {
  const amount = fake.amounts.get(req.params.reference);
  res.json({ status: true, data: { status: fake.transactionStatus, amount, currency: "NGN" } });
});
paystackApp.post("/transferrecipient", (_req, res) => {
  res.json({ status: true, data: { recipient_code: "RCP_fake" } });
});
paystackApp.post("/transfer", (_req, res) => {
  fake.transferCalls++;
  if (fake.rejectTransfer) {
    res.status(400).json({ status: false, message: "Your balance is not enough to fulfil this request" });
    return;
  }
  res.json({ status: true, data: { status: fake.transferStatus } });
});
paystackApp.get("/transfer/verify/:reference", (_req, res) => {
  res.json({ status: true, data: { status: fake.transferStatus } });
});

const paystackServer = paystackApp.listen(0);
await once(paystackServer, "listening");
process.env.PAYSTACK_SECRET_KEY = SECRET;
process.env.PAYSTACK_BASE_URL = `http://localhost:${(paystackServer.address() as AddressInfo).port}`;

const server = app.listen(0);
await once(server, "listening");
const base = `http://localhost:${(server.address() as AddressInfo).port}`;

async function post(path: string, body: object, headers: Record<string, string> = {}) {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null), replayed: res.headers.get("Idempotent-Replayed") };
}

/** Sends a webhook signed like Paystack signs it (or with a given bad signature). */
async function sendWebhook(event: object, signature?: string) {
  const raw = JSON.stringify(event);
  const res = await fetch(`${base}/webhooks/paystack`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-paystack-signature": signature ?? createHmac("sha512", SECRET).update(raw).digest("hex"),
    },
    body: raw,
  });
  return res.status;
}

async function paymentStatus(reference: string) {
  const res = await fetch(`${base}/payments/${reference}`);
  return ((await res.json()) as { status: string }).status;
}

const holdId = await systemAccountId(pool, "withdrawal_hold", "NGN");
const bank = { bank_code: "057", account_number: "0000000000", account_name: "Ada Obi" };

// ---- Deposits ----
console.log("\nDeposit: start a checkout");
const ada = await createAccount("NGN");
const start = await post(`/accounts/${ada.id}/paystack-deposits`, { amount: "500000", email: "ada@example.com" });
const ref1 = start.body?.reference as string;
check(start.status === 201 && String(start.body?.authorization_url).includes(ref1), "returns a checkout link and a reference");
check((await getBalance(ada.id)) === 0n, "no money is credited before Paystack confirms");

console.log("\nDeposit: a fake webhook");
check((await sendWebhook({ event: "charge.success", data: { reference: ref1, amount: 500000, currency: "NGN" } }, "bad")) === 401, "a webhook with a wrong signature is rejected (401)");
check((await getBalance(ada.id)) === 0n, "and credits nothing");

console.log("\nDeposit: the real webhook, delivered 5 times at once");
const success1 = { event: "charge.success", data: { reference: ref1, amount: 500000, currency: "NGN" } };
const statuses = await Promise.all(Array.from({ length: 5 }, () => sendWebhook(success1)));
check(statuses.every((s) => s === 200), "every delivery gets 200, so Paystack stops retrying");
check((await getBalance(ada.id)) === 500_000n, "the account is credited exactly once (₦5,000)");
check((await paymentStatus(ref1)) === "success", "the payment is marked success");

console.log("\nDeposit: a webhook with a different amount");
const start2 = await post(`/accounts/${ada.id}/paystack-deposits`, { amount: "100000", email: "ada@example.com" });
const ref2 = start2.body?.reference as string;
await sendWebhook({ event: "charge.success", data: { reference: ref2, amount: 999999, currency: "NGN" } });
check((await getBalance(ada.id)) === 500_000n, "a payment for the wrong amount is not credited");
check((await paymentStatus(ref2)) === "failed", "and is marked failed for review");

console.log("\nDeposit: confirmed with verify instead of a webhook");
const start3 = await post(`/accounts/${ada.id}/paystack-deposits`, { amount: "200000", email: "ada@example.com" });
const ref3 = start3.body?.reference as string;
const verified = await post(`/payments/${ref3}/verify`, {});
check(verified.body?.status === "success", "verify asks Paystack and marks it success");
await sendWebhook({ event: "charge.success", data: { reference: ref3, amount: 200000, currency: "NGN" } });
check((await getBalance(ada.id)) === 700_000n, "a late webhook after verify does not credit it twice");

console.log("\nDeposit: wrong account or input");
const usd = await createAccount("USD");
check((await post(`/accounts/${usd.id}/paystack-deposits`, { amount: "100", email: "a@b.co" })).status === 422, "a USD account is refused (Paystack here is naira only)");
check((await post(`/accounts/${ada.id}/paystack-deposits`, { amount: "100", email: "not-an-email" })).status === 400, "a bad email is refused");

// ---- Withdrawals ----
console.log("\nWithdrawal: sent, then confirmed by webhook");
const bayo = await createAccount("NGN");
await deposit(bayo.id, 1_000_000n); // ₦10,000
const holdBefore = await getBalance(holdId);
const w1 = await post(`/accounts/${bayo.id}/withdrawals`, { amount: "300000", ...bank }, { "Idempotency-Key": randomUUID() });
const wref1 = w1.body?.reference as string;
check(w1.status === 202 && w1.body?.status === "pending", "returns 202 pending");
check((await getBalance(bayo.id)) === 700_000n, "the money leaves the balance straight away");
check((await getBalance(holdId)) - holdBefore === 300_000n, "and sits in the withdrawal hold");
await sendWebhook({ event: "transfer.success", data: { reference: wref1 } });
check((await paymentStatus(wref1)) === "success", "transfer.success marks it success");
check((await getBalance(holdId)) === holdBefore, "and clears it from the hold");

console.log("\nWithdrawal: Paystack's transfer fails later");
const w2 = await post(`/accounts/${bayo.id}/withdrawals`, { amount: "100000", ...bank }, { "Idempotency-Key": randomUUID() });
const wref2 = w2.body?.reference as string;
await Promise.all([1, 2, 3].map(() => sendWebhook({ event: "transfer.failed", data: { reference: wref2 } })));
check((await getBalance(bayo.id)) === 700_000n, "the money comes back once, even with 3 webhooks");
check((await paymentStatus(wref2)) === "failed", "the withdrawal is marked failed");

console.log("\nWithdrawal: Paystack refuses it straight away");
fake.rejectTransfer = true;
const w3 = await post(`/accounts/${bayo.id}/withdrawals`, { amount: "100000", ...bank }, { "Idempotency-Key": randomUUID() });
fake.rejectTransfer = false;
check((await paymentStatus(w3.body?.reference as string)) === "failed", "it is marked failed");
check((await getBalance(bayo.id)) === 700_000n, "and the money is back in the balance");

console.log("\nWithdrawal: retried with the same Idempotency-Key");
const key = randomUUID();
const callsBefore = fake.transferCalls;
const first = await post(`/accounts/${bayo.id}/withdrawals`, { amount: "50000", ...bank }, { "Idempotency-Key": key });
const retry = await post(`/accounts/${bayo.id}/withdrawals`, { amount: "50000", ...bank }, { "Idempotency-Key": key });
check(retry.replayed === "true" && retry.body?.reference === first.body?.reference, "the retry gets the same reply");
check(fake.transferCalls - callsBefore === 1, "Paystack is asked to send the money only once");
check((await getBalance(bayo.id)) === 650_000n, "and the balance is reduced only once");

console.log("\nWithdrawal: a transfer reversed after it succeeded");
fake.transferStatus = "success";
const w5 = await post(`/accounts/${bayo.id}/withdrawals`, { amount: "50000", ...bank }, { "Idempotency-Key": randomUUID() });
const wref5 = w5.body?.reference as string;
check((await paymentStatus(wref5)) === "success", "an instant success from Paystack is applied straight away");
await sendWebhook({ event: "transfer.reversed", data: { reference: wref5 } });
check((await paymentStatus(wref5)) === "reversed" && (await getBalance(bayo.id)) === 650_000n, "a later reversal gives the money back");
fake.transferStatus = "pending";

console.log("\nWithdrawal: more than the balance");
const callsBefore2 = fake.transferCalls;
const tooMuch = await post(`/accounts/${bayo.id}/withdrawals`, { amount: "99999999", ...bank }, { "Idempotency-Key": randomUUID() });
check(tooMuch.status === 422 && tooMuch.body?.error?.code === "insufficient_funds", "refused with 422 insufficient_funds");
check(fake.transferCalls === callsBefore2, "and Paystack is never called");

// ---- Whole database ----
console.log("\nWhole database");
for (const c of await reconcile(pool)) check(c.passed, c.name);

console.log(ok ? "\nPASSED" : "\nFAILED");
server.close();
paystackServer.close();
await pool.end();
process.exit(ok ? 0 : 1);
