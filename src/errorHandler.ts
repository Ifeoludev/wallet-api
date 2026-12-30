import type { NextFunction, Request, Response } from "express";
import { AppError, errorBody } from "./errors";

const retry = { status: 409, code: "conflict", message: "The request clashed with another one. Please retry." };

// Postgres errors we expect, by error code.
const postgresErrors: Record<string, { status: number; code: string; message: string }> = {
  "23514": { status: 422, code: "insufficient_funds", message: "Not enough money in the account" },
  "22003": { status: 422, code: "amount_too_large", message: "The resulting balance would be too large" },
  "40P01": retry, // deadlock
  "40001": retry, // serialization failure
};

export function notFound(req: Request, res: Response): void {
  res.status(404).json({
    error: { code: "route_not_found", message: `No route for ${req.method} ${req.path}` },
  });
}

export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction): void {
  if (err instanceof AppError) {
    res.status(err.status).json(errorBody(err));
    return;
  }

  const pgCode = (err as { code?: string }).code ?? "";
  const known = postgresErrors[pgCode];
  if (known) {
    // The balance CHECK should never fire if locking works, so log it as a possible bug.
    if (pgCode === "23514") console.error("CHECK constraint blocked a write:", err);
    res.status(known.status).json({ error: { code: known.code, message: known.message } });
    return;
  }

  if (err instanceof SyntaxError && "body" in err) {
    res.status(400).json({ error: { code: "invalid_json", message: "Body is not valid JSON" } });
    return;
  }

  console.error(err);
  res.status(500).json({ error: { code: "internal_error", message: "Something went wrong" } });
}
