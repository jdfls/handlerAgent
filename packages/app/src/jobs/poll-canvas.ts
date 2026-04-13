import { Worker } from "bullmq";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createSupabase, decrypt, encrypt, type Env } from "@handler/shared";
import { CanvasClient, type CanvasAssignment, type CanvasCourse } from "../canvas.js";
import { pickBufferDays } from "../buffer-weights.js";
import { logJob } from "../jobs-log.js";
import {
  QUEUE_POLL_CANVAS,
  getRedis,
  getScheduleTaskQueue,
  STANDARD_JOB_OPTS,
} from "../queues.js";

// ---------------------------------------------------------------------------
// poll-canvas — runs every 4 hours.
//
// 1. Fetch all enrolled (active) courses from Canvas.
// 2. For every Canvas course not yet in `courses`, insert a minimal row with
//    tracking_enabled = false (the default). No ingest-course job is fired.
//    The user must visit /admin/courses and explicitly enable a course before
//    Handler processes it. This prevents runaway API costs from courses the
//    user doesn't want tracked.
// 3. For every existing course where tracking_enabled = true, diff assignments:
//      - new      → insert row with encrypted deadline + weighted buffer,
//                   enqueue schedule-task { reason: 'new' }
//      - updated  → update deadline + buffer, enqueue schedule-task
//                   { reason: 'deadline-updated' }
// 4. Log the run.
// ---------------------------------------------------------------------------

const CURRENT_SEMESTER = currentSemester(new Date());

type CourseRow = {
  id: string;
  canvas_course_id: number;
  status: string;
  tracking_enabled: boolean;
};

type AssignmentRow = {
  id: string;
  canvas_assignment_id: number;
  real_deadline: string; // encrypted
  buffer_days: number;
};

export function startPollCanvasWorker(env: Env): Worker {
  const worker = new Worker(
    QUEUE_POLL_CANVAS,
    async () => {
      const supabase = createSupabase();
      await logJob(supabase, QUEUE_POLL_CANVAS, "started");
      try {
        await runPollCanvas(env, supabase);
        await logJob(supabase, QUEUE_POLL_CANVAS, "success");
      } catch (err) {
        await logJob(supabase, QUEUE_POLL_CANVAS, "failure", err);
        throw err;
      }
    },
    { connection: getRedis(env), concurrency: 1 },
  );
  worker.on("failed", (job, err) => {
    console.error(`[poll-canvas] job ${job?.id} failed:`, err.message);
  });
  return worker;
}

