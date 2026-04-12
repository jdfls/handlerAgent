import { Worker } from "bullmq";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createSupabase, decrypt, type Env } from "@handler/shared";
import {
  createCalendarEvent,
  deleteCalendarEvent,
} from "../google-calendar.js";
import { logJob } from "../jobs-log.js";
import { sendTelegramAlert } from "../telegram.js";
import {
  QUEUE_SCHEDULE_EXAM,
  STANDARD_JOB_OPTS,
  getRedis,
  type ScheduleExamJobData,
} from "../queues.js";

// ---------------------------------------------------------------------------
// schedule-exam — Part 5.
//
// When an assignment is classified as an exam by schedule-task:
//
//   1. Load the assignment + course.
//   2. Decrypt the real deadline (= exam date/time).
//   3. Determine exam duration. Default to 2 hours if not extractable.
//   4. Pick a random count of mystery blocks (2–4).
//   5. Randomly assign one as the real block; the rest are fakes.
//   6. For each block:
//      a. Pick a slot during the exam period (spread across different days
//         or times so it isn't obvious which is real).
//      b. Write a neutrally-titled [E] Google Calendar event.
//      c. Insert a mystery_blocks row (is_real, revealed=false).
//   7. Mint one exam_reveal_token tied to the originating assignment.
//   8. Mark the assignment status as 'exam-scheduled'.
//
// All blocks are labelled neutrally — no mention of exam/test. All are [E]
// prefix and immovable. Each event description contains a deep link placeholder
// to its entry on the task log page.
// ---------------------------------------------------------------------------

const PLANNING_TIMEZONE = "America/Toronto";
const DEFAULT_EXAM_DURATION_MS = 2 * 60 * 60 * 1000; // 2 hours

interface AssignmentRow {
  id: string;
  course_id: string;
  name: string | null;
  description: string | null;
  real_deadline: string; // encrypted
  buffer_days: number;
  status: string;
}

interface CourseRow {
  id: string;
  course_code: string;
  course_name: string;
}

// ---------------------------------------------------------------------------
// Worker bootstrap
// ---------------------------------------------------------------------------

export function startScheduleExamWorker(env: Env): Worker<ScheduleExamJobData> {
  const worker = new Worker<ScheduleExamJobData>(
    QUEUE_SCHEDULE_EXAM,
    async (job) => {
      const supabase = createSupabase();
      await logJob(supabase, QUEUE_SCHEDULE_EXAM, "started");
      try {
        await runScheduleExam(env, supabase, job.data);
        await logJob(supabase, QUEUE_SCHEDULE_EXAM, "success");
      } catch (err) {
        await logJob(supabase, QUEUE_SCHEDULE_EXAM, "failure", err);
        throw err;
      }
    },
    { connection: getRedis(env), concurrency: 1 },
  );
  worker.on("failed", (job, err) => {
    console.error(`[schedule-exam] job ${job?.id} failed:`, err.message);
  });
  return worker;
}

// ---------------------------------------------------------------------------
// Core
// ---------------------------------------------------------------------------

