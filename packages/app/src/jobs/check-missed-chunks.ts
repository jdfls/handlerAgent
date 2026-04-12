import { Worker } from "bullmq";
import { createSupabase, type Env } from "@handler/shared";
import { deleteCalendarEvent } from "../google-calendar.js";
import { logJob } from "../jobs-log.js";
import {
  QUEUE_CHECK_MISSED_CHUNKS,
  STANDARD_JOB_OPTS,
  getAutoRescheduleQueue,
  getRedis,
} from "../queues.js";

// ---------------------------------------------------------------------------
// check-missed-chunks — Part 6.
//
// Cron job running every 30 minutes. Detects chunks whose scheduled_end has
// passed and status is still 'upcoming' (not completed by the user).
//
// For each missed chunk:
//   - If reschedule_count >= 1 → already had its one chance → expire immediately.
//   - Otherwise → enqueue auto-reschedule to find a new slot.
//
// Chunks with status 'complete', 'expired', or 'rescheduled' (meaning they
// were already rescheduled and a new chunk was created) are ignored.
// ---------------------------------------------------------------------------

interface MissedChunkRow {
  id: string;
  reschedule_count: number;
  calendar_event_id: string | null;
}

// ---------------------------------------------------------------------------
// Worker bootstrap
// ---------------------------------------------------------------------------

export function startCheckMissedChunksWorker(env: Env): Worker {
  const worker = new Worker(
    QUEUE_CHECK_MISSED_CHUNKS,
    async () => {
      const supabase = createSupabase();
      await logJob(supabase, QUEUE_CHECK_MISSED_CHUNKS, "started");
      try {
        await runCheckMissedChunks(env, supabase);
        await logJob(supabase, QUEUE_CHECK_MISSED_CHUNKS, "success");
      } catch (err) {
        await logJob(supabase, QUEUE_CHECK_MISSED_CHUNKS, "failure", err);
        throw err;
      }
    },
    { connection: getRedis(env), concurrency: 1 },
  );
  worker.on("failed", (job, err) => {
    console.error(`[check-missed-chunks] job ${job?.id} failed:`, err.message);
  });
  return worker;
}

// ---------------------------------------------------------------------------
// Core
// ---------------------------------------------------------------------------

async function runCheckMissedChunks(
  env: Env,
  supabase: ReturnType<typeof createSupabase>,
): Promise<void> {
  const now = new Date().toISOString();

  // Find all chunks whose scheduled end has passed but are still 'upcoming'.
  const { data, error } = await supabase
    .from("chunks")
    .select("id, reschedule_count, calendar_event_id")
    .eq("status", "upcoming")
    .lt("scheduled_end", now);

  if (error) {
    throw new Error(`query missed chunks: ${error.message}`);
  }

  const missed = (data ?? []) as MissedChunkRow[];
  if (missed.length === 0) return;

  console.log(`[check-missed-chunks] found ${missed.length} missed chunk(s)`);

  for (const chunk of missed) {
    if (chunk.reschedule_count >= 1) {
      // Already used its one reschedule — expire immediately.
      await expireChunk(env, supabase, chunk);
    } else {
      // First miss — enqueue auto-reschedule to find a new slot.
      await getAutoRescheduleQueue(env).add(
        "auto-reschedule",
        { chunkId: chunk.id },
        STANDARD_JOB_OPTS,
      );
      console.log(
        `[check-missed-chunks] chunk ${chunk.id} → enqueued auto-reschedule`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Expire a chunk: delete calendar event, mark as expired in Supabase.
// ---------------------------------------------------------------------------

async function expireChunk(
  env: Env,
  supabase: ReturnType<typeof createSupabase>,
  chunk: MissedChunkRow,
): Promise<void> {
  if (chunk.calendar_event_id) {
    try {
      await deleteCalendarEvent(env, chunk.calendar_event_id);
    } catch (err) {
      console.warn(
        `[check-missed-chunks] delete event ${chunk.calendar_event_id} failed:`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  const { error } = await supabase
    .from("chunks")
    .update({ status: "expired" })
    .eq("id", chunk.id);

  if (error) {
    console.error(
      `[check-missed-chunks] expire chunk ${chunk.id} failed:`,
      error.message,
    );
    return;
  }

  console.log(
    `[check-missed-chunks] chunk ${chunk.id} expired (reschedule_count=${chunk.reschedule_count})`,
  );
}
