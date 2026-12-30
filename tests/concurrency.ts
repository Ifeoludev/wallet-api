// Concurrent transfers: no overdrafts and no deadlocks.
// npm run test:concurrency
import { createAccount, getBalance } from "../src/accounts";
import { deposit } from "../src/deposits";
import { pool } from "../src/db";
import { transfer } from "../src/transfers";

let ok = true;
function check(passed: boolean, message: string) {
  console.log(`${passed ? "PASS" : "FAIL"}: ${message}`);
  if (!passed) ok = false;
}

/** Start every promise at the same moment and wait for all of them to settle. */
async function fireAtOnce(jobs: Array<() => Promise<unknown>>) {
  const results = await Promise.allSettled(jobs.map((job) => job()));
  const succeeded = results.filter((r) => r.status === "fulfilled").length;
  const errors = results
    .filter((r): r is PromiseRejectedResult => r.status === "rejected")
    .map((r) => (r.reason as Error).message);
  return { succeeded, failed: results.length - succeeded, errors };
}

// ---- Test 1: two ₦800 transfers from an account holding ₦1,000 ----
console.log("\nTest 1: two transfers of 800 from an account with 1000");
{
  const ada = await createAccount("NGN");
  const bayo = await createAccount("NGN");
  await deposit(ada.id, 1_000n);

  const r = await fireAtOnce([
    () => transfer(ada.id, bayo.id, 800n),
    () => transfer(ada.id, bayo.id, 800n),
  ]);
  const adaBalance = await getBalance(ada.id);
  console.log(`  succeeded: ${r.succeeded}, failed: ${r.failed}, Ada's balance: ${adaBalance}`);
  check(r.succeeded === 1, "exactly one transfer went through");
  check(adaBalance === 200n, "Ada has 200 left (never negative)");
}

// ---- Test 2: 50 transfers of ₦100 from an account holding ₦1,000 ----
console.log("\nTest 2: 50 transfers of 100 at once from an account with 1000");
{
  const ada = await createAccount("NGN");
  const bayo = await createAccount("NGN");
  await deposit(ada.id, 1_000n);

  const r = await fireAtOnce(
    Array.from({ length: 50 }, () => () => transfer(ada.id, bayo.id, 100n)),
  );
  const adaBalance = await getBalance(ada.id);
  const bayoBalance = await getBalance(bayo.id);
  console.log(
    `  succeeded: ${r.succeeded}, failed: ${r.failed}, Ada: ${adaBalance}, Bayo: ${bayoBalance}`,
  );
  check(adaBalance >= 0n, "Ada's balance never went below zero");
  check(r.succeeded === 10, "exactly 10 transfers succeeded (1000 / 100)");
  check(
    1_000n - adaBalance === BigInt(r.succeeded) * 100n,
    "money taken from Ada = successful transfers x 100",
  );
  check(bayoBalance === 1_000n - adaBalance, "everything taken from Ada arrived at Bayo");
}

// ---- Test 3: opposite transfers at once (A→B and B→A): must not deadlock ----
console.log("\nTest 3: 40 transfers at once, half A→B and half B→A");
{
  const a = await createAccount("NGN");
  const b = await createAccount("NGN");
  await deposit(a.id, 10_000n);
  await deposit(b.id, 10_000n);

  const r = await fireAtOnce(
    Array.from({ length: 40 }, (_, i) =>
      i % 2 === 0 ? () => transfer(a.id, b.id, 10n) : () => transfer(b.id, a.id, 10n),
    ),
  );
  const deadlocks = r.errors.filter((m) => m.includes("deadlock")).length;
  console.log(`  succeeded: ${r.succeeded}, failed: ${r.failed}, deadlocks: ${deadlocks}`);
  check(deadlocks === 0, "no deadlocks");
  check(r.succeeded === 40, "all 40 transfers succeeded");
  check(
    (await getBalance(a.id)) + (await getBalance(b.id)) === 20_000n,
    "A + B still hold 20000 in total",
  );
}

// ---- Whole database: the ledger still agrees and nothing is negative ----
console.log("\nWhole database");
{
  const mismatches = await pool.query(`
    SELECT a.id FROM accounts a
    LEFT JOIN ledger_entries e ON e.account_id = a.id
    GROUP BY a.id
    HAVING a.balance <> COALESCE(SUM(CASE WHEN e.direction = 'credit' THEN e.amount ELSE -e.amount END), 0)
  `);
  check(mismatches.rows.length === 0, "every balance equals the sum of its ledger entries");

  const negative = await pool.query("SELECT id FROM accounts WHERE type = 'user' AND balance < 0");
  check(negative.rows.length === 0, "no user account has a negative balance");

  const totals = await pool.query<{ currency: string; total: bigint }>(
    "SELECT currency, SUM(balance)::bigint AS total FROM accounts GROUP BY currency",
  );
  for (const { currency, total } of totals.rows) {
    check(total === 0n, `all ${currency} balances add up to 0`);
  }
}

console.log(ok ? "\nPASSED" : "\nFAILED");
await pool.end();
process.exit(ok ? 0 : 1);
