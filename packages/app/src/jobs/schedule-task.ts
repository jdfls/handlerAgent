import { Worker } from "bullmq";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createSupabase, decrypt, type Env } from "@handler/shared";
import { callSonnetJson } from "../anthropic.js";
import {
  createCalendarEvent,
  deleteCalendarEvent,
  listCalendarEvents,
  type CalendarEvent,
} from "../google-calendar.js";
import { logJob } from "../jobs-log.js";
import { sendTelegramAlert } from "../telegram.js";
import {
  computeFreeSlots,
  zonedDate,
  type Interval,
} from "../planning-window.js";
import {
  QUEUE_SCHEDULE_TASK,
  STANDARD_JOB_OPTS,
  getRedis,
  getScheduleExamQueue,
  type ScheduleTaskJobData,
} from "../queues.js";

// ---------------------------------------------------------------------------
// schedule-task — the heart of Part 4.
//
// Lifecycle for a new or deadline-updated assignment:
//
//   1. Load the assignment row + course row.
//   2. Classify exam vs normal via Sonnet. Exam requires BOTH a test-like
//      name/description AND a >10% grading-weight category.  If classified
//      as an exam → mark status, enqueue schedule-exam (Part 5), return.
//   3. Normal path:
//      a. Decrypt the real deadline, compute the hidden target as
//         `real_deadline - buffer_days`.
//      b. Load the full Google Calendar in the planning window.
//      c. Compute free slots honouring the 09:00–01:00 waking window and a
//         1-hour symmetric buffer from every existing calendar event.
//      d. Load the course learning file and existing study_materials_json.
//      e. Ask Sonnet to propose chunks fitting into the free slots, with
//         specific per-chunk goals drawn from the extracted topics. No plan
//         possible (no slots / no material / Sonnet says insufficient) →
//         mark on the assignment row and return WITHOUT writing any events.
//      f. Validate proposed chunks: each must fall fully inside one free
//         slot, collectively end by the hidden target, and not overlap
//         each other.
//      g. Insert chunk rows (to mint UUIDs for deep links), write one [H]
//         Google Calendar event per chunk, patch chunk rows with the Google
//         event ids, and stamp the assignment row as 'scheduled'.
//
// Exam-classified assignments hand off to the schedule-exam queue.
// ---------------------------------------------------------------------------

const PLANNING_TIMEZONE = "America/Toronto";
const BUFFER_MS = 60 * 60 * 1000; // 1 hour
const MIN_SLOT_MS = 30 * 60 * 1000; // 30 minutes — minimum meaningful chunk
const MAX_PLAN_HORIZON_MS = 35 * 24 * 60 * 60 * 1000; // hard cap at ~5 weeks

type AssignmentStatus =
  | "pending"
  | "scheduled"
  | "exam-pending"
  | "needs-material"
  | "no-slots"
  | "past-deadline";

interface StudyMaterialsJson {
  topics: string[];
  sources?: string[];
  notes?: string;
}

interface AssignmentRow {
  id: string;
  course_id: string;
  canvas_assignment_id: number;
  name: string | null;
  description: string | null;
  real_deadline: string; // encrypted
  buffer_days: number;
  study_materials_json: StudyMaterialsJson | null;
  needs_manual_material_input: boolean;
  status: string;
  calendar_event_ids: string[] | null;
}

interface CourseRow {
  id: string;
  course_code: string;
  course_name: string;
  grading_weights_json: Record<string, unknown> | null;
}

interface ClassificationResult {
  looks_like_exam: boolean;
  matched_category: string | null;
  estimated_weight: number; // fraction, e.g. 0.25
  reasoning: string;
}

interface SonnetChunkProposal {
  start_utc: string;
  end_utc: string;
  goal: string;
  notes?: string;
}

interface SonnetPlanResult {
  chunks?: SonnetChunkProposal[];
  insufficient_material?: boolean;
  reasoning?: string;
}

interface ValidatedChunk {
  start: Date;
  end: Date;
  goal: string;
  notes: string;
}

