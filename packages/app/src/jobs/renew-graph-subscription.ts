import { Worker } from "bullmq";
import { createSupabase, type Env } from "@handler/shared";
import { ensureGraphSubscription } from "../graph-subscription.js";
import { logJob } from "../jobs-log.js";
import { QUEUE_RENEW_GRAPH_SUBSCRIPTION, getRedis } from "../queues.js";

// ---------------------------------------------------------------------------
// renew-graph-subscription — cron job (and one-off bootstrap on boot).
//
// Each tick, call ensureGraphSubscription():
//   - no stored subscription → create a new one
//   - stored subscription still valid → PATCH to extend expiration
//   - stored subscription expired or Graph-side 404 → drop + recreate
//
// Runs at the cron pattern registered in queues.ts. The app also enqueues
// one immediate job at boot so fresh deploys don't have to wait for the cron
// window before wiring up the webhook.
// ---------------------------------------------------------------------------

export function startRenewGraphSubscriptionWorker(env: Env): Worker {
  const worker = new Worker(
    QUEUE_RENEW_GRAPH_SUBSCRIPTION,
    async () => {
      const supabase = createSupabase();
      await logJob(supabase, QUEUE_RENEW_GRAPH_SUBSCRIPTION, "started");
      try {
        await ensureGraphSubscription(env);
        await logJob(supabase, QUEUE_RENEW_GRAPH_SUBSCRIPTION, "success");
      } catch (err) {
        await logJob(supabase, QUEUE_RENEW_GRAPH_SUBSCRIPTION, "failure", err);
        throw err;
      }
    },
    { connection: getRedis(env), concurrency: 1 },
  );
  worker.on("failed", (job, err) => {
    console.error(
      `[renew-graph-subscription] job ${job?.id} failed:`,
      err.message,
    );
  });
  return worker;
}
