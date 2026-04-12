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

export interface IngestCourseJobData {
  courseId: string; // Supabase UUID
  canvasCourseId: number;
}

export interface ScheduleTaskJobData {
  assignmentId: string; // Supabase UUID
  reason: "new" | "deadline-updated";
}

// Poll runs every 4 hours. The repeatable job is upserted at boot; passing no
// payload is fine — the handler reads everything from env + Supabase.
export const POLL_CANVAS_CRON = "0 */4 * * *";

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