// ---------------------------------------------------------------------------
// Worker bootstrap
// ---------------------------------------------------------------------------

export function startScheduleTaskWorker(env: Env): Worker<ScheduleTaskJobData> {
  const worker = new Worker<ScheduleTaskJobData>(
    QUEUE_SCHEDULE_TASK,
    async (job) => {
      const supabase = createSupabase();
      await logJob(supabase, QUEUE_SCHEDULE_TASK, "started");
      try {
        await runScheduleTask(env, supabase, job.data);
        await logJob(supabase, QUEUE_SCHEDULE_TASK, "success");
      } catch (err) {
        await logJob(supabase, QUEUE_SCHEDULE_TASK, "failure", err);
        throw err;
      }
    },
    { connection: getRedis(env), concurrency: 1 },
  );
  worker.on("failed", (job, err) => {
    console.error(`[schedule-task] job ${job?.id} failed:`, err.message);
  });
  return worker;
}

// ---------------------------------------------------------------------------
// Core
// ---------------------------------------------------------------------------

export async function runScheduleTask(
  env: Env,
  supabase: SupabaseClient,
  data: ScheduleTaskJobData,
): Promise<void> {
  const assignment = await loadAssignment(supabase, data.assignmentId);
  if (!assignment) {
    console.warn(`[schedule-task] assignment ${data.assignmentId} not found`);
    return;
  }
  const course = await loadCourse(supabase, assignment.course_id);
  if (!course) throw new Error(`course ${assignment.course_id} not found`);

  // Step 1 — classify.
  const classification = await classifyAssignment(env, course, assignment);
  const isExam =
    classification.looks_like_exam && classification.estimated_weight > 0.10;

  if (isExam) {
    await setStatus(supabase, assignment.id, "exam-pending");
    await getScheduleExamQueue(env).add(
      "schedule-exam",
      { assignmentId: assignment.id, reason: data.reason },
      STANDARD_JOB_OPTS,
    );
    console.log(
      `[schedule-task] ${assignment.id} classified as exam (weight=${classification.estimated_weight}) → enqueued schedule-exam`,
    );
    return;
  }

  // Step 2 — normal path pre-checks.
  const topics = assignment.study_materials_json?.topics ?? [];
  const materialAvailable =
    !assignment.needs_manual_material_input && topics.length > 0;

  if (!materialAvailable) {
    await markNoPlan(supabase, assignment.id, "needs-material", true);
    const taskLogBase = env.TASK_LOG_BASE_URL.replace(/\/+$/, "");
    await sendTelegramAlert(
      env,
      `Handler couldn't build a study plan for ${course.course_code} — ${assignment.name ?? "(unnamed)"}. Upload relevant materials or have your friend enter them manually. ${taskLogBase}/?manual-material=${assignment.id}`,
    );
    console.log(
      `[schedule-task] ${assignment.id} — cannot plan: no extracted study material`,
    );
    return;
  }

  let realDeadline: Date;
  try {
    realDeadline = new Date(decrypt(assignment.real_deadline));
  } catch (err) {
    throw new Error(
      `assignment ${assignment.id} has undecryptable real_deadline: ${err instanceof Error ? err.message : err}`,
    );
  }
  if (Number.isNaN(realDeadline.getTime())) {
    throw new Error(`assignment ${assignment.id} has invalid decrypted deadline`);
  }
  const hiddenTarget = new Date(
    realDeadline.getTime() - assignment.buffer_days * 24 * 60 * 60 * 1000,
  );
  const now = new Date();
  if (hiddenTarget.getTime() - now.getTime() < MIN_SLOT_MS) {
    await markNoPlan(supabase, assignment.id, "past-deadline", false);
    console.log(
      `[schedule-task] ${assignment.id} — hidden target is already in the past`,
    );
    return;
  }

  // If this is a re-plan triggered by a deadline update, clear any previously
  // written chunks + Google Calendar events before re-scheduling.
  if (data.reason === "deadline-updated") {
    await removeExistingChunks(env, supabase, assignment);
  }

  // Step 3 — fetch calendar + compute free slots.
  // Cap the horizon so an errant deadline years out doesn't load a year of
  // events into memory or Sonnet's prompt.
  const planEnd = new Date(
    Math.min(hiddenTarget.getTime(), now.getTime() + MAX_PLAN_HORIZON_MS),
  );
  const fetchPad = 2 * 60 * 60 * 1000;
  let calendarEvents: CalendarEvent[] = [];
  try {
    calendarEvents = await listCalendarEvents(
      env,
      new Date(now.getTime() - fetchPad),
      new Date(planEnd.getTime() + fetchPad),
    );
  } catch (err) {
    throw new Error(
      `listCalendarEvents failed: ${err instanceof Error ? err.message : err}`,
    );
  }
  const busy = calendarEventsToBusy(calendarEvents, PLANNING_TIMEZONE);
  const freeSlots = computeFreeSlots(now, planEnd, busy, {
    timeZone: PLANNING_TIMEZONE,
    bufferMs: BUFFER_MS,
    minSlotMs: MIN_SLOT_MS,
  });
  if (freeSlots.length === 0) {
    await markNoPlan(supabase, assignment.id, "no-slots", false);
    console.log(
      `[schedule-task] ${assignment.id} — no free slots before hidden target`,
    );
    return;
  }

  // Step 4 — learning file.
  const learningFile = await loadLearningFile(supabase, course.id);

  // Step 5 — ask Sonnet for a plan.
  const plan = await generateChunkPlan(env, {
    course,
    assignment,
    topics,
    learningFile,
    freeSlots,
    hiddenTarget,
  });

  if (plan.insufficient_material || !plan.chunks || plan.chunks.length === 0) {
    await markNoPlan(supabase, assignment.id, "needs-material", true);
    const taskLogBase = env.TASK_LOG_BASE_URL.replace(/\/+$/, "");
    await sendTelegramAlert(
      env,
      `Handler couldn't build a study plan for ${course.course_code} — ${assignment.name ?? "(unnamed)"}. Upload relevant materials or have your friend enter them manually. ${taskLogBase}/?manual-material=${assignment.id}`,
    );
    console.log(
      `[schedule-task] ${assignment.id} — Sonnet returned no usable chunks (${plan.reasoning ?? "unspecified"})`,
    );
    return;
  }

  // Step 6 — validate.
  const validated = validateProposedChunks(
    plan.chunks,
    freeSlots,
    hiddenTarget,
    now,
  );
  if (validated.length === 0) {
    await markNoPlan(supabase, assignment.id, "needs-material", true);
    const taskLogBase = env.TASK_LOG_BASE_URL.replace(/\/+$/, "");
    await sendTelegramAlert(
      env,
      `Handler couldn't build a study plan for ${course.course_code} — ${assignment.name ?? "(unnamed)"}. Upload relevant materials or have your friend enter them manually. ${taskLogBase}/?manual-material=${assignment.id}`,
    );
    console.log(
      `[schedule-task] ${assignment.id} — no chunks passed validation`,
    );
    return;
  }

  // Step 7 — persist chunks and write calendar events.
  const written = await writeChunksAndEvents(
    env,
    supabase,
    course,
    assignment,
    validated,
  );
  if (written.calendarEventIds.length === 0) {
    // Every single calendar-event write failed. Leave the assignment in
    // needs-material so a later retry can try again.
    await markNoPlan(supabase, assignment.id, "needs-material", true);
    console.warn(
      `[schedule-task] ${assignment.id} — every calendar event write failed`,
    );
    return;
  }

  const { error: updErr } = await supabase
    .from("assignments")
    .update({
      status: "scheduled" satisfies AssignmentStatus,
      needs_manual_material_input: false,
      chunks_json: written.summary,
      calendar_event_ids: written.calendarEventIds,
    })
    .eq("id", assignment.id);
  if (updErr) {
    throw new Error(`update assignment ${assignment.id}: ${updErr.message}`);
  }
  await sendTelegramAlert(env, "New assignment detected and handled. Check your calendar.");
  console.log(
    `[schedule-task] ${assignment.id} scheduled with ${written.calendarEventIds.length} chunks`,
  );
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
      "id, course_id, canvas_assignment_id, name, description, real_deadline, buffer_days, study_materials_json, needs_manual_material_input, status, calendar_event_ids",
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
    .select("id, course_code, course_name, grading_weights_json")
    .eq("id", courseId)
    .maybeSingle();
  if (error) throw new Error(`load course ${courseId}: ${error.message}`);
  return (data as CourseRow | null) ?? null;
}

