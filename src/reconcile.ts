import type { Db } from "./db";

export type ReconcileCheck = { name: string; passed: boolean; problems: unknown[] };

// Each query returns the rows that BREAK a rule, so no rows means the rule holds.
const rules: Array<{ name: string; sql: string }> = [
  {
    name: "every balance equals the sum of its ledger entries",
    sql: `
      SELECT a.id, a.balance FROM accounts a
      LEFT JOIN ledger_entries e ON e.account_id = a.id
      GROUP BY a.id
      HAVING a.balance <> COALESCE(SUM(CASE WHEN e.direction = 'credit' THEN e.amount ELSE -e.amount END), 0)`,
  },
  {
    // Per currency, so conversions are checked on both sides.
    name: "every transfer's debits equal its credits",
    sql: `
      SELECT e.transfer_id, a.currency FROM ledger_entries e
      JOIN accounts a ON a.id = e.account_id
      GROUP BY e.transfer_id, a.currency
      HAVING SUM(CASE WHEN e.direction = 'debit' THEN e.amount ELSE -e.amount END) <> 0`,
  },
  {
    name: "every transfer has ledger entries",
    sql: `
      SELECT t.id FROM transfers t
      WHERE NOT EXISTS (SELECT 1 FROM ledger_entries e WHERE e.transfer_id = t.id)`,
  },
  {
    name: "every conversion matches the rate saved on it",
    // ::bigint because SUM() returns numeric, which would divide with decimals.
    sql: `
      SELECT t.id, x.sent, x.received FROM transfers t
      CROSS JOIN LATERAL (
        SELECT (SUM(e.amount) FILTER (WHERE a.type = 'user' AND e.direction = 'debit'))::bigint  AS sent,
               (SUM(e.amount) FILTER (WHERE a.type = 'user' AND e.direction = 'credit'))::bigint AS received
        FROM ledger_entries e JOIN accounts a ON a.id = e.account_id
        WHERE e.transfer_id = t.id
      ) x
      WHERE t.rate_numerator IS NOT NULL
        AND x.received <> (x.sent * t.rate_numerator) / t.rate_denominator`,
  },
  {
    name: "each currency's balances add up to zero",
    sql: `SELECT currency, SUM(balance) AS total FROM accounts GROUP BY currency HAVING SUM(balance) <> 0`,
  },
  {
    name: "no user account has a negative balance",
    sql: `SELECT id, balance FROM accounts WHERE type = 'user' AND balance < 0`,
  },
  {
    name: "no idempotency key is left unfinished",
    sql: `SELECT key FROM idempotency_keys WHERE status = 'started'`,
  },
  {
    name: "succeeded keys have a transfer, failed keys have none",
    sql: `
      SELECT key FROM idempotency_keys
      WHERE (status = 'succeeded' AND transfer_id IS NULL)
         OR (status = 'failed' AND transfer_id IS NOT NULL)`,
  },
  {
    name: "no transfer belongs to more than one key",
    sql: `
      SELECT transfer_id FROM idempotency_keys
      WHERE transfer_id IS NOT NULL
      GROUP BY transfer_id HAVING COUNT(*) > 1`,
  },
  {
    name: "a Paystack deposit is credited if and only if it succeeded",
    sql: `
      SELECT reference FROM payments
      WHERE kind = 'deposit' AND (status = 'success') <> (transfer_id IS NOT NULL)`,
  },
  {
    name: "every withdrawal took the money out of the balance",
    sql: `SELECT reference FROM payments WHERE kind = 'withdrawal' AND transfer_id IS NULL`,
  },
  {
    name: "the withdrawal hold equals the pending withdrawals",
    sql: `
      SELECT a.balance, p.total FROM accounts a
      CROSS JOIN (
        SELECT COALESCE(SUM(amount), 0)::bigint AS total FROM payments
        WHERE kind = 'withdrawal' AND status = 'pending'
      ) p
      WHERE a.type = 'withdrawal_hold' AND a.balance <> p.total`,
  },
];

export async function reconcile(db: Db): Promise<ReconcileCheck[]> {
  const results: ReconcileCheck[] = [];
  for (const rule of rules) {
    const broken = await db.query(rule.sql);
    results.push({ name: rule.name, passed: broken.rows.length === 0, problems: broken.rows.slice(0, 5) });
  }
  return results;
}
