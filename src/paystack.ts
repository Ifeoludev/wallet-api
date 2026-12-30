import { createHmac, timingSafeEqual } from "node:crypto";
import { AppError } from "./errors";

// `rejected` means Paystack answered "no". Otherwise we couldn't reach it and the outcome is unknown.
export class PaystackError extends AppError {
  constructor(
    message: string,
    readonly rejected: boolean,
  ) {
    super(502, "payment_provider_error", message);
  }
}

// Read on every call, so tests can point the app at a fake Paystack.
function config() {
  const secretKey = process.env.PAYSTACK_SECRET_KEY;
  if (!secretKey) throw new AppError(503, "paystack_not_configured", "PAYSTACK_SECRET_KEY is not set");
  return { secretKey, baseUrl: process.env.PAYSTACK_BASE_URL || "https://api.paystack.co" };
}

export function assertConfigured(): void {
  config();
}

async function call<T>(method: "GET" | "POST", path: string, body?: object): Promise<T> {
  const { secretKey, baseUrl } = config();
  let res: Response;
  try {
    res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${secretKey}`, "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new PaystackError("Could not reach Paystack", false);
  }
  const json = (await res.json().catch(() => null)) as { status?: boolean; message?: string; data?: T } | null;
  if (!res.ok || !json?.status) {
    const rejected = res.status >= 400 && res.status < 500;
    throw new PaystackError(json?.message ?? `Paystack returned ${res.status}`, rejected);
  }
  return json.data as T;
}

// Amounts are in kobo, the same unit the wallet uses.
export async function initializeTransaction(input: {
  email: string;
  amount: bigint;
  reference: string;
}): Promise<string> {
  const data = await call<{ authorization_url: string }>("POST", "/transaction/initialize", {
    email: input.email,
    amount: Number(input.amount),
    reference: input.reference,
    currency: "NGN",
  });
  return data.authorization_url;
}

export async function verifyTransaction(
  reference: string,
): Promise<{ status: string; amount: bigint; currency: string }> {
  const data = await call<{ status: string; amount: number; currency: string }>(
    "GET",
    `/transaction/verify/${encodeURIComponent(reference)}`,
  );
  return { status: data.status, amount: BigInt(data.amount), currency: data.currency };
}

export async function createRecipient(input: {
  name: string;
  accountNumber: string;
  bankCode: string;
}): Promise<string> {
  const data = await call<{ recipient_code: string }>("POST", "/transferrecipient", {
    type: "nuban",
    name: input.name,
    account_number: input.accountNumber,
    bank_code: input.bankCode,
    currency: "NGN",
  });
  return data.recipient_code;
}

export async function initiateTransfer(input: {
  amount: bigint;
  recipient: string;
  reference: string;
}): Promise<string> {
  const data = await call<{ status: string }>("POST", "/transfer", {
    source: "balance",
    amount: Number(input.amount),
    recipient: input.recipient,
    reference: input.reference,
    reason: "Wallet withdrawal",
  });
  return data.status;
}

export async function verifyTransfer(reference: string): Promise<string> {
  const data = await call<{ status: string }>("GET", `/transfer/verify/${encodeURIComponent(reference)}`);
  return data.status;
}

// Paystack signs each webhook with an HMAC-SHA512 of the raw body, keyed with our secret key.
export function isValidSignature(rawBody: Buffer, signature: string | undefined): boolean {
  const { secretKey } = config();
  if (!signature) return false;
  const expected = Buffer.from(createHmac("sha512", secretKey).update(rawBody).digest("hex"));
  const received = Buffer.from(signature);
  return expected.length === received.length && timingSafeEqual(expected, received);
}