async function loadLearningFile(
  supabase: SupabaseClient,
  courseId: string,
): Promise<string> {
  const { data, error } = await supabase
    .from("learning_files")
    .select("content")
    .eq("course_id", courseId)
    .maybeSingle();
  if (error) {
    console.warn(`[schedule-task] load learning_file failed: ${error.message}`);
    return "";
  }
  return (data?.content as string | undefined) ?? "";
}

async function setStatus(
  supabase: SupabaseClient,
  assignmentId: string,
  status: AssignmentStatus,
): Promise<void> {
  const { error } = await supabase
    .from("assignments")
    .update({ status })
    .eq("id", assignmentId);
  if (error) throw new Error(`set status ${status}: ${error.message}`);
}

/**
 * Mark the assignment as unplannable. Writes no calendar events.
 * `needsMaterial=true` also flips `needs_manual_material_input` so the UI
 * / downstream jobs can request manual entry later.
 */
async function markNoPlan(
  supabase: SupabaseClient,
  assignmentId: string,
  status: AssignmentStatus,
  needsMaterial: boolean,
): Promise<void> {
  const patch: Record<string, unknown> = { status };
  if (needsMaterial) patch.needs_manual_material_input = true;
  const { error } = await supabase
    .from("assignments")
    .update(patch)
    .eq("id", assignmentId);
  if (error) throw new Error(`mark no-plan (${status}): ${error.message}`);
}

