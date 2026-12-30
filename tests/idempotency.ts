// Retries with the same Idempotency-Key move money once, over real HTTP.
// npm run test:idempotency
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { createAccount, getBalance } from "../src/accounts";
import { deposit } from "../src/deposits";
import { app } from "../src/app";
import { pool } from "../src/db";

let ok = true;
function check(passed: boolean, message: string) {
  console.log(`${passed ? "PASS" : "FAIL"}: ${message}`);
  if (!passed) ok = false;
}

// Start the real API on a random free port.
const server = app.listen(0);
await once(server, "listening");
const base = `http://localhost:${(server.address() as AddressInfo).port}`;

/** POST /transfers and return the status, the raw body text and the replay header. */
async function postTransfer(body: object, key?: string) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (key !== undefined) headers["Idempotency-Key"] = key;
  const res = await fetch(`${base}/transfers`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  return { status: res.status, text: await res.text(), replayed: res.headers.get("Idempotent-Replayed") };
}

async function countTransfers(): Promise<bigint> {
  const r = await pool.query<{ n: bigint }>(
    "SELECT COUNT(*)::bigint AS n FROM transfers WHERE type = 'transfer'",
  );
  return r.rows[0]!.n;
}

const ada = await createAccount("NGN");
const bayo = await createAccount("NGN");
await deposit(ada.id, 100_000n); // Ada has ₦1,000.00
const body = { from_account_id: ada.id.toString(), to_account_id: bayo.id.toString(), amount: "5000" };

// ---- Test 1: the same transfer 20 times at once ----
console.log("\nTest 1: the same transfer (same key) sent 20 times at once");
{
  const key = randomUUID();
  const transfersBefore = await countTransfers();
  const replies = await Promise.all(Array.from({ length: 20 }, () => postTransfer(body, key)));

  const statuses = new Set(replies.map((r) => r.status));
  const bodies = new Set(replies.map((r) => r.text));
  const originals = replies.filter((r) => r.replayed === null).length;
  console.log(`  statuses: ${[...statuses].join(", ")}; distinct bodies: ${bodies.size}; originals: ${originals}`);
  console.log(`  reply: ${replies[0]!.text}`);

  check(statuses.size === 1 && statuses.has(201), "all 20 replies are 201 Created");
  check(bodies.size === 1, "all 20 reply bodies are identical, byte for byte");
  check(originals === 1, "exactly 1 reply is the original, 19 are replays");
  check((await countTransfers()) - transfersBefore === 1n, "exactly 1 transfer was created");
  check((await getBalance(ada.id)) === 95_000n, "Ada was charged once (100000 -> 95000)");
  check((await getBalance(bayo.id)) === 5_000n, "Bayo received the money once");

  // ---- Test 2: a retry much later still gets the same answer ----
  console.log("\nTest 2: retrying later with the same key");
  const later = await postTransfer(body, key);
  check(later.text === replies[0]!.text, "a later retry gets the identical reply");
  check(later.replayed === "true", "it is marked Idempotent-Replayed: true");
  check((await getBalance(ada.id)) === 95_000n, "still charged only once");

  // ---- Test 3: same key, different request ----
  console.log("\nTest 3: reusing the key for a different amount");
  const misuse = await postTransfer({ ...body, amount: "9000" }, key);
  console.log(`  ${misuse.status} ${misuse.text}`);
  check(misuse.status === 422, "rejected with 422");
  check(misuse.text.includes("idempotency_key_reused"), "with a clear idempotency_key_reused error");
  check((await getBalance(ada.id)) === 95_000n, "no money moved");
}

// ---- Test 4: "100" and 100 are the same request ----
console.log("\nTest 4: the same request written differently (string vs number amount)");
{
  const key = randomUUID();
  const first = await postTransfer({ ...body, amount: "100" }, key);
  const second = await postTransfer({ ...body, amount: 100 }, key);
  check(first.status === 201 && second.text === first.text, "treated as the same request and replayed");
  check((await getBalance(ada.id)) === 94_900n, "charged once");
}

// ---- Test 5: missing header ----
console.log("\nTest 5: no Idempotency-Key header");
{
  const r = await postTransfer(body);
  check(r.status === 400, "rejected with 400");
  check((await getBalance(ada.id)) === 94_900n, "no money moved");
}

// ---- Test 6: a failed transfer is saved too ----
console.log("\nTest 6: a transfer that fails (insufficient funds), then retried after a top-up");
{
  const key = randomUUID();
  const tooMuch = { ...body, amount: "200000" }; // ₦2,000, Ada has ₦949
  const first = await postTransfer(tooMuch, key);
  await deposit(ada.id, 500_000n); // now Ada could afford it
  const retry = await postTransfer(tooMuch, key);
  console.log(`  first: ${first.status}, retry: ${retry.status} (replayed: ${retry.replayed})`);
  check(first.status === 422, "first attempt fails with 422 insufficient_funds");
  check(retry.status === 422 && retry.text === first.text, "the retry replays the same failure");
  check((await getBalance(ada.id)) === 594_900n, "no money moved by the retry");
}

// ---- Test 7: different keys are different transfers ----
console.log("\nTest 7: the same body with two different keys");
{
  const before = await getBalance(ada.id);
  await postTransfer(body, randomUUID());
  await postTransfer(body, randomUUID());
  check(before - (await getBalance(ada.id)) === 10_000n, "two keys = two real transfers (2 x 5000)");
}

// ---- Whole database ----
console.log("\nWhole database");
{
  const mismatches = await pool.query(`
    SELECT a.id FROM accounts a
    LEFT JOIN ledger_entries e ON e.account_id = a.id
    GROUP BY a.id
    HAVING a.balance <> COALESCE(SUM(CASE WHEN e.direction = 'credit' THEN e.amount ELSE -e.amount END), 0)
  `);
  check(mismatches.rows.length === 0, "every balance equals the sum of its ledger entries");

  const doubled = await pool.query(`
    SELECT transfer_id FROM idempotency_keys
    WHERE transfer_id IS NOT NULL GROUP BY transfer_id HAVING COUNT(*) > 1
  `);
  check(doubled.rows.length === 0, "no transfer belongs to more than one key");

  const totals = await pool.query<{ currency: string; total: bigint }>(
    "SELECT currency, SUM(balance)::bigint AS total FROM accounts GROUP BY currency",
  );
  for (const { currency, total } of totals.rows) {
    check(total === 0n, `all ${currency} balances add up to 0`);
  }
}

console.log(ok ? "\nPASSED" : "\nFAILED");
server.close();
await pool.end();
process.exit(ok ? 0 : 1);
