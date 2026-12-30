// Every kind of bad request gets the right status and moves no money.
// npm run test:errors
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { createAccount, getBalance } from "../src/accounts";
import { deposit } from "../src/deposits";
import { app } from "../src/app";
import { pool } from "../src/db";

const server = app.listen(0);
await once(server, "listening");
const base = `http://localhost:${(server.address() as AddressInfo).port}`;

const ngn = await createAccount("NGN");
const ngn2 = await createAccount("NGN");
const usd = await createAccount("USD");
await deposit(ngn.id, 10_000n);
const A = ngn.id.toString();
const B = ngn2.id.toString();
const U = usd.id.toString();

type Case = {
  name: string;
  method: string;
  path: string;
  body?: string; // raw text, so we can send broken JSON too
  key?: string | null; // null = send no Idempotency-Key header
  expect: number;
  code?: string; // expected error.code
};
const json = (o: object) => JSON.stringify(o);
const transferBody = (o: object) => json({ from_account_id: A, to_account_id: B, amount: "100", ...o });

const cases: Case[] = [
  // ---- 400: the request itself is malformed ----
  { name: "body is not valid JSON", method: "POST", path: "/accounts", body: "{oops", expect: 400, code: "invalid_json" },
  { name: "unknown currency", method: "POST", path: "/accounts", body: json({ currency: "EUR" }), expect: 400 },
  { name: "lowercase currency", method: "POST", path: "/accounts", body: json({ currency: "ngn" }), expect: 400 },
  { name: "missing currency", method: "POST", path: "/accounts", body: json({}), expect: 400 },
  { name: "account id is not a number", method: "GET", path: "/accounts/abc", expect: 400 },
  { name: "account id is negative", method: "GET", path: "/accounts/-5", expect: 400 },
  { name: "transfer: no Idempotency-Key", method: "POST", path: "/transfers", body: transferBody({}), key: null, expect: 400 },
  { name: "transfer: key too long", method: "POST", path: "/transfers", body: transferBody({}), key: "k".repeat(256), expect: 400 },
  { name: "transfer: decimal amount", method: "POST", path: "/transfers", body: transferBody({ amount: "12.50" }), expect: 400 },
  { name: "transfer: decimal amount (number)", method: "POST", path: "/transfers", body: transferBody({ amount: 12.5 }), expect: 400 },
  { name: "transfer: negative amount", method: "POST", path: "/transfers", body: transferBody({ amount: "-100" }), expect: 400 },
  { name: "transfer: zero amount", method: "POST", path: "/transfers", body: transferBody({ amount: "0" }), expect: 400 },
  { name: "transfer: amount is text", method: "POST", path: "/transfers", body: transferBody({ amount: "lots" }), expect: 400 },
  { name: "transfer: amount over the limit", method: "POST", path: "/transfers", body: transferBody({ amount: "100000000000001" }), expect: 400 },
  { name: "transfer: missing amount", method: "POST", path: "/transfers", body: json({ from_account_id: A, to_account_id: B }), expect: 400 },
  { name: "transfer: missing receiver", method: "POST", path: "/transfers", body: json({ from_account_id: A, amount: "1" }), expect: 400 },
  { name: "transfer: to the same account", method: "POST", path: "/transfers", body: transferBody({ to_account_id: A }), expect: 400 },
  { name: "deposit: no Idempotency-Key", method: "POST", path: `/accounts/${A}/deposits`, body: json({ amount: "1" }), key: null, expect: 400 },
  { name: "deposit: decimal amount", method: "POST", path: `/accounts/${A}/deposits`, body: json({ amount: "1.5" }), expect: 400 },

  // ---- 404: the thing asked for does not exist ----
  { name: "get an account that does not exist", method: "GET", path: "/accounts/999999999", expect: 404, code: "not_found" },
  { name: "transfer from an account that does not exist", method: "POST", path: "/transfers", body: transferBody({ from_account_id: "999999999" }), expect: 404 },
  { name: "transfer to an account that does not exist", method: "POST", path: "/transfers", body: transferBody({ to_account_id: "999999999" }), expect: 404 },
  { name: "deposit into an account that does not exist", method: "POST", path: "/accounts/999999999/deposits", body: json({ amount: "1" }), expect: 404 },
  { name: "unknown URL", method: "GET", path: "/nothing-here", expect: 404, code: "route_not_found" },
  { name: "wrong method", method: "DELETE", path: `/accounts/${A}`, expect: 404, code: "route_not_found" },

  // ---- 422: valid request, but it breaks a money rule ----
  { name: "transfer more than the balance", method: "POST", path: "/transfers", body: transferBody({ amount: "10001" }), expect: 422, code: "insufficient_funds" },
  { name: "conversion too small (1 kobo to USD)", method: "POST", path: "/transfers", body: transferBody({ to_account_id: U, amount: "1" }), expect: 422, code: "amount_too_small" },
  { name: "transfer into a system cash account", method: "POST", path: "/transfers", body: transferBody({ to_account_id: "1" }), expect: 422, code: "invalid_account" },
  { name: "deposit into a system cash account", method: "POST", path: "/accounts/1/deposits", body: json({ amount: "1" }), expect: 422, code: "invalid_account" },
];

const balanceBefore = await getBalance(ngn.id);
let failures = 0;
for (const c of cases) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (c.key !== null) headers["Idempotency-Key"] = c.key ?? randomUUID();
  const res = await fetch(base + c.path, { method: c.method, headers, body: c.body });
  const text = await res.text();

  let code: string | undefined;
  try {
    code = JSON.parse(text)?.error?.code;
  } catch {
    code = undefined; // not JSON
  }
  const passed = res.status === c.expect && code !== undefined && (!c.code || code === c.code);
  if (!passed) failures++;
  console.log(
    `${passed ? "PASS" : "FAIL"}: ${String(res.status)} ${code ?? "(no JSON error)"}  ← ${c.name}` +
      (passed ? "" : `   [expected ${c.expect}${c.code ? " " + c.code : ""}]`),
  );
}

const moved = (await getBalance(ngn.id)) !== balanceBefore;
console.log(`${moved ? "FAIL" : "PASS"}: none of these requests moved any money`);
if (moved) failures++;

console.log(failures === 0 ? `\nAll ${cases.length + 1} error checks PASSED` : `\n${failures} check(s) FAILED`);
server.close();
await pool.end();
process.exit(failures === 0 ? 0 : 1);