async function removeExistingChunks(
  env: Env,
  supabase: SupabaseClient,
  assignment: AssignmentRow,
): Promise<void> {
  const { data, error } = await supabase
    .from("chunks")
    .select("id, calendar_event_id, status")
    .eq("assignment_id", assignment.id);
  if (error) {
    console.warn(
      `[schedule-task] load existing chunks for re-plan failed: ${error.message}`,
    );
    return;
  }
  for (const row of (data ?? []) as Array<{
    id: string;
    calendar_event_id: string | null;
    status: string;
  }>) {
    if (row.status !== "upcoming") continue;
    if (row.calendar_event_id) {
      try {
        await deleteCalendarEvent(env, row.calendar_event_id);
      } catch (err) {
        console.warn(
          `[schedule-task] delete stale event ${row.calendar_event_id} failed:`,
          err instanceof Error ? err.message : err,
        );
      }
    }
    await supabase.from("chunks").delete().eq("id", row.id);
  }
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

async function classifyAssignment(
  env: Env,
  course: CourseRow,
  assignment: AssignmentRow,
): Promise<ClassificationResult> {
  const name = assignment.name ?? "(unknown name)";
  const description = stripForPrompt(assignment.description).slice(0, 4000);
  const weights = course.grading_weights_json
    ? JSON.stringify(course.grading_weights_json)
    : "unknown";

  const system =
    "You classify a university assignment as either exam or normal work. " +
    "An assignment is an EXAM when BOTH of these are true: " +
    "(1) its name or description semantically matches a test, midterm, term test, " +
    "quiz-worth-more-than-10%, final, or any test variant, AND " +
    "(2) the grading category it belongs to is worth MORE than 10% of the final grade. " +
    'Return ONLY a JSON object of the form ' +
    '{"looks_like_exam": boolean, "matched_category": string|null, ' +
    '"estimated_weight": number, "reasoning": string}. ' +
    '"estimated_weight" must be a fraction between 0 and 1 (e.g. 0.25 for 25%), ' +
    "drawn from the supplied grading weights by matching this assignment against " +
    "the most likely category. If grading weights are unknown, return 0 and " +
    '"looks_like_exam": false — we only mark something as an exam when confident.';

  const user = [
    `Course: ${course.course_code} — ${course.course_name}`,
    `Grading weights (JSON): ${weights}`,
    `Assignment name: ${name}`,
    `Assignment description (plain text, truncated):`,
    description || "(empty)",
  ].join("\n");

  try {
    const parsed = await callSonnetJson<Partial<ClassificationResult>>(env, {
      system,
      user,
      maxTokens: 512,
    });
    const weight = Number(parsed?.estimated_weight);
    return {
      looks_like_exam: parsed?.looks_like_exam === true,
      matched_category:
        typeof parsed?.matched_category === "string" ? parsed.matched_category : null,
      estimated_weight: Number.isFinite(weight) ? weight : 0,
      reasoning: typeof parsed?.reasoning === "string" ? parsed.reasoning : "",
    };
  } catch (err) {
    console.warn(
      `[schedule-task] classification failed for ${assignment.id}, defaulting to normal:`,
      err instanceof Error ? err.message : err,
    );
    // Fail closed: unknown → treat as normal (CLAUDE.md: "no mystery blocks
    // without confidence").
    return {
      looks_like_exam: false,
      matched_category: null,
      estimated_weight: 0,
      reasoning: "classification-failed",
    };
  }
}

// ---------------------------------------------------------------------------
// Calendar → busy intervals
// ---------------------------------------------------------------------------

function calendarEventsToBusy(
  events: CalendarEvent[],
  timeZone: string,
): Interval[] {
  const out: Interval[] = [];
  for (const e of events) {
    if (e.transparency === "transparent") continue;
    if (e.start?.dateTime && e.end?.dateTime) {
      const start = new Date(e.start.dateTime);
      const end = new Date(e.end.dateTime);
      if (!Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime()) && end > start) {
        out.push({ start, end });
      }
      continue;
    }
    // All-day events — start.date and end.date are YYYY-MM-DD, end is exclusive.
    if (e.start?.date && e.end?.date) {
      const s = parseYMD(e.start.date);
      const eEnd = parseYMD(e.end.date);
      if (!s || !eEnd) continue;
      out.push({
        start: zonedDate(s.y, s.m, s.d, 0, 0, timeZone),
        end: zonedDate(eEnd.y, eEnd.m, eEnd.d, 0, 0, timeZone),
      });
    }
  }
  return out;
}

