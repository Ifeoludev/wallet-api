// NGN <-> USD transfers: rounding, saved rates, and each currency balancing.
// npm run test:conversion
import { createAccount, getBalance } from "../src/accounts";
import { deposit } from "../src/deposits";
import { pool } from "../src/db";
import { reconcile } from "../src/reconcile";
import { transfer } from "../src/transfers";

let ok = true;
function check(passed: boolean, message: string) {
  console.log(`${passed ? "PASS" : "FAIL"}: ${message}`);
  if (!passed) ok = false;
}
async function errorCode(work: () => Promise<unknown>): Promise<string | null> {
  try {
    await work();
    return null;
  } catch (err) {
    return (err as { code?: string }).code ?? (err as Error).message;
  }
}
async function savedRate(transferId: bigint) {
  const r = await pool.query<{ rate_numerator: bigint | null; rate_denominator: bigint | null }>(
    "SELECT rate_numerator, rate_denominator FROM transfers WHERE id = $1",
    [transferId],
  );
  return r.rows[0]!;
}
async function setRate(numerator: bigint, denominator: bigint) {
  await pool.query(
    `UPDATE exchange_rates SET rate_numerator = $1, rate_denominator = $2, updated_at = now()
     WHERE from_currency = 'NGN' AND to_currency = 'USD'`,
    [numerator, denominator],
  );
}

const ada = await createAccount("NGN");
const sam = await createAccount("USD");
await deposit(ada.id, 1_600_000n); // ₦16,000

// ---- Test 1: NGN → USD at ₦1,600 = $1 ----
console.log("\nTest 1: Ada (NGN) sends ₦1,600 to Sam (USD) at ₦1,600 = $1");
const t1 = await transfer(ada.id, sam.id, 160_000n);
console.log(`  sent ${t1.amount} ${t1.currency} → received ${t1.receivedAmount} ${t1.receivedCurrency}`);
check(t1.receivedAmount === 100n && t1.receivedCurrency === "USD", "Sam received 100 cents ($1.00)");
check((await getBalance(ada.id)) === 1_440_000n, "Ada was charged 160000 kobo");
check((await getBalance(sam.id)) === 100n, "Sam's balance is 100 cents");

const entries = await pool.query<{ type: string; currency: string; direction: string; amount: bigint }>(
  `SELECT a.type, a.currency, e.direction, e.amount
   FROM ledger_entries e JOIN accounts a ON a.id = e.account_id
   WHERE e.transfer_id = $1 ORDER BY e.id`,
  [t1.id],
);
for (const e of entries.rows) console.log(`  ${e.direction.padEnd(6)} ${e.type.padEnd(10)} ${e.currency} ${e.amount}`);
check(entries.rows.length === 4, "it wrote 4 ledger entries (2 per currency)");
const r1 = await savedRate(t1.id);
check(r1.rate_numerator === 1n && r1.rate_denominator === 1600n, "the transfer saved the rate it used: 1/1600");

// ---- Test 2: USD → NGN ----
console.log("\nTest 2: Sam sends 50 cents back to Ada");
const t2 = await transfer(sam.id, ada.id, 50n);
check(t2.receivedAmount === 80_000n, "Ada received 80000 kobo (₦800)");
check((await getBalance(sam.id)) === 50n, "Sam has 50 cents left");

// ---- Test 3: rounding down, and amounts too small to convert ----
console.log("\nTest 3: rounding");
const t3 = await transfer(ada.id, sam.id, 2_000n); // ₦20 = 1.25 cents
check(t3.receivedAmount === 1n, "₦20 converts to 1 cent (1.25 rounded down)");
check(
  (await errorCode(() => transfer(ada.id, sam.id, 1_000n))) === "amount_too_small",
  "₦10 (0.625 cents) is refused as too small to convert",
);

// ---- Test 4: the rate changes; history does not ----
console.log("\nTest 4: the rate changes to ₦1,500 = $1");
try {
  await setRate(1n, 1500n);
  const t4 = await transfer(ada.id, sam.id, 150_000n);
  check(t4.receivedAmount === 100n, "a new transfer uses the new rate (₦1,500 → $1)");
  const old = await savedRate(t1.id);
  check(old.rate_denominator === 1600n, "Test 1's transfer still shows the rate it actually used (1/1600)");
} finally {
  await setRate(1n, 1600n); // put the rate back for other tests
}

// ---- Test 5: same currency is unchanged ----
console.log("\nTest 5: same-currency transfers");
const bayo = await createAccount("NGN");
const t5 = await transfer(ada.id, bayo.id, 500n);
check(t5.receivedAmount === 500n && t5.rate === null, "no conversion, no rate saved");

// ---- Test 6: many conversions at once, in both directions ----
console.log("\nTest 6: 40 transfers at once, mixing NGN→USD, USD→NGN and NGN→NGN");
{
  const a = await createAccount("NGN");
  const b = await createAccount("NGN");
  const u = await createAccount("USD");
  await deposit(a.id, 1_000_000n);
  await deposit(b.id, 1_000_000n);
  await deposit(u.id, 10_000n);
  const jobs = Array.from({ length: 40 }, (_, i) => {
    const kind = i % 4;
    if (kind === 0) return () => transfer(a.id, u.id, 16_000n);
    if (kind === 1) return () => transfer(u.id, b.id, 10n);
    if (kind === 2) return () => transfer(b.id, a.id, 500n);
    return () => transfer(u.id, a.id, 10n);
  });
  const results = await Promise.allSettled(jobs.map((job) => job()));
  const failed = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
  console.log(`  succeeded: ${40 - failed.length}, failed: ${failed.length}`);
  if (failed.length > 0) console.log(`  first error: ${(failed[0]!.reason as Error).message}`);
  check(failed.length === 0, "all 40 succeeded, with no deadlocks");
}

// ---- Whole database: every currency balances on its own ----
console.log("\nWhole database");
const totals = await pool.query<{ currency: string; total: bigint }>(
  "SELECT currency, SUM(balance)::bigint AS total FROM accounts GROUP BY currency ORDER BY currency",
);
for (const { currency, total } of totals.rows) check(total === 0n, `all ${currency} balances add up to 0`);
for (const c of await reconcile(pool)) check(c.passed, `reconcile: ${c.name}`);

console.log(ok ? "\nPASSED" : "\nFAILED");
await pool.end();
process.exit(ok ? 0 : 1);
