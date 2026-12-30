import type pg from "pg";
import type { Rate } from "./rates";

export async function recordTransfer(
  client: pg.PoolClient,
  type: "deposit" | "transfer" | "withdrawal" | "withdrawal_settlement" | "withdrawal_refund",
  rate: Rate | null = null,
): Promise<bigint> {
  const result = await client.query<{ id: bigint }>(
    `INSERT INTO transfers (type, rate_numerator, rate_denominator)
     VALUES ($1, $2, $3) RETURNING id`,
    [type, rate?.numerator ?? null, rate?.denominator ?? null],
  );
  return result.rows[0]!.id;
}

// The entry and the cached balance always change together, so balance = sum of entries.
export async function addEntry(
  client: pg.PoolClient,
  transferId: bigint,
  accountId: bigint,
  amount: bigint,
  direction: "debit" | "credit",
): Promise<void> {
  await client.query(
    `INSERT INTO ledger_entries (transfer_id, account_id, amount, direction)
     VALUES ($1, $2, $3, $4)`,
    [transferId, accountId, amount, direction],
  );
  await client.query("UPDATE accounts SET balance = balance + $1 WHERE id = $2", [
    direction === "credit" ? amount : -amount,
    accountId,
  ]);
}
