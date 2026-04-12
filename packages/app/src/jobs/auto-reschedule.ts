import { Worker } from "bullmq";
import { createSupabase, type Env } from "@handler/shared";
import {
  deleteCalendarEvent,
  listCalendarEvents,
  updateCalendarEvent,
} from "../google-calendar.js";
import { logJob } from "../jobs-log.js";
import {
  computeFreeSlots,
  zonedDate,
  zonedYMD,
  type Interval,
} from "../planning-window.js";
import {
  QUEUE_AUTO_RESCHEDULE,
  getRedis,
  type AutoRescheduleJobData,
} from "../queues.js";

// ---------------------------------------------------------------------------
// auto-reschedule — Part 6.
//
// When check-missed-chunks detects a missed chunk that hasn't been rescheduled
// yet (reschedule_count === 0), it enqueues this job.
//
// Constraints (from CLAUDE.md):
//   - Must START no later than 23:59 of the day after tomorrow (calendar-day
//     anchor in America/Toronto, not rolling 48h).
//   - Must fall within waking hours: 09:00 – 01:00 (next day).
//   - Must maintain a 1-hour buffer from ALL calendar events.
//   - If no valid slot exists → expire immediately, permanently.
//   - One reschedule per chunk lifetime, no exceptions.
//
// On success: update the [H] Google Calendar event to the new time, update
// the chunk row with the new scheduled_start/end, increment reschedule_count,
// and set status to 'upcoming' (stays upcoming — 'rescheduled' is a terminal
// state for the old chunk if we were splitting, but here we move in-place).
//
// On failure: delete the calendar event, mark chunk expired.
// ---------------------------------------------------------------------------

const PLANNING_TIMEZONE = "America/Toronto";
const BUFFER_MS = 60 * 60 * 1000; // 1 hour
const MIN_SLOT_MS = 30 * 60 * 1000; // 30 minutes

interface ChunkRow {
  id: string;
  assignment_id: string;
  scheduled_start: string;
  scheduled_end: string;
  status: string;
  reschedule_count: number;
  calendar_event_id: string | null;
}

// ---------------------------------------------------------------------------
// Worker bootstrap
// ---------------------------------------------------------------------------

export function startAutoRescheduleWorker(env: Env): Worker<AutoRescheduleJobData> {
  const worker = new Worker<AutoRescheduleJobData>(
    QUEUE_AUTO_RESCHEDULE,
    async (job) => {
      const supabase = createSupabase();
      await logJob(supabase, QUEUE_AUTO_RESCHEDULE, "started");
      try {
        await runAutoReschedule(env, supabase, job.data);
        await logJob(supabase, QUEUE_AUTO_RESCHEDULE, "success");
      } catch (err) {
        await logJob(supabase, QUEUE_AUTO_RESCHEDULE, "failure", err);
        throw err;
      }
    },
    { connection: getRedis(env), concurrency: 1 },
  );
  worker.on("failed", (job, err) => {
    console.error(`[auto-reschedule] job ${job?.id} failed:`, err.message);
  });
  return worker;
}

// ---------------------------------------------------------------------------
// Core
// ---------------------------------------------------------------------------

