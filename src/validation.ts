import type { Currency } from "./accounts";
import { ValidationError } from "./errors";

// ₦1 trillion / $1 trillion per request keeps balances far from the BIGINT limit.
const MAX_AMOUNT = 100_000_000_000_000n;

export function parseAmount(value: unknown): bigint {
  const amount = parseWholeNumber(value);
  if (amount === null || amount <= 0n || amount > MAX_AMOUNT) {
    throw new ValidationError(`amount must be a whole number from 1 to ${MAX_AMOUNT} (kobo or cents)`);
  }
  return amount;
}

export function parseId(value: unknown, field: string): bigint {
  const id = parseWholeNumber(value);
  if (id === null || id <= 0n) throw new ValidationError(`${field} must be a positive whole number`);
  return id;
}

export function parseCurrency(value: unknown): Currency {
  if (value !== "NGN" && value !== "USD") throw new ValidationError('currency must be "NGN" or "USD"');
  return value;
}

export function parseIdempotencyKey(value: string | undefined): string {
  const key = value?.trim();
  if (!key || key.length > 255) {
    throw new ValidationError("Idempotency-Key header is required (1-255 characters)");
  }
  return key;
}

// Accepts "500000" or 500000; rejects decimals, negatives and unsafe numbers.
function parseWholeNumber(value: unknown): bigint | null {
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === "string" && /^\d{1,18}$/.test(value)) return BigInt(value);
  return null;
}
