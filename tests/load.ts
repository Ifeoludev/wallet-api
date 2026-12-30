// 100 mixed requests at once (transfers, conversions, impossible amounts, retries),
// then check the books. npm run test:load [runs], default 10.
import { randomInt, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { createAccount, type Currency } from "../src/accounts";
import { deposit } from "../src/deposits";
import { app } from "../src/app";
import { pool } from "../src/db";
import { reconcile } from "../src/reconcile";

const RUNS = Number(process.argv[2] ?? 10);
const ACCOUNTS: Array<{ currency: Currency; balance: bigint }> = [
  { currency: "NGN", balance: 50_000n },
  { currency: "NGN", balance: 30_000n },
  { currency: "NGN", balance: 20_000n },
  { currency: "NGN", balance: 10_000n },
  { currency: "NGN", balance: 5_000n },
  { currency: "NGN", balance: 2_000n },
  { currency: "NGN", balance: 500n },
  { currency: "NGN", balance: 0n },
  { currency: "USD", balance: 5_000n },
  { currency: "USD", balance: 1_000n },
  { currency: "USD", balance: 0n },
];
const NORMAL = 60; // random transfers (some convert, some are too big for the sender)
const IMPOSSIBLE = 10; // bigger than all the money combined: must all fail
const DUPLICATES = 30; // retries: reuse an earlier request's key and body

const server = app.listen(0);
await once(server, "listening");
const base = `http://localhost:${(server.address() as AddressInfo).port}`;

type Op = { key: string; from: bigint; to: bigint; amount: bigint; impossible: boolean };
type Reply = { op: Op; status: number; text: string };

async function send(op: Op): Promise<Reply> {
  const res = await fetch(`${base}/transfers`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": op.key },
    body: JSON.stringify({
      from_account_id: op.from.toString(),
      to_account_id: op.to.toString(),
      amount: op.amount.toString(),
    }),
  });
  return { op, status: res.status, text: await res.text() };
}

function shuffle<T>(items: T[]): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [items[i], items[j]] = [items[j]!, items[i]!];
  }
  return items;
}

/** Each currency's total: the run's user accounts plus that currency's conversion account. */
async function totalsByCurrency(ids: bigint[]): Promise<Map<string, bigint>> {
  const r = await pool.query<{ currency: string; total: bigint }>(
    `SELECT currency, SUM(balance)::bigint AS total FROM accounts
     WHERE id = ANY($1) OR type = 'conversion'
     GROUP BY currency`,
    [ids],
  );
  return new Map(r.rows.map((row) => [row.currency, row.total]));
}

