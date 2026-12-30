import type pg from "pg";
import { pool, type Db } from "./db";
import { NotFoundError } from "./errors";

export type Currency = "NGN" | "USD";

export type Account = {
  id: bigint;
  type: "user" | "cash" | "conversion" | "paystack" | "withdrawal_hold";
  currency: Currency;
  balance: bigint; // kobo or cents
  created_at: Date;
};

export async function createAccount(currency: Currency): Promise<Account> {
  const result = await pool.query<Account>(
    "INSERT INTO accounts (currency) VALUES ($1) RETURNING *",
    [currency],
  );
  return result.rows[0]!;
}

export function getAccount(id: bigint): Promise<Account> {
  return findAccount(pool, id);
}

export async function getBalance(id: bigint): Promise<bigint> {
  return (await findAccount(pool, id)).balance;
}

export function findAccount(db: Db, id: bigint): Promise<Account> {
  return selectAccount(db, id, false);
}

// Locks in id order so two transfers on the same accounts queue instead of deadlocking.
export async function lockAccounts(
  client: pg.PoolClient,
  ids: bigint[],
): Promise<Map<bigint, Account>> {
  const sorted = [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const accounts = new Map<bigint, Account>();
  for (const id of sorted) {
    accounts.set(id, await selectAccount(client, id, true));
  }
  return accounts;
}

export async function systemAccountId(
  db: Db,
  type: Exclude<Account["type"], "user">,
  currency: Currency,
): Promise<bigint> {
  const result = await db.query<{ id: bigint }>(
    "SELECT id FROM accounts WHERE type = $1 AND currency = $2",
    [type, currency],
  );
  return result.rows[0]!.id; // created by the migrations
}

async function selectAccount(db: Db, id: bigint, forUpdate: boolean): Promise<Account> {
  const result = await db.query<Account>(
    `SELECT * FROM accounts WHERE id = $1${forUpdate ? " FOR UPDATE" : ""}`,
    [id],
  );
  const account = result.rows[0];
  if (!account) throw new NotFoundError(`Account ${id} not found`);
  return account;
}
