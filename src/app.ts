import express from "express";
import { errorHandler, notFound } from "./errorHandler";
import { router } from "./routes";
import { paystackWebhook } from "./webhooks";

export const app = express();

// Before express.json(), so the webhook keeps its raw body for the signature check.
app.post("/webhooks/paystack", express.raw({ type: "*/*" }), paystackWebhook);
app.use(express.json());
app.use(router);
app.use(notFound);
app.use(errorHandler);