async function runAutoReschedule(
  env: Env,
  supabase: ReturnType<typeof createSupabase>,
  data: AutoRescheduleJobData,
): Promise<void> {
  const chunk = await loadChunk(supabase, data.chunkId);
  if (!chunk) {
    console.warn(`[auto-reschedule] chunk ${data.chunkId} not found`);
    return;
  }

  // Guard: if already rescheduled/expired/completed, skip.
  if (chunk.status !== "upcoming") {
    console.log(
      `[auto-reschedule] chunk ${chunk.id} status is '${chunk.status}', skipping`,
    );
    return;
  }

  // Guard: if already used its reschedule, expire.
  if (chunk.reschedule_count >= 1) {
    console.log(
      `[auto-reschedule] chunk ${chunk.id} already rescheduled ${chunk.reschedule_count} time(s), expiring`,
    );
    await expireChunk(env, supabase, chunk);
    return;
  }

  // Compute the reschedule window.
  const now = new Date();
  const chunkDurationMs =
    new Date(chunk.scheduled_end).getTime() -
    new Date(chunk.scheduled_start).getTime();

  // Deadline: the new chunk must START no later than 23:59 of the day after
  // tomorrow in the planning timezone.
  const { year, month, day } = zonedYMD(now, PLANNING_TIMEZONE);
  // "day after tomorrow" = today + 2 calendar days.
  const dayAfterTomorrow = new Date(Date.UTC(year, month - 1, day + 2));
  const datY = dayAfterTomorrow.getUTCFullYear();
  const datM = dayAfterTomorrow.getUTCMonth() + 1;
  const datD = dayAfterTomorrow.getUTCDate();
  const deadlineStart = zonedDate(datY, datM, datD, 23, 59, PLANNING_TIMEZONE);

  // The chunk must also END within the waking window, so the latest it can
  // end is 01:00 of the day after the deadline start day (i.e. the night
  // cap of that waking window). But computeFreeSlots already handles waking
  // windows, so we set `to` generously and filter slots by start time.
  // Add 1 day past the deadline to capture the tail end of the last waking
  // window (which runs to 01:00 the next morning).
  const searchEnd = new Date(deadlineStart.getTime() + 2 * 24 * 60 * 60 * 1000);

  // Fetch all calendar events in the search window (with buffer padding).
  const calEvents = await listCalendarEvents(
    env,
    new Date(now.getTime() - BUFFER_MS),
    searchEnd,
  );

  // Convert calendar events to busy intervals.
  const busyIntervals: Interval[] = calEvents
    .map((e) => {
      const start = e.start.dateTime ?? e.start.date;
      const end = e.end.dateTime ?? e.end.date;
      if (!start || !end) return null;
      return { start: new Date(start), end: new Date(end) };
    })
    .filter((iv): iv is Interval => iv !== null);

  // Compute free slots from now until the search end.
  const freeSlots = computeFreeSlots(now, searchEnd, busyIntervals, {
    timeZone: PLANNING_TIMEZONE,
    bufferMs: BUFFER_MS,
    minSlotMs: MIN_SLOT_MS,
  });

  // Find the earliest free slot that:
  //   1. Can fit the original chunk duration.
  //   2. Starts no later than the deadline (23:59 day-after-tomorrow).
  const validSlot = findEarliestSlot(freeSlots, chunkDurationMs, deadlineStart);

  if (!validSlot) {
    console.log(
      `[auto-reschedule] no valid slot for chunk ${chunk.id} — expiring`,
    );
    await expireChunk(env, supabase, chunk);
    return;
  }

  // Move the chunk.
  const newStart = validSlot.start;
  const newEnd = new Date(newStart.getTime() + chunkDurationMs);

  // Update Google Calendar event.
  if (chunk.calendar_event_id) {
    try {
      await updateCalendarEvent(env, chunk.calendar_event_id, {
        start: {
          dateTime: newStart.toISOString(),
          timeZone: PLANNING_TIMEZONE,
        },
        end: {
          dateTime: newEnd.toISOString(),
          timeZone: PLANNING_TIMEZONE,
        },
      });
    } catch (err) {
      console.error(
        `[auto-reschedule] update calendar event ${chunk.calendar_event_id} failed:`,
        err instanceof Error ? err.message : err,
      );
      // If we can't update the calendar, expire the chunk rather than leave
      // it in a bad state.
      await expireChunk(env, supabase, chunk);
      return;
    }
  }

  // Update the chunk row.
  const { error: updErr } = await supabase
    .from("chunks")
    .update({
      scheduled_start: newStart.toISOString(),
      scheduled_end: newEnd.toISOString(),
      reschedule_count: chunk.reschedule_count + 1,
      status: "upcoming",
    })
    .eq("id", chunk.id);

  if (updErr) {
    throw new Error(`update chunk ${chunk.id}: ${updErr.message}`);
  }

  console.log(
    `[auto-reschedule] chunk ${chunk.id} rescheduled → ${newStart.toISOString()} – ${newEnd.toISOString()}`,
  );
}

// ---------------------------------------------------------------------------
// Slot finding
// ---------------------------------------------------------------------------

/**
 * Find the earliest free slot that can fit `durationMs` and whose start is
 * no later than `deadlineStart`.
 */
function findEarliestSlot(
  freeSlots: Interval[],
  durationMs: number,
  deadlineStart: Date,
): Interval | null {
  for (const slot of freeSlots) {
    // Slot must start before the deadline.
    if (slot.start.getTime() > deadlineStart.getTime()) continue;

    const availableMs = slot.end.getTime() - slot.start.getTime();
    if (availableMs >= durationMs) {
      return { start: slot.start, end: new Date(slot.start.getTime() + durationMs) };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Expire a chunk: delete calendar event, mark as expired.
// ---------------------------------------------------------------------------

async function expireChunk(
  env: Env,
  supabase: ReturnType<typeof createSupabase>,
  chunk: ChunkRow,
): Promise<void> {
  if (chunk.calendar_event_id) {
    try {
      await deleteCalendarEvent(env, chunk.calendar_event_id);
    } catch (err) {
      console.warn(
        `[auto-reschedule] delete event ${chunk.calendar_event_id} failed:`,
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
      `[auto-reschedule] expire chunk ${chunk.id} failed:`,
      error.message,
    );
    return;
  }

  console.log(`[auto-reschedule] chunk ${chunk.id} expired — no valid slot`);
}

// ---------------------------------------------------------------------------
// Supabase helpers
// ---------------------------------------------------------------------------

async function loadChunk(
  supabase: ReturnType<typeof createSupabase>,
  chunkId: string,
): Promise<ChunkRow | null> {
  const { data, error } = await supabase
    .from("chunks")
    .select(
      "id, assignment_id, scheduled_start, scheduled_end, status, reschedule_count, calendar_event_id",
    )
    .eq("id", chunkId)
    .maybeSingle();
  if (error) throw new Error(`load chunk ${chunkId}: ${error.message}`);
  return (data as ChunkRow | null) ?? null;
}
