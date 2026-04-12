import { Queue, QueueEvents } from "bullmq";
import { Redis } from "ioredis";
import type { Env } from "@handler/shared";

// ---------------------------------------------------------------------------
// Central BullMQ connection + queue registry. Queues defined here are shared
// between producers (poll-canvas) and workers (ingest-course, …).
// ---------------------------------------------------------------------------

export const QUEUE_POLL_CANVAS = "poll-canvas";
export const QUEUE_INGEST_COURSE = "ingest-course";
export const QUEUE_SCHEDULE_TASK = "schedule-task";
export const QUEUE_SCHEDULE_EXAM = "schedule-exam";
export const QUEUE_INGEST_EMAIL = "ingest-email";
export const QUEUE_RENEW_GRAPH_SUBSCRIPTION = "renew-graph-subscription";
export const QUEUE_CHECK_MISSED_CHUNKS = "check-missed-chunks";
export const QUEUE_AUTO_RESCHEDULE = "auto-reschedule";

export interface IngestCourseJobData {
  courseId: string; // Supabase UUID
  canvasCourseId: number;
}

export interface ScheduleTaskJobData {
  assignmentId: string; // Supabase UUID
  reason: "new" | "deadline-updated";
}

export interface ScheduleExamJobData {
  assignmentId: string; // Supabase UUID
  reason: "new" | "deadline-updated";
}

export interface AutoRescheduleJobData {
  chunkId: string; // Supabase UUID
}

export interface IngestEmailJobData {
  /** Graph subscription id this notification came from. */
  subscriptionId: string;
  /** The `resource` field from the notification (relative Graph path). */
  resource: string;
  /** `created`, `updated`, etc. */
  changeType: string;
}

// Poll runs every 4 hours. The repeatable job is upserted at boot; passing no
// payload is fine — the handler reads everything from env + Supabase.
export const POLL_CANVAS_CRON = "0 */4 * * *";

// Graph mailbox subscriptions max out at ~70.5 hours. CLAUDE.md says "every
// 3 days" as a rough target, but 3 days > the cap, so we run every 2 days to
// keep the channel continuously alive. Boot-time bootstrap also enqueues a
// one-off renewal so fresh deploys don't have to wait for the cron tick.
export const RENEW_GRAPH_SUBSCRIPTION_CRON = "0 3 */2 * *";

// Check for missed chunks every 30 minutes.
export const CHECK_MISSED_CHUNKS_CRON = "*/30 * * * *";

let connection: Redis | null = null;

export function getRedis(env: Env): Redis {
  if (connection) return connection;
  const conn = new Redis(env.REDIS_URL, {
    // Required for BullMQ blocking calls.
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
  });
  conn.on("error", (err) => {
    console.error("[redis] error:", err.message);
  });
  connection = conn;
  return conn;
}

// One Queue instance per name, cached. Workers are created separately.
const queues = new Map<string, Queue>();

export function getQueue(env: Env, name: string): Queue {
  const existing = queues.get(name);
  if (existing) return existing;
  const q = new Queue(name, { connection: getRedis(env) });
  queues.set(name, q);
  return q;
}

export function getPollCanvasQueue(env: Env): Queue {
  return getQueue(env, QUEUE_POLL_CANVAS);
}

export function getIngestCourseQueue(env: Env): Queue<IngestCourseJobData> {
  return getQueue(env, QUEUE_INGEST_COURSE) as Queue<IngestCourseJobData>;
}

export function getScheduleTaskQueue(env: Env): Queue<ScheduleTaskJobData> {
  return getQueue(env, QUEUE_SCHEDULE_TASK) as Queue<ScheduleTaskJobData>;
}

export function getScheduleExamQueue(env: Env): Queue<ScheduleExamJobData> {
  return getQueue(env, QUEUE_SCHEDULE_EXAM) as Queue<ScheduleExamJobData>;
}

export function getIngestEmailQueue(env: Env): Queue<IngestEmailJobData> {
  return getQueue(env, QUEUE_INGEST_EMAIL) as Queue<IngestEmailJobData>;
}

export function getRenewGraphSubscriptionQueue(env: Env): Queue {
  return getQueue(env, QUEUE_RENEW_GRAPH_SUBSCRIPTION);
}

export function getCheckMissedChunksQueue(env: Env): Queue {
  return getQueue(env, QUEUE_CHECK_MISSED_CHUNKS);
}

export function getAutoRescheduleQueue(env: Env): Queue<AutoRescheduleJobData> {
  return getQueue(env, QUEUE_AUTO_RESCHEDULE) as Queue<AutoRescheduleJobData>;
}

// Optional: expose queue events for logging. Not used yet.
export function getQueueEvents(env: Env, name: string): QueueEvents {
  return new QueueEvents(name, { connection: getRedis(env) });
}

// Standard job options used across the project: 3 retries with exponential
// backoff, failed jobs preserved for the dead-letter Telegram flow later.
export const STANDARD_JOB_OPTS = {
  attempts: 3,
  backoff: { type: "exponential", delay: 30_000 },
  removeOnComplete: { count: 100 },
  removeOnFail: { count: 200 },
} as const;

/**
 * Ensure the poll-canvas repeatable cron is registered. Safe to call on every
 * boot — BullMQ de-duplicates by key.
 */
export async function registerPollCanvasCron(env: Env): Promise<void> {
  const queue = getPollCanvasQueue(env);
  await queue.add(
    "tick",
    {},
    {
      repeat: { pattern: POLL_CANVAS_CRON },
      jobId: "poll-canvas-cron",
      ...STANDARD_JOB_OPTS,
    },
  );
}

/**
 * Ensure the renew-graph-subscription repeatable cron is registered, and
 * enqueue one immediate tick so a fresh boot creates/renews the subscription
 * without waiting for the next cron window.
 */
export async function registerRenewGraphSubscriptionCron(env: Env): Promise<void> {
  const queue = getRenewGraphSubscriptionQueue(env);
  await queue.add(
    "tick",
    {},
    {
      repeat: { pattern: RENEW_GRAPH_SUBSCRIPTION_CRON },
      jobId: "renew-graph-subscription-cron",
      ...STANDARD_JOB_OPTS,
    },
  );
  // Bootstrap: run once immediately so the subscription exists asap.
  await queue.add("bootstrap", {}, STANDARD_JOB_OPTS);
}

/**
 * Ensure the check-missed-chunks repeatable cron is registered. Safe to call
 * on every boot — BullMQ de-duplicates by key.
 */
export async function registerCheckMissedChunksCron(env: Env): Promise<void> {
  const queue = getCheckMissedChunksQueue(env);
  await queue.add(
    "tick",
    {},
    {
      repeat: { pattern: CHECK_MISSED_CHUNKS_CRON },
      jobId: "check-missed-chunks-cron",
      ...STANDARD_JOB_OPTS,
    },
  );
}

export async function closeQueues(): Promise<void> {
  await Promise.all(Array.from(queues.values()).map((q) => q.close()));
  queues.clear();
  const conn = connection;
  if (conn) {
    connection = null;
    try {
      await conn.quit();
    } catch {
      conn.disconnect();
    }
  }
}