export async function runPollCanvas(env: Env, supabase: SupabaseClient): Promise<void> {
  const canvas = new CanvasClient(env);
  const enrolled = await canvas.listActiveCourses();

  // Load existing course rows keyed by canvas id.
  const { data: existingCoursesData, error: coursesErr } = await supabase
    .from("courses")
    .select("id, canvas_course_id, status, tracking_enabled");
  if (coursesErr) throw new Error(`load courses failed: ${coursesErr.message}`);
  const existingCourses = new Map<number, CourseRow>();
  for (const c of (existingCoursesData ?? []) as CourseRow[]) {
    existingCourses.set(c.canvas_course_id, c);
  }

  // Pass 1: create new course rows (tracking_enabled defaults to false).
  // Never enqueue ingest-course automatically — the user must explicitly
  // enable tracking via /admin/courses before any processing happens.
  for (const course of enrolled) {
    if (existingCourses.has(course.id)) continue;
    const insertedId = await insertMinimalCourseRow(supabase, course);
    if (!insertedId) continue;
    console.log(
      `[poll-canvas] new course detected (tracking disabled): ${course.course_code} (${course.id})`,
    );
    existingCourses.set(course.id, {
      id: insertedId,
      canvas_course_id: course.id,
      status: "active",
      tracking_enabled: false,
    });
  }

  // Pass 2: for every known, still-active, tracking-enabled course, diff
  // assignments. Courses with tracking_enabled = false are stored but never
  // processed — they produce no API calls, no schedule-task jobs, nothing.
  for (const course of enrolled) {
    const row = existingCourses.get(course.id);
    if (!row || row.status !== "active") continue;
    if (!row.tracking_enabled) continue;
    try {
      await diffAssignmentsForCourse(env, supabase, canvas, row);
    } catch (err) {
      console.error(
        `[poll-canvas] assignment diff failed for course ${course.course_code}:`,
        err instanceof Error ? err.message : err,
      );
      // Don't throw — one failing course shouldn't break the whole poll.
    }
  }
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

async function insertMinimalCourseRow(
  supabase: SupabaseClient,
  course: CanvasCourse,
): Promise<string | null> {
  const { data, error } = await supabase
    .from("courses")
    .insert({
      canvas_course_id: course.id,
      course_code: course.course_code || course.name || `canvas-${course.id}`,
      course_name: course.name || course.course_code || `canvas-${course.id}`,
      semester: course.term?.name ?? CURRENT_SEMESTER,
      status: "active",
    })
    .select("id")
    .single();
  if (error) {
    // Duplicate — someone else may have raced us. Look it up instead.
    if (error.code === "23505") {
      const { data: existing } = await supabase
        .from("courses")
        .select("id")
        .eq("canvas_course_id", course.id)
        .single();
      return existing?.id ?? null;
    }
    console.error(`[poll-canvas] insert course ${course.id} failed:`, error.message);
    return null;
  }
  return data?.id ?? null;
}

async function diffAssignmentsForCourse(
  env: Env,
  supabase: SupabaseClient,
  canvas: CanvasClient,
  courseRow: CourseRow,
): Promise<void> {
  const assignments = await canvas.listAssignments(courseRow.canvas_course_id);

  const { data: existingRows, error } = await supabase
    .from("assignments")
    .select("id, canvas_assignment_id, real_deadline, buffer_days")
    .eq("course_id", courseRow.id);
  if (error) throw new Error(`load assignments failed: ${error.message}`);

  const existingByCanvasId = new Map<number, AssignmentRow>();
  for (const row of (existingRows ?? []) as AssignmentRow[]) {
    existingByCanvasId.set(row.canvas_assignment_id, row);
  }

  const now = new Date();

  for (const a of assignments) {
    if (!a.due_at) continue; // no deadline → nothing to schedule yet

    // Already in DB — skip entirely regardless of status. This prevents
    // re-enqueuing schedule-task for assignments that were previously
    // processed (including ones recorded as skipped_past_due).
    const existing = existingByCanvasId.get(a.id);
    if (existing) {
      // Updated deadline?
      const existingDeadline = safeDecrypt(existing.real_deadline);
      if (existingDeadline !== a.due_at) {
        const bufferDays = await pickBufferDays(supabase);
        const { error: updErr } = await supabase
          .from("assignments")
          .update({
            real_deadline: encrypt(a.due_at),
            buffer_days: bufferDays,
            name: a.name ?? null,
            description: a.description ?? null,
          })
          .eq("id", existing.id);
        if (updErr) {
          console.error(`[poll-canvas] update assignment ${existing.id} failed:`, updErr.message);
          continue;
        }
        await getScheduleTaskQueue(env).add(
          "schedule",
          { assignmentId: existing.id, reason: "deadline-updated" },
          STANDARD_JOB_OPTS,
        );
        console.log(`[poll-canvas] updated deadline: ${a.name} (${existing.id})`);
      }
      continue;
    }

    // New assignment — not yet in DB.
    if (new Date(a.due_at) <= now) {
      // Past-due: record it so it's never re-detected, but don't plan or call
      // Sonnet — there's nothing to schedule against a deadline already passed.
      const assignmentId = await insertAssignmentRow(supabase, courseRow.id, a, "skipped_past_due");
      if (assignmentId) {
        console.log(`[poll-canvas] skipped past-due assignment: ${a.name} (canvas id ${a.id})`);
      }
      continue;
    }

    const assignmentId = await insertAssignmentRow(supabase, courseRow.id, a);
    if (!assignmentId) continue;
    await getScheduleTaskQueue(env).add(
      "schedule",
      { assignmentId, reason: "new" },
      STANDARD_JOB_OPTS,
    );
    console.log(`[poll-canvas] new assignment: ${a.name} (canvas id ${a.id})`);
  }
}

async function insertAssignmentRow(
  supabase: SupabaseClient,
  courseId: string,
  a: CanvasAssignment,
  status: string = "pending",
): Promise<string | null> {
  if (!a.due_at) return null;
  const bufferDays = await pickBufferDays(supabase);
  const { data, error } = await supabase
    .from("assignments")
    .insert({
      course_id: courseId,
      canvas_assignment_id: a.id,
      name: a.name ?? null,
      description: a.description ?? null,
      real_deadline: encrypt(a.due_at),
      buffer_days: bufferDays,
      status,
    })
    .select("id")
    .single();
  if (error) {
    if (error.code === "23505") {
      const { data: existing } = await supabase
        .from("assignments")
        .select("id")
        .eq("canvas_assignment_id", a.id)
        .single();
      return existing?.id ?? null;
    }
    console.error(`[poll-canvas] insert assignment ${a.id} failed:`, error.message);
    return null;
  }
  return data?.id ?? null;
}

function safeDecrypt(ciphertext: string): string | null {
  try {
    return decrypt(ciphertext);
  } catch {
    return null;
  }
}

function currentSemester(now: Date): string {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth() + 1;
  if (month >= 1 && month <= 4) return `Winter ${year}`;
  if (month >= 5 && month <= 8) return `Summer ${year}`;
  return `Fall ${year}`;
}
