import type { Worker } from "bullmq";
import { loadEnv, hasMicrosoftConfig, type Env } from "@handler/shared";
import { startServer } from "./server.js";
import { startPollCanvasWorker } from "./jobs/poll-canvas.js";
import { startIngestCourseWorker } from "./jobs/ingest-course.js";
import { startIngestEmailWorker } from "./jobs/ingest-email.js";
import { startRenewGraphSubscriptionWorker } from "./jobs/renew-graph-subscription.js";
import { startScheduleTaskWorker } from "./jobs/schedule-task.js";
import { startScheduleExamWorker } from "./jobs/schedule-exam.js";
import { startCheckMissedChunksWorker } from "./jobs/check-missed-chunks.js";
import { startAutoRescheduleWorker } from "./jobs/auto-reschedule.js";
import {
  closeQueues,
  QUEUE_POLL_CANVAS,
  QUEUE_INGEST_COURSE,
  QUEUE_INGEST_EMAIL,
  QUEUE_RENEW_GRAPH_SUBSCRIPTION,
  QUEUE_SCHEDULE_TASK,
  QUEUE_SCHEDULE_EXAM,
  QUEUE_CHECK_MISSED_CHUNKS,
  QUEUE_AUTO_RESCHEDULE,
  registerPollCanvasCron,
  registerRenewGraphSubscriptionCron,
  registerCheckMissedChunksCron,
} from "./queues.js";
import { sendTelegramAlert } from "./telegram.js";

// ---------------------------------------------------------------------------
// Dead-letter Telegram alert — fires when a job exhausts all retries.
// ---------------------------------------------------------------------------

function extractDlqContext(data: unknown): string {
  if (!data || typeof data !== "object") return "";
  const d = data as Record<string, unknown>;
  const parts: string[] = [];
  if (typeof d.assignmentId === "string") parts.push(`assignment=${d.assignmentId}`);
  if (typeof d.courseId === "string") parts.push(`course=${d.courseId}`);
  if (typeof d.chunkId === "string") parts.push(`chunk=${d.chunkId}`);
  if (typeof d.resource === "string") parts.push(`resource=${d.resource}`);
  return parts.length > 0 ? ` Context: ${parts.join(", ")}.` : "";
}

function withDeadLetterAlert<T extends Worker>(
  worker: T,
  env: Env,
  queueName: string,
): T {
  worker.on("failed", (job, err) => {
    if (!job) return;
    const maxAttempts = job.opts?.attempts ?? 1;
    if (job.attemptsMade < maxAttempts) return;
    const context = extractDlqContext(job.data);
    void sendTelegramAlert(
      env,
      `Job "${queueName}" failed after ${job.attemptsMade} retries.${context}${err?.message ? ` Error: ${err.message}` : ""}`,
    );
  });
  return worker;
}

async function main(): Promise<void> {
  const env = loadEnv();

  // Boot workers first so they can pick up any jobs queued before HTTP opens.
  // Each worker gets a dead-letter Telegram alert for exhausted retries.
  const workers = [
    withDeadLetterAlert(startPollCanvasWorker(env), env, QUEUE_POLL_CANVAS),
    withDeadLetterAlert(startIngestCourseWorker(env), env, QUEUE_INGEST_COURSE),
    ...(hasMicrosoftConfig(env)
      ? [
          withDeadLetterAlert(startIngestEmailWorker(env), env, QUEUE_INGEST_EMAIL),
          withDeadLetterAlert(startRenewGraphSubscriptionWorker(env), env, QUEUE_RENEW_GRAPH_SUBSCRIPTION),
        ]
      : []),
    withDeadLetterAlert(startScheduleTaskWorker(env), env, QUEUE_SCHEDULE_TASK),
    withDeadLetterAlert(startScheduleExamWorker(env), env, QUEUE_SCHEDULE_EXAM),
    withDeadLetterAlert(startCheckMissedChunksWorker(env), env, QUEUE_CHECK_MISSED_CHUNKS),
    withDeadLetterAlert(startAutoRescheduleWorker(env), env, QUEUE_AUTO_RESCHEDULE),
  ];

  // Register repeatable crons. Calls are idempotent — BullMQ dedupes by jobId.
  await registerPollCanvasCron(env);
  if (hasMicrosoftConfig(env)) {
    await registerRenewGraphSubscriptionCron(env);
  }
  await registerCheckMissedChunksCron(env);

  const server = await startServer(env);

  const shutdown = async (signal: string) => {
    console.log(`[handler] received ${signal}, shutting down`);
    try {
      await Promise.all(workers.map((w) => w.close()));
      await closeQueues();
    } catch (err) {
      console.warn("[handler] shutdown error:", err);
    }
    server.close(() => process.exit(0));
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  console.log(`[handler] started on port ${env.PORT}`);
}

main().catch((err) => {
  console.error("[handler] fatal:", err);
  process.exit(1);
});