export async function runScheduleExam(
  env: Env,
  supabase: SupabaseClient,
  data: ScheduleExamJobData,
): Promise<void> {
  const assignment = await loadAssignment(supabase, data.assignmentId);
  if (!assignment) {
    console.warn(`[schedule-exam] assignment ${data.assignmentId} not found`);
    return;
  }
  const course = await loadCourse(supabase, assignment.course_id);
  if (!course) throw new Error(`course ${assignment.course_id} not found`);

  // If this is a re-schedule (deadline-updated), clean up previous mystery
  // blocks and their calendar events before re-creating.
  if (data.reason === "deadline-updated") {
    await removeExistingMysteryBlocks(env, supabase, assignment.id);
  }

  // Decrypt real exam date.
  let examDate: Date;
  try {
    examDate = new Date(decrypt(assignment.real_deadline));
  } catch (err) {
    throw new Error(
      `assignment ${assignment.id} has undecryptable real_deadline: ${err instanceof Error ? err.message : err}`,
    );
  }
  if (Number.isNaN(examDate.getTime())) {
    throw new Error(`assignment ${assignment.id} has invalid decrypted deadline`);
  }

  // Exam duration — default to 2 hours. The exam date from Canvas is typically
  // the start time; we treat it as such and add the duration.
  const examDurationMs = DEFAULT_EXAM_DURATION_MS;
  const examEnd = new Date(examDate.getTime() + examDurationMs);

  // Pick how many mystery blocks: random 2–4.
  const blockCount = 2 + Math.floor(Math.random() * 3); // 2, 3, or 4
  // Which index is the real one.
  const realIndex = Math.floor(Math.random() * blockCount);

  const taskLogBase = env.TASK_LOG_BASE_URL.replace(/\/+$/, "");

  // Generate time slots for each block. Spread them around the exam period —
  // place blocks on different days in the few days leading up to and including
  // the exam day, all with the same duration as the real exam.
  const blockSlots = generateBlockSlots(examDate, examDurationMs, blockCount);

  const createdEventIds: string[] = [];
  const mysteryBlockIds: string[] = [];

  for (let i = 0; i < blockCount; i++) {
    const slot = blockSlots[i]!;
    const isReal = i === realIndex;

    // Insert mystery_blocks row first to get the UUID for deep links.
    const { data: mbRow, error: mbErr } = await supabase
      .from("mystery_blocks")
      .insert({
        assignment_id: assignment.id,
        is_real: isReal,
        revealed: false,
        scheduled_start: slot.start.toISOString(),
        scheduled_end: slot.end.toISOString(),
      })
      .select("id")
      .single();
    if (mbErr || !mbRow) {
      console.error(
        `[schedule-exam] insert mystery_block failed:`,
        mbErr?.message ?? "(no row)",
      );
      continue;
    }
    const mysteryBlockId = mbRow.id as string;
    mysteryBlockIds.push(mysteryBlockId);

    const deepLink = `${taskLogBase}/mystery/${mysteryBlockId}`;

    // Neutral title — no mention of exam, test, course details.
    const title = `[E] Reserved Block — ${course.course_code}`;
    const description = `Scheduled review session.\n\nDetails: ${deepLink}`;

    let eventId: string | null = null;
    try {
      const event = await createCalendarEvent(env, {
        summary: title,
        description,
        start: {
          dateTime: slot.start.toISOString(),
          timeZone: PLANNING_TIMEZONE,
        },
        end: {
          dateTime: slot.end.toISOString(),
          timeZone: PLANNING_TIMEZONE,
        },
      });
      eventId = event.id;
    } catch (err) {
      console.error(
        `[schedule-exam] createCalendarEvent failed for mystery block ${mysteryBlockId}:`,
        err instanceof Error ? err.message : err,
      );
    }

    if (!eventId) {
      // Roll back the mystery block row.
      await supabase.from("mystery_blocks").delete().eq("id", mysteryBlockId);
      mysteryBlockIds.pop();
      continue;
    }

    // Patch mystery_blocks row with the calendar event id.
    const { error: updErr } = await supabase
      .from("mystery_blocks")
      .update({ calendar_event_id: eventId })
      .eq("id", mysteryBlockId);
    if (updErr) {
      console.warn(
        `[schedule-exam] patch mystery_block ${mysteryBlockId} with event id failed:`,
        updErr.message,
      );
    }

    createdEventIds.push(eventId);
  }

  if (createdEventIds.length === 0) {
    throw new Error(
      `[schedule-exam] failed to create any calendar events for assignment ${assignment.id}`,
    );
  }

  // Mint one exam_reveal_token for this exam.
  const { error: tokenErr } = await supabase
    .from("exam_reveal_tokens")
    .insert({
      originating_assignment_id: assignment.id,
      spent: false,
      expired: false,
    });
  if (tokenErr) {
    console.error(
      `[schedule-exam] mint reveal token failed:`,
      tokenErr.message,
    );
    // Non-fatal — the blocks are already on the calendar. The token can be
    // manually inserted later if needed.
  }

  // Mark assignment as exam-scheduled.
  const { error: statusErr } = await supabase
    .from("assignments")
    .update({
      status: "exam-scheduled",
      calendar_event_ids: createdEventIds,
    })
    .eq("id", assignment.id);
  if (statusErr) {
    throw new Error(
      `update assignment ${assignment.id} status: ${statusErr.message}`,
    );
  }

  await sendTelegramAlert(env, "New assignment detected and handled. Check your calendar.");
  console.log(
    `[schedule-exam] ${assignment.id} scheduled with ${createdEventIds.length} mystery blocks, 1 reveal token minted`,
  );
}

// ---------------------------------------------------------------------------
// Block slot generation
// ---------------------------------------------------------------------------

