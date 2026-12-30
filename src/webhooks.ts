import type { Request, Response } from "express";
import { handleWebhookEvent } from "./payments";
import { isValidSignature } from "./paystack";

// The signature is computed over the raw bytes, so this route gets the body unparsed.
export async function paystackWebhook(req: Request, res: Response): Promise<void> {
  const rawBody = req.body;
  if (!Buffer.isBuffer(rawBody) || !isValidSignature(rawBody, req.get("x-paystack-signature"))) {
    res.status(401).json({ error: { code: "invalid_signature", message: "Webhook signature does not match" } });
    return;
  }

  let event;
  try {
    event = JSON.parse(rawBody.toString("utf8"));
  } catch {
    res.status(400).json({ error: { code: "invalid_json", message: "Body is not valid JSON" } });
    return;
  }

  await handleWebhookEvent(event);
  res.sendStatus(200); // anything else makes Paystack retry
}
