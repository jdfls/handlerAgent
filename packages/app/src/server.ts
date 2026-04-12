import express from "express";
import type { Server } from "node:http";
import type { Env } from "@handler/shared";

export async function startServer(env: Env): Promise<Server> {
  const app = express();
  app.use(express.json());

  app.get("/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  // Microsoft Graph webhook endpoint — handler wired up in a later part.
  app.post("/webhooks/graph", (_req, res) => {
    res.status(202).end();
  });

  // Task log page — UI wired up in a later part.
  app.get("/", (_req, res) => {
    res.type("text/plain").send("Handler is running.");
  });

  return await new Promise<Server>((resolve) => {
    const server = app.listen(env.PORT, () => resolve(server));
  });
}