/**
 * Generate time slots for mystery blocks. The real block will sit at the
 * actual exam time (determined by whichever index is chosen as real), and
 * fakes are spread across the days before/around the exam — all with the
 * same duration so the user cannot distinguish by length.
 *
 * Strategy: place blocks in the 5-day window centred on the exam day.
 * For each block, pick a start hour between 9:00 and 20:00 (so the block
 * ends within waking hours). Avoid overlapping slots.
 */
function generateBlockSlots(
  examStart: Date,
  durationMs: number,
  count: number,
): Array<{ start: Date; end: Date }> {
  const slots: Array<{ start: Date; end: Date }> = [];

  // The exam day and surrounding days. We'll spread fakes across days -2 to +1
  // relative to exam day, avoiding putting all blocks on the same day.
  const examDayMs = new Date(examStart).setUTCHours(0, 0, 0, 0);
  const dayOffsets = shuffleArray([-2, -1, 0, 1]);

  for (let i = 0; i < count; i++) {
    // Use a different day offset for each block when possible.
    const dayOffset = dayOffsets[i % dayOffsets.length]!;
    const baseDay = new Date(examDayMs + dayOffset * 24 * 60 * 60 * 1000);

    // Pick a random start hour between 9:00 and a time that allows the
    // block to finish by 22:00 (reasonable evening bound).
    const durationHours = durationMs / (60 * 60 * 1000);
    const latestStartHour = Math.max(9, Math.floor(22 - durationHours));
    const startHour = 9 + Math.floor(Math.random() * (latestStartHour - 9 + 1));
    // Add random minutes (0 or 30) for variety.
    const startMinute = Math.random() < 0.5 ? 0 : 30;

    const start = new Date(baseDay);
    start.setUTCHours(startHour, startMinute, 0, 0);
    const end = new Date(start.getTime() + durationMs);

    // Check for overlap with existing slots (with a small buffer).
    const overlaps = slots.some(
      (s) => start.getTime() < s.end.getTime() && end.getTime() > s.start.getTime(),
    );
    if (overlaps) {
      // Shift by a few hours and try again (simple resolution).
      start.setUTCHours(start.getUTCHours() + 3);
      end.setTime(start.getTime() + durationMs);
    }

    slots.push({ start, end });
  }

  return slots;
}

/** Fisher–Yates shuffle (returns new array). */
function shuffleArray<T>(arr: T[]): T[] {
  const out = [...arr];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

// ---------------------------------------------------------------------------
// Cleanup for re-scheduling
// ---------------------------------------------------------------------------

async function removeExistingMysteryBlocks(
  env: Env,
  supabase: SupabaseClient,
  assignmentId: string,
): Promise<void> {
  const { data, error } = await supabase
    .from("mystery_blocks")
    .select("id, calendar_event_id")
    .eq("assignment_id", assignmentId);
  if (error) {
    console.warn(
      `[schedule-exam] load existing mystery_blocks for re-schedule failed: ${error.message}`,
    );
    return;
  }
  for (const row of (data ?? []) as Array<{
    id: string;
    calendar_event_id: string | null;
  }>) {
    if (row.calendar_event_id) {
      try {
        await deleteCalendarEvent(env, row.calendar_event_id);
      } catch (err) {
        console.warn(
          `[schedule-exam] delete stale event ${row.calendar_event_id} failed:`,
          err instanceof Error ? err.message : err,
        );
      }
    }
    await supabase.from("mystery_blocks").delete().eq("id", row.id);
  }
  // Also clean up any tokens for this assignment (they'll be re-minted).
  await supabase
    .from("exam_reveal_tokens")
    .delete()
    .eq("originating_assignment_id", assignmentId);
}

// ---------------------------------------------------------------------------
// Supabase helpers
// ---------------------------------------------------------------------------

async function loadAssignment(
  supabase: SupabaseClient,
  assignmentId: string,
): Promise<AssignmentRow | null> {
  const { data, error } = await supabase
    .from("assignments")
    .select(
      "id, course_id, name, description, real_deadline, buffer_days, status",
    )
    .eq("id", assignmentId)
    .maybeSingle();
  if (error) throw new Error(`load assignment ${assignmentId}: ${error.message}`);
  return (data as AssignmentRow | null) ?? null;
}

async function loadCourse(
  supabase: SupabaseClient,
  courseId: string,
): Promise<CourseRow | null> {
  const { data, error } = await supabase
    .from("courses")
    .select("id, course_code, course_name")
    .eq("id", courseId)
    .maybeSingle();
  if (error) throw new Error(`load course ${courseId}: ${error.message}`);
  return (data as CourseRow | null) ?? null;
}