function parseYMD(s: string): { y: number; m: number; d: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!match) return null;
  return { y: Number(match[1]), m: Number(match[2]), d: Number(match[3]) };
}

// ---------------------------------------------------------------------------
// Sonnet plan generation
// ---------------------------------------------------------------------------

interface PlanInput {
  course: CourseRow;
  assignment: AssignmentRow;
  topics: string[];
  learningFile: string;
  freeSlots: Interval[];
  hiddenTarget: Date;
}

const MAX_LEARNING_FILE_CHARS = 8000;
const MAX_DESCRIPTION_CHARS_FOR_PLAN = 2500;
const MAX_FREE_SLOTS_IN_PROMPT = 60;

async function generateChunkPlan(env: Env, input: PlanInput): Promise<SonnetPlanResult> {
  const weights = input.course.grading_weights_json
    ? JSON.stringify(input.course.grading_weights_json)
    : "unknown";
  const description = stripForPrompt(input.assignment.description).slice(
    0,
    MAX_DESCRIPTION_CHARS_FOR_PLAN,
  );
  // Hard cap the learning file — append-only history can grow unbounded.
  const learning =
    input.learningFile.length > MAX_LEARNING_FILE_CHARS
      ? input.learningFile.slice(-MAX_LEARNING_FILE_CHARS)
      : input.learningFile;

  const slots = input.freeSlots.slice(0, MAX_FREE_SLOTS_IN_PROMPT).map((s, i) => ({
    idx: i,
    start_utc: s.start.toISOString(),
    end_utc: s.end.toISOString(),
    duration_minutes: Math.floor((s.end.getTime() - s.start.getTime()) / 60000),
  }));

  const system =
    "You generate a chunked study plan for a single university assignment. " +
    "Output ONLY a JSON object of the form " +
    '{"chunks": [{"start_utc": ISO-8601 string, "end_utc": ISO-8601 string, "goal": string, "notes": string}], ' +
    '"insufficient_material": boolean, "reasoning": string}. ' +
    "Constraints:\n" +
    "- Every chunk must fall ENTIRELY inside one of the supplied free slots " +
    "(use the exact UTC bounds — do NOT extend a chunk past a free slot).\n" +
    "- Chunks must not overlap each other.\n" +
    "- All chunks collectively must finish strictly before the supplied hidden_target_utc.\n" +
    "- Prefer 60-120 minute chunks. Never shorter than 30 minutes.\n" +
    "- Each chunk's goal must be concrete enough to act on " +
    "(e.g. 'Ex. Pack 2 Q4–Q6, contradiction proofs'), drawn from the supplied topics.\n" +
    "- Use the course grading weight to scale total effort — a 40% item needs " +
    "substantially more time than a 5% item.\n" +
    "- Use the learning_file history to estimate how long each topic takes for " +
    "this student and to pace future chunks.\n" +
    'If the topics list is empty or you cannot build a meaningful plan from them, ' +
    'return {"chunks": [], "insufficient_material": true, "reasoning": "..."} ' +
    "and do NOT guess.";

  const user = JSON.stringify(
    {
      course: {
        code: input.course.course_code,
        name: input.course.course_name,
        grading_weights: weights,
      },
      assignment: {
        name: input.assignment.name ?? "(unknown)",
        description,
      },
      topics: input.topics,
      learning_file: learning,
      hidden_target_utc: input.hiddenTarget.toISOString(),
      timezone: PLANNING_TIMEZONE,
      free_slots: slots,
    },
    null,
    2,
  );

  try {
    const parsed = await callSonnetJson<SonnetPlanResult>(env, {
      system,
      user,
      maxTokens: 2048,
    });
    return parsed ?? {};
  } catch (err) {
    console.warn(
      `[schedule-task] Sonnet plan generation failed for ${input.assignment.id}:`,
      err instanceof Error ? err.message : err,
    );
    return { insufficient_material: true, reasoning: "sonnet-error" };
  }
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

function validateProposedChunks(
  proposals: SonnetChunkProposal[],
  freeSlots: Interval[],
  hiddenTarget: Date,
  now: Date,
): ValidatedChunk[] {
  const accepted: ValidatedChunk[] = [];
  for (const p of proposals) {
    const start = new Date(p.start_utc);
    const end = new Date(p.end_utc);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) continue;
    if (end.getTime() <= start.getTime()) continue;
    if (start.getTime() < now.getTime()) continue;
    if (end.getTime() > hiddenTarget.getTime()) continue;
    if (end.getTime() - start.getTime() < MIN_SLOT_MS) continue;
    if (!fitsInsideSomeSlot(start, end, freeSlots)) continue;
    if (overlapsAccepted(start, end, accepted)) continue;
    const goal = typeof p.goal === "string" ? p.goal.trim() : "";
    if (!goal) continue;
    accepted.push({
      start,
      end,
      goal,
      notes: typeof p.notes === "string" ? p.notes : "",
    });
  }
  accepted.sort((a, b) => a.start.getTime() - b.start.getTime());
  return accepted;
}

