import type { Currency } from "./accounts";
import type { Db } from "./db";
import { BusinessRuleError } from "./errors";

// received = amount * numerator / denominator, e.g. NGN → USD is 1 / 1600
export type Rate = { numerator: bigint; denominator: bigint };

export async function getRate(db: Db, from: Currency, to: Currency): Promise<Rate> {
  const result = await db.query<{ rate_numerator: bigint; rate_denominator: bigint }>(
    `SELECT rate_numerator, rate_denominator FROM exchange_rates
     WHERE from_currency = $1 AND to_currency = $2`,
    [from, to],
  );
  const row = result.rows[0];
  if (!row) throw new BusinessRuleError("rate_unavailable", `No rate from ${from} to ${to}`);
  return { numerator: row.rate_numerator, denominator: row.rate_denominator };
}

// bigint division rounds down, so we never pay out more than was sent.
export function convert(amount: bigint, rate: Rate): bigint {
  return (amount * rate.numerator) / rate.denominator;
}
