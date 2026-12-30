import { createHash } from "node:crypto";
import type pg from "pg";
import { withTransaction } from "./db";
import { AppError, BusinessRuleError, errorBody } from "./errors";

export type ApiResponse = { status: number; body: unknown };
export type WorkResult = ApiResponse & { transferId?: bigint };
type Work = (client: pg.PoolClient) => Promise<WorkResult>;
type Outcome = { status: "succeeded" | "failed"; response: ApiResponse; transferId: bigint | null };

// Hash the parsed request so "100" and 100 count as the same request.
export function hashRequest(request: Record<string, string>): string {
  return createHash("sha256").update(JSON.stringify(request)).digest("hex");
}

// Claiming the key, the work and saving the reply share one transaction.
export function runIdempotent(
  key: string,
  requestHash: string,
  work: Work,
): Promise<ApiResponse & { replayed: boolean }> {
  return withTransaction(async (client) => {
    if (!(await claimKey(client, key, requestHash))) {
      return { ...(await replay(client, key, requestHash)), replayed: true };
    }
    const outcome = await runWork(client, work);
    await saveOutcome(client, key, outcome);
    return { ...outcome.response, replayed: false };
  });
}

// A duplicate request waits here until the first one commits, then gets false.
async function claimKey(client: pg.PoolClient, key: string, requestHash: string): Promise<boolean> {
  const result = await client.query(
    `INSERT INTO idempotency_keys (key, request_hash) VALUES ($1, $2)
     ON CONFLICT (key) DO NOTHING`,
    [key, requestHash],
  );
  return result.rowCount === 1;
}

async function replay(client: pg.PoolClient, key: string, requestHash: string): Promise<ApiResponse> {
  const result = await client.query<{
    request_hash: string;
    response_code: number;
    response_body: unknown;
  }>("SELECT request_hash, response_code, response_body FROM idempotency_keys WHERE key = $1", [key]);
  const saved = result.rows[0]!;

  if (saved.request_hash !== requestHash) {
    throw new BusinessRuleError(
      "idempotency_key_reused",
      "This Idempotency-Key was already used for a different request",
    );
  }
  return { status: saved.response_code, body: saved.response_body };
}

// Business errors are saved as the key's answer. Anything else, including a 5xx like
// Paystack being down, rolls back and frees the key so the client can retry.
async function runWork(client: pg.PoolClient, work: Work): Promise<Outcome> {
  await client.query("SAVEPOINT before_work");
  try {
    const { transferId, ...response } = await work(client);
    return { status: "succeeded", response, transferId: transferId ?? null };
  } catch (err) {
    if (!(err instanceof AppError) || err.status >= 500) throw err;
    await client.query("ROLLBACK TO SAVEPOINT before_work");
    return { status: "failed", response: { status: err.status, body: errorBody(err) }, transferId: null };
  }
}

async function saveOutcome(client: pg.PoolClient, key: string, outcome: Outcome): Promise<void> {
  await client.query(
    `UPDATE idempotency_keys
     SET status = $2, response_code = $3, response_body = $4, transfer_id = $5
     WHERE key = $1`,
    [
      key,
      outcome.status,
      outcome.response.status,
      JSON.stringify(outcome.response.body),
      outcome.transferId,
    ],
  );
}
