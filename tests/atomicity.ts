// A transfer that crashes between debit and credit must save nothing.
// npm run test:atomicity
import { createAccount, getBalance } from "../src/accounts";
import { deposit } from "../src/deposits";
import { pool } from "../src/db";
import { transfer } from "../src/transfers";

let ok = true;
function check(passed: boolean, message: string) {
  console.log(`${passed ? "PASS" : "FAIL"}: ${message}`);
  if (!passed) ok = false;
}

/** Everything a transfer could change, so we can compare before and after. */
async function snapshot(aId: bigint, bId: bigint) {
  const counts = await pool.query<{ transfers: bigint; entries: bigint }>(`
    SELECT (SELECT COUNT(*) FROM transfers)::bigint      AS transfers,
           (SELECT COUNT(*) FROM ledger_entries)::bigint AS entries
  `);
  return {
    transfers: counts.rows[0]!.transfers,
    entries: counts.rows[0]!.entries,
    balanceA: await getBalance(aId),
    balanceB: await getBalance(bId),
  };
}

const a = await createAccount("NGN");
const b = await createAccount("NGN");
await deposit(a.id, 10_000n); // A has ₦100.00

// 1. The crash.
const before = await snapshot(a.id, b.id);
let crashed = false;
try {
  await transfer(a.id, b.id, 4_000n, { failBeforeCredit: true });
} catch (err) {
  crashed = true;
  console.log(`Transfer threw as planned: "${(err as Error).message}"`);
}
const after = await snapshot(a.id, b.id);

check(crashed, "the transfer failed");
check(after.transfers === before.transfers, "no transfer row was saved");
check(
  after.entries === before.entries,
  "no ledger entry was saved (not even the debit)",
);
check(
  after.balanceA === before.balanceA,
  `sender balance unchanged (${after.balanceA})`,
);
check(
  after.balanceB === before.balanceB,
  `receiver balance unchanged (${after.balanceB})`,
);

// 2. The same transfer without the crash works.
await transfer(a.id, b.id, 4_000n);
check(
  (await getBalance(a.id)) === 6_000n,
  "normal transfer: sender now has 6000",
);
check(
  (await getBalance(b.id)) === 4_000n,
  "normal transfer: receiver now has 4000",
);

// 3. The rules still hold.
let rejected = false;
try {
  await transfer(a.id, b.id, 1_000_000n); // far more than A has
} catch {
  rejected = true;
}
check(rejected, "a transfer bigger than the balance is rejected");

const totals = await pool.query<{ currency: string; total: bigint }>(
  "SELECT currency, SUM(balance)::bigint AS total FROM accounts GROUP BY currency",
);
for (const { currency, total } of totals.rows) {
  check(total === 0n, `all ${currency} balances add up to 0`);
}

await pool.end();
process.exit(ok ? 0 : 1);
