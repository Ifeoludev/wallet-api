import express from "express";
import { errorHandler, notFound } from "./errorHandler";
import { router } from "./routes";

export const app = express();

app.use(express.json());
app.use(router);
app.use(notFound);
app.use(errorHandler);
