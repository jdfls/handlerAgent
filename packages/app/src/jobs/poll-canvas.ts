import { Worker } from "bullmq";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createSupabase, decrypt, encrypt, type Env } from "@handler/shared";
import { CanvasClient, type CanvasAssignment, type CanvasCourse } from "../canvas.js";
import { pickBufferDays } from "../buffer-weights.js";
import { logJob } from "../jobs-log.js";
import {
  QUEUE_POLL_CANVAS,
  getRedis,
  getIngestCourseQueue,
  getScheduleTaskQueue,
  STANDARD_JOB_OPTS,
} from "../queues.js";

// ---------------------------------------------------------------------------
// poll-canvas — runs every 4 hours.
//
// 1. Fetch all enrolled (active) courses from Canvas.
// 2. For every Canvas course not yet in `courses`, insert a minimal row and
//    enqueue ingest-course. That job will fill in syllabus / grading weights
//    and process every assignment.
// 3. For every existing course, list its assignments and diff against
//    `assignments`:
//      - new      → insert row with encrypted deadline + weighted buffer,
//                   enqueue schedule-task { reason: 'new' }
//      - updated  → update deadline + buffer, enqueue schedule-task
//                   { reason: 'deadline-updated' }
// 4. Log the run.
//
// Deliberately does NOT ingest new courses inline — that's ingest-course's
// responsibility. Deliberately does NOT run study-material extraction — that
// happens in ingest-course for every assignment.
// ---------------------------------------------------------------------------

const CURRENT_SEMESTER = currentSemester(new Date());

type CourseRow = {
  id: string;
  canvas_course_id: number;
  status: string;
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
    .select("id, canvas_course_id, status");
  if (coursesErr) throw new Error(`load courses failed: ${coursesErr.message}`);
  const existingCourses = new Map<number, CourseRow>();
  for (const c of (existingCoursesData ?? []) as CourseRow[]) {
    existingCourses.set(c.canvas_course_id, c);
  }

  // Pass 1: create new course rows, enqueue ingest-course.
  for (const course of enrolled) {
    if (existingCourses.has(course.id)) continue;
    const insertedId = await insertMinimalCourseRow(supabase, course);
    if (!insertedId) continue;
    await getIngestCourseQueue(env).add(
      "ingest",
      { courseId: insertedId, canvasCourseId: course.id },
      STANDARD_JOB_OPTS,
    );
    console.log(`[poll-canvas] new course detected: ${course.course_code} (${course.id})`);
    existingCourses.set(course.id, {
      id: insertedId,
      canvas_course_id: course.id,
      status: "active",
    });
  }

  // Pass 2: for every known, still-active course, diff assignments.
  for (const course of enrolled) {
    const row = existingCourses.get(course.id);
    if (!row || row.status !== "active") continue;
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

  for (const a of assignments) {
    if (!a.due_at) continue; // no deadline → nothing to schedule yet
    const existing = existingByCanvasId.get(a.id);
    if (!existing) {
      const assignmentId = await insertAssignmentRow(supabase, courseRow.id, a);
      if (!assignmentId) continue;
      await getScheduleTaskQueue(env).add(
        "schedule",
        { assignmentId, reason: "new" },
        STANDARD_JOB_OPTS,
      );
      console.log(`[poll-canvas] new assignment: ${a.name} (canvas id ${a.id})`);
      continue;
    }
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
  }
}

async function insertAssignmentRow(
  supabase: SupabaseClient,
  courseId: string,
  a: CanvasAssignment,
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
      status: "pending",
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
