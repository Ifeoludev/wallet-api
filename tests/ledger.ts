// Each balance equals its ledger entries, and each currency sums to zero.
// npm run test:ledger
import { createAccount, getBalance } from "../src/accounts";
import { deposit } from "../src/deposits";
import { pool } from "../src/db";

// Make some accounts and deposits. Amounts are in kobo / cents.
const ada = await createAccount("NGN");
const tobi = await createAccount("NGN");
const sam = await createAccount("USD");

await deposit(ada.id, 500_000n); //  ₦5,000.00
await deposit(ada.id, 250_050n); //  ₦2,500.50
await deposit(tobi.id, 100n); //     ₦1.00
await deposit(sam.id, 1_999n); //    $19.99

console.log(`Ada balance:  ${await getBalance(ada.id)} kobo (expected 750050)`);
console.log(`Tobi balance: ${await getBalance(tobi.id)} kobo (expected 100)`);
console.log(`Sam balance:  ${await getBalance(sam.id)} cents (expected 1999)`);

// Check 1: balance column vs the ledger, for EVERY account in the database.
const mismatches = await pool.query(`
  SELECT a.id, a.balance,
         COALESCE(SUM(CASE WHEN e.direction = 'credit' THEN e.amount ELSE -e.amount END), 0)::bigint
           AS ledger_total
  FROM accounts a
  LEFT JOIN ledger_entries e ON e.account_id = a.id
  GROUP BY a.id
  HAVING a.balance <> COALESCE(SUM(CASE WHEN e.direction = 'credit' THEN e.amount ELSE -e.amount END), 0)
`);

// Check 2: money is never created or lost, so each currency sums to zero.
const totals = await pool.query<{ currency: string; total: bigint }>(
  "SELECT currency, SUM(balance)::bigint AS total FROM accounts GROUP BY currency ORDER BY currency",
);

let ok = true;
if (mismatches.rows.length > 0) {
  ok = false;
  console.error("FAIL: balance does not match the ledger for:", mismatches.rows);
} else {
  console.log("PASS: every balance equals the sum of its ledger entries");
}
for (const { currency, total } of totals.rows) {
  if (total !== 0n) {
    ok = false;
    console.error(`FAIL: ${currency} adds up to ${total}, not 0`);
  } else {
    console.log(`PASS: all ${currency} balances add up to 0`);
  }
}

await pool.end();
process.exit(ok ? 0 : 1);