function fitsInsideSomeSlot(start: Date, end: Date, slots: Interval[]): boolean {
  for (const s of slots) {
    if (start.getTime() >= s.start.getTime() && end.getTime() <= s.end.getTime()) {
      return true;
    }
  }
  return false;
}

function overlapsAccepted(
  start: Date,
  end: Date,
  accepted: ValidatedChunk[],
): boolean {
  for (const a of accepted) {
    if (start.getTime() < a.end.getTime() && end.getTime() > a.start.getTime()) {
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Persistence + Google Calendar writes
// ---------------------------------------------------------------------------

interface WrittenPlan {
  calendarEventIds: string[];
  summary: Array<{
    chunk_id: string;
    start_utc: string;
    end_utc: string;
    goal: string;
  }>;
}

async function writeChunksAndEvents(
  env: Env,
  supabase: SupabaseClient,
  course: CourseRow,
  assignment: AssignmentRow,
  chunks: ValidatedChunk[],
): Promise<WrittenPlan> {
  const taskLogBase = env.TASK_LOG_BASE_URL.replace(/\/+$/, "");
  const calendarEventIds: string[] = [];
  const summary: WrittenPlan["summary"] = [];

  for (const chunk of chunks) {
    // 1. Insert the chunk row so we have a UUID for the deep link.
    const { data: chunkRow, error: insErr } = await supabase
      .from("chunks")
      .insert({
        assignment_id: assignment.id,
        scheduled_start: chunk.start.toISOString(),
        scheduled_end: chunk.end.toISOString(),
        status: "upcoming",
      })
      .select("id")
      .single();
    if (insErr || !chunkRow) {
      console.error(
        `[schedule-task] insert chunk failed:`,
        insErr?.message ?? "(no row)",
      );
      continue;
    }
    const chunkId = chunkRow.id as string;
    const deepLink = `${taskLogBase}/tasks/${chunkId}`;

    // 2. Write the Google Calendar event.
    const title = buildChunkTitle(course, chunk);
    const description = [
      chunk.goal,
      chunk.notes ? `\n${chunk.notes}` : "",
      `\n\nTask log: ${deepLink}`,
    ]
      .join("")
      .trim();

    let eventId: string | null = null;
    try {
      const event = await createCalendarEvent(env, {
        summary: title,
        description,
        start: {
          dateTime: chunk.start.toISOString(),
          timeZone: PLANNING_TIMEZONE,
        },
        end: {
          dateTime: chunk.end.toISOString(),
          timeZone: PLANNING_TIMEZONE,
        },
      });
      eventId = event.id;
    } catch (err) {
      console.error(
        `[schedule-task] createCalendarEvent failed for chunk ${chunkId}:`,
        err instanceof Error ? err.message : err,
      );
    }

    if (!eventId) {
      // Roll back the chunk row — we don't want an orphan chunk with no
      // calendar event.
      await supabase.from("chunks").delete().eq("id", chunkId);
      continue;
    }

    // 3. Patch the chunk row with the calendar event id.
    const { error: updErr } = await supabase
      .from("chunks")
      .update({ calendar_event_id: eventId })
      .eq("id", chunkId);
    if (updErr) {
      console.warn(
        `[schedule-task] patch chunk ${chunkId} with event id failed:`,
        updErr.message,
      );
    }

    calendarEventIds.push(eventId);
    summary.push({
      chunk_id: chunkId,
      start_utc: chunk.start.toISOString(),
      end_utc: chunk.end.toISOString(),
      goal: chunk.goal,
    });
  }

  return { calendarEventIds, summary };
}

function buildChunkTitle(course: CourseRow, chunk: ValidatedChunk): string {
  // Employer-style: [H] ASSIGNED: <COURSE_CODE> — <goal>
  const code = course.course_code?.trim() || course.course_name?.trim() || "COURSE";
  return `[H] ASSIGNED: ${code} — ${chunk.goal}`;
}

// ---------------------------------------------------------------------------
// Misc helpers
// ---------------------------------------------------------------------------

function stripForPrompt(html: string | null): string {
  if (!html) return "";
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}
