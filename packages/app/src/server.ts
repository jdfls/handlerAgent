import express, { type Request, type Response } from "express";
import type { Server } from "node:http";
import type { Env } from "@handler/shared";
import { loadStoredSubscription } from "./graph-subscription.js";
import {
  STANDARD_JOB_OPTS,
  getIngestEmailQueue,
  type IngestEmailJobData,
} from "./queues.js";

// ---------------------------------------------------------------------------
// HTTP server — Microsoft Graph webhook + (placeholder) task log page.
//
// Microsoft Graph's webhook protocol:
//   1. Validation handshake — when a subscription is created, Graph POSTs
//      the notification URL with `?validationToken=…` and expects the raw
//      token echoed back as text/plain within 10 seconds. Any other response
//      = subscription creation fails.
//   2. Change notifications — Graph POSTs { value: [ notification… ] }.
//      Each notification has a `clientState` we validate against the one we
//      set at subscription-creation time. Bad clientState → silently drop
//      (never 4xx to Graph, or it backs off / disables the channel).
//      Good clientState → enqueue ingest-email and return 202 fast.
// ---------------------------------------------------------------------------

interface GraphNotification {
  subscriptionId?: string;
  clientState?: string;
  resource?: string;
  changeType?: string;
  resourceData?: { id?: string; "@odata.type"?: string } | null;
}

interface GraphNotificationBatch {
  value?: GraphNotification[];
}

export async function startServer(env: Env): Promise<Server> {
  const app = express();
  app.use(express.json({ limit: "1mb" }));

  app.get("/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  app.post("/webhooks/graph", (req, res) => {
    void handleGraphWebhook(env, req, res);
  });

  // Task log page — UI wired up in a later part.
  app.get("/", (_req, res) => {
    res.type("text/plain").send("Handler is running.");
  });

  return await new Promise<Server>((resolve) => {
    const server = app.listen(env.PORT, () => resolve(server));
  });
}

async function handleGraphWebhook(
  env: Env,
  req: Request,
  res: Response,
): Promise<void> {
  // Step 1 — validation handshake. Graph always sends this as the very first
  // request when a subscription is created. Must reply text/plain 200 with
  // the raw token, within 10 seconds.
  const validationToken = req.query.validationToken;
  if (typeof validationToken === "string") {
    res.status(200).type("text/plain").send(validationToken);
    return;
  }

  // Step 2 — notification batch. Respond 202 immediately and process
  // asynchronously via BullMQ.
  const body = (req.body ?? {}) as GraphNotificationBatch;
  const notifications = Array.isArray(body.value) ? body.value : [];

  // Acknowledge before doing any work. Graph cares about fast ACKs, not
  // about whether the downstream processing succeeds.
  res.status(202).end();

  if (notifications.length === 0) return;

  let stored;
  try {
    stored = await loadStoredSubscription();
  } catch (err) {
    console.error(
      "[graph-webhook] could not load stored subscription:",
      err instanceof Error ? err.message : err,
    );
    return;
  }
  if (!stored) {
    console.warn(
      "[graph-webhook] received notifications but no stored subscription — dropping",
    );
    return;
  }

  const queue = getIngestEmailQueue(env);
  for (const n of notifications) {
    if (!n?.resource) continue;
    if (n.subscriptionId !== stored.id) {
      console.warn(
        `[graph-webhook] unknown subscriptionId ${n.subscriptionId}, expected ${stored.id} — dropping`,
      );
      continue;
    }
    if (n.clientState !== stored.clientState) {
      console.warn(
        `[graph-webhook] clientState mismatch for ${stored.id} — dropping`,
      );
      continue;
    }
    const data: IngestEmailJobData = {
      subscriptionId: n.subscriptionId ?? stored.id,
      resource: n.resource,
      changeType: n.changeType ?? "created",
    };
    try {
      await queue.add("ingest", data, STANDARD_JOB_OPTS);
    } catch (err) {
      console.error(
        "[graph-webhook] failed to enqueue ingest-email:",
        err instanceof Error ? err.message : err,
      );
    }
  }
}
