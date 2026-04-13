import express, { type Request, type Response } from "express";
import type { Server } from "node:http";
import { hasMicrosoftConfig, type Env } from "@handler/shared";
import { loadStoredSubscription } from "./graph-subscription.js";
import {
  STANDARD_JOB_OPTS,
  getIngestEmailQueue,
  type IngestEmailJobData,
} from "./queues.js";
import { revealMysteryBlock, getTokenBalance } from "./reveal.js";
import { createSupabase } from "@handler/shared";
import { createTaskLogRouter } from "./task-log/routes.js";
import { requireAuth } from "./task-log/auth.js";
import { createAdminOAuthRouter } from "./admin-oauth.js";
import { createAdminCoursesRouter } from "./admin-courses.js";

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

  // -------------------------------------------------------------------------
  // Reveal API — consumed by the task log page (Part 5). Auth-protected.
  // -------------------------------------------------------------------------

  /** POST /api/reveal — spend a token to reveal a mystery block. */
  app.post("/api/reveal", requireAuth, (req, res) => {
    void handleReveal(env, req, res);
  });

  /** GET /api/tokens/balance — current unspent/unexpired token count. */
  app.get("/api/tokens/balance", requireAuth, (_req, res) => {
    void handleTokenBalance(res);
  });

  // -------------------------------------------------------------------------
  // Admin — Google OAuth flow, browser-initiated (no local setup required).
  // -------------------------------------------------------------------------
  app.use(createAdminOAuthRouter(env));

  // -------------------------------------------------------------------------
  // Admin — course tracking control (no auth, internal only).
  // -------------------------------------------------------------------------
  app.use(createAdminCoursesRouter());

  // -------------------------------------------------------------------------
  // Task log page + friend auth + manual entry (Part 7).
  // -------------------------------------------------------------------------
  app.use(createTaskLogRouter(env));

  return await new Promise<Server>((resolve) => {
    const server = app.listen(env.PORT, () => resolve(server));
  });
}

// ---------------------------------------------------------------------------
// Reveal handlers
// ---------------------------------------------------------------------------

async function handleReveal(
  env: Env,
  req: Request,
  res: Response,
): Promise<void> {
  const { mysteryBlockId } = (req.body ?? {}) as { mysteryBlockId?: string };
  if (!mysteryBlockId || typeof mysteryBlockId !== "string") {
    res.status(400).json({ ok: false, error: "mysteryBlockId is required", code: "BAD_REQUEST" });
    return;
  }
  // Basic UUID format check.
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(mysteryBlockId)) {
    res.status(400).json({ ok: false, error: "Invalid mysteryBlockId format", code: "BAD_REQUEST" });
    return;
  }
  try {
    const result = await revealMysteryBlock(env, mysteryBlockId);
    const status = result.ok ? 200 : result.code === "INTERNAL" ? 500 : 400;
    res.status(status).json(result);
  } catch (err) {
    console.error("[reveal] unhandled error:", err);
    res.status(500).json({ ok: false, error: "Internal server error", code: "INTERNAL" });
  }
}

async function handleTokenBalance(res: Response): Promise<void> {
  try {
    const supabase = createSupabase();
    const balance = await getTokenBalance(supabase);
    res.json({ ok: true, balance });
  } catch (err) {
    console.error("[token-balance] unhandled error:", err);
    res.status(500).json({ ok: false, error: "Internal server error" });
  }
}

// ---------------------------------------------------------------------------
// Graph webhook handler
// ---------------------------------------------------------------------------

async function handleGraphWebhook(
  env: Env,
  req: Request,
  res: Response,
): Promise<void> {
  if (!hasMicrosoftConfig(env)) {
    res.status(503).json({ error: "Microsoft Graph integration not configured" });
    return;
  }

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