async function oneRun(run: number): Promise<boolean> {
  let ok = true;
  const fail = (message: string) => {
    console.log(`  FAIL: ${message}`);
    ok = false;
  };

  // ---- Set up accounts with known balances ----
  const ids: bigint[] = [];
  const currencyOf = new Map<bigint, Currency>();
  for (const { currency, balance } of ACCOUNTS) {
    const account = await createAccount(currency);
    if (balance > 0n) await deposit(account.id, balance);
    ids.push(account.id);
    currencyOf.set(account.id, currency);
  }
  const rates = await pool.query<{ from_currency: string; to_currency: string; rate_numerator: bigint; rate_denominator: bigint }>(
    "SELECT * FROM exchange_rates",
  );
  const convert = (amount: bigint, from: Currency, to: Currency) => {
    if (from === to) return amount;
    const rate = rates.rows.find((r) => r.from_currency === from && r.to_currency === to)!;
    return (amount * rate.rate_numerator) / rate.rate_denominator; // rounds down, like the app
  };
  const totalsBefore = await totalsByCurrency(ids);
  const pickTwo = () => {
    const from = ids[randomInt(ids.length)]!;
    let to = from;
    while (to === from) to = ids[randomInt(ids.length)]!;
    return { from, to };
  };

  // ---- Build 100 requests ----
  const unique: Op[] = [];
  for (let i = 0; i < NORMAL; i++) {
    unique.push({ key: randomUUID(), ...pickTwo(), amount: BigInt(randomInt(1, 20_001)), impossible: false });
  }
  for (let i = 0; i < IMPOSSIBLE; i++) {
    unique.push({ key: randomUUID(), ...pickTwo(), amount: 1_000_000_000_000n, impossible: true });
  }
  const duplicates = Array.from({ length: DUPLICATES }, () => unique[randomInt(unique.length)]!);
  const requests = shuffle([...unique, ...duplicates]);

  // ---- Fire them all at once ----
  const started = Date.now();
  const replies = await Promise.all(requests.map(send));
  const ms = Date.now() - started;

  // ---- Check 1: only expected answers (no 500s, no deadlocks) ----
  const unexpected = replies.filter((r) => r.status !== 201 && r.status !== 422);
  if (unexpected.length > 0) fail(`${unexpected.length} unexpected replies, e.g. ${unexpected[0]!.status} ${unexpected[0]!.text}`);

  // ---- Check 2: every reply for the same key is identical ----
  const byKey = new Map<string, Reply[]>();
  for (const r of replies) byKey.set(r.op.key, [...(byKey.get(r.op.key) ?? []), r]);
  for (const [key, group] of byKey) {
    if (new Set(group.map((r) => `${r.status} ${r.text}`)).size !== 1) fail(`key ${key} got different replies`);
  }

  // ---- Check 3: impossible transfers all failed with insufficient_funds ----
  for (const r of replies.filter((r) => r.op.impossible)) {
    if (r.status !== 422 || !r.text.includes("insufficient_funds")) fail(`impossible transfer got ${r.status}`);
  }

  // ---- Check 4: each key applied at most once ----
  const succeededKeys = [...byKey.values()].filter((g) => g[0]!.status === 201).map((g) => g[0]!.op);
  const dbKeys = await pool.query<{ n: bigint }>(
    "SELECT COUNT(*)::bigint AS n FROM idempotency_keys WHERE key = ANY($1) AND status = 'succeeded'",
    [succeededKeys.map((op) => op.key)],
  );
  const dbTransfers = await pool.query<{ n: bigint }>(
    `SELECT COUNT(DISTINCT t.id)::bigint AS n
     FROM transfers t JOIN ledger_entries e ON e.transfer_id = t.id
     WHERE t.type = 'transfer' AND e.account_id = ANY($1)`,
    [ids],
  );
  if (dbKeys.rows[0]!.n !== BigInt(succeededKeys.length)) fail("succeeded keys in the database do not match the replies");
  if (dbTransfers.rows[0]!.n !== BigInt(succeededKeys.length)) {
    fail(`${dbTransfers.rows[0]!.n} transfers in the database for ${succeededKeys.length} successful keys`);
  }

  // ---- Check 5: every balance is exactly start - sent + received (converted where needed) ----
  const expected = new Map(ids.map((id, i) => [id, ACCOUNTS[i]!.balance]));
  let conversions = 0;
  for (const op of succeededKeys) {
    const from = currencyOf.get(op.from)!;
    const to = currencyOf.get(op.to)!;
    if (from !== to) conversions++;
    expected.set(op.from, expected.get(op.from)! - op.amount);
    expected.set(op.to, expected.get(op.to)! + convert(op.amount, from, to));
  }
  const actual = await pool.query<{ id: bigint; balance: bigint }>(
    "SELECT id, balance FROM accounts WHERE id = ANY($1)",
    [ids],
  );
  for (const { id, balance } of actual.rows) {
    if (balance !== expected.get(id)) fail(`account ${id}: balance ${balance}, expected ${expected.get(id)}`);
    if (balance < 0n) fail(`account ${id} is negative: ${balance}`);
  }

  // ---- Check 6: each currency's total (users + conversion account) is unchanged ----
  const totalsAfter = await totalsByCurrency(ids);
  for (const [currency, before] of totalsBefore) {
    if (totalsAfter.get(currency) !== before) {
      fail(`${currency} total changed: ${before} -> ${totalsAfter.get(currency)}`);
    }
  }

  // ---- Check 7: the whole database still reconciles ----
  for (const check of await reconcile(pool)) {
    if (!check.passed) fail(`reconcile: ${check.name} ${JSON.stringify(check.problems)}`);
  }

  const refused = byKey.size - succeededKeys.length;
  console.log(
    `Run ${String(run).padStart(2)}: ${ok ? "PASS" : "FAIL"}  ` +
      `${requests.length} requests, ${byKey.size} unique keys → ${succeededKeys.length} moved money ` +
      `(${conversions} NGN<->USD), ${refused} refused, ${DUPLICATES} duplicates replayed; ` +
      `each currency's total kept; ${ms} ms`,
  );
  return ok;
}

let passedRuns = 0;
for (let run = 1; run <= RUNS; run++) {
  if (await oneRun(run)) passedRuns++;
}
console.log(
  passedRuns === RUNS
    ? `\nPASSED: ${RUNS} runs in a row with no failures`
    : `\nFAILED: ${RUNS - passedRuns} of ${RUNS} runs failed`,
);
server.close();
await pool.end();
process.exit(passedRuns === RUNS ? 0 : 1);
