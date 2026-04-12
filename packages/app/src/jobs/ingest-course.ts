import { Worker } from "bullmq";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createSupabase, encrypt, type Env } from "@handler/shared";
import { callSonnetJson } from "../anthropic.js";
import {
  CanvasClient,
  type CanvasAssignment,
  type CanvasCourse,
  type CanvasFile,
  type CanvasModule,
} from "../canvas.js";
import { pickBufferDays } from "../buffer-weights.js";
import { extractHtml } from "../html.js";
import { extractPdfText } from "../pdf.js";
import { logJob } from "../jobs-log.js";
import { sendTelegramAlert } from "../telegram.js";
import {
  QUEUE_INGEST_COURSE,
  getRedis,
  type IngestCourseJobData,
} from "../queues.js";
import { extractStudyMaterialsForAssignment, type CourseLite } from "../study-materials.js";

// ---------------------------------------------------------------------------
// ingest-course — triggered by poll-canvas when a new course is detected.
//
// 1. Fetch course with syllabus_body included.
// 2. Fetch course front page (homepage) HTML (best effort).
// 3. Find any PDF attachments linked from the syllabus / homepage and
//    download+parse them via the Canvas token.
// 4. Pass the combined text to Sonnet → extract
//    { key_dates, grading_weights, policies, syllabus_summary }.
// 5. Update the courses row with the structured output.
// 6. Pull every assignment for the course, upsert it into `assignments`, and
//    run per-assignment study-material extraction. When nothing usable comes
//    out, flag needs_manual_material_input = true.
// ---------------------------------------------------------------------------

const MAX_TEXT_TO_SONNET = 18_000;
const MAX_SYLLABUS_PDFS = 3;

export interface ExtractedCourseContext {
  syllabus_summary?: string;
  grading_weights?: Record<string, unknown>;
  key_dates?: Array<{ label: string; date: string }>;
  policies?: string[];
}

export function startIngestCourseWorker(env: Env): Worker<IngestCourseJobData> {
  const worker = new Worker<IngestCourseJobData>(
    QUEUE_INGEST_COURSE,
    async (job) => {
      const supabase = createSupabase();
      await logJob(supabase, QUEUE_INGEST_COURSE, "started");
      try {
        await runIngestCourse(env, supabase, job.data);
        await logJob(supabase, QUEUE_INGEST_COURSE, "success");
      } catch (err) {
        await logJob(supabase, QUEUE_INGEST_COURSE, "failure", err);
        throw err;
      }
    },
    { connection: getRedis(env), concurrency: 1 },
  );
  worker.on("failed", (job, err) => {
    console.error(`[ingest-course] job ${job?.id} failed:`, err.message);
  });
  return worker;
}

export async function runIngestCourse(
  env: Env,
  supabase: SupabaseClient,
  data: IngestCourseJobData,
): Promise<void> {
  const canvas = new CanvasClient(env);

  // Step 1 — course + syllabus_body.
  const course = await canvas.getCourseWithSyllabus(data.canvasCourseId);

  // Step 2 — front page (optional).
  const frontPage = await canvas.getCourseFrontPage(data.canvasCourseId).catch((err) => {
    console.warn(
      `[ingest-course] front_page fetch failed for ${course.course_code}:`,
      err instanceof Error ? err.message : err,
    );
    return null;
  });

  const syllabus = extractHtml(course.syllabus_body);
  const homepage = extractHtml(frontPage?.body);

  // Step 3 — syllabus PDFs.
  const syllabusPdfs: Array<{ url: string; text: string }> = [];
  const candidateLinks = [...syllabus.links, ...homepage.links];
  const seen = new Set<string>();
  for (const href of candidateLinks) {
    if (syllabusPdfs.length >= MAX_SYLLABUS_PDFS) break;
    const abs = absoluteUrl(href);
    if (!abs || seen.has(abs)) continue;
    seen.add(abs);
    if (!abs.toLowerCase().endsWith(".pdf") && !/\/files\/\d+/.test(abs)) continue;
    try {
      const { body, contentType } = canvas.isCanvasUrl(abs)
        ? await canvas.downloadBinary(abs)
        : await fetchPublicBinary(abs);
      if (!contentType.includes("pdf") && !abs.toLowerCase().endsWith(".pdf")) continue;
      const text = await extractPdfText(body);
      if (text) syllabusPdfs.push({ url: abs, text });
    } catch (err) {
      console.warn(
        `[ingest-course] syllabus PDF fetch failed ${abs}:`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  // Step 4 — Sonnet extraction.
  const extractionInput = [
    `Course: ${course.course_code} — ${course.name}`,
    "",
    "Syllabus HTML (plain text):",
    syllabus.text || "(empty)",
    "",
    "Course homepage (plain text):",
    homepage.text || "(empty)",
    "",
    ...syllabusPdfs.map(
      (p, i) => `--- Syllabus PDF ${i + 1} (${p.url}) ---\n${p.text.slice(0, 6000)}`,
    ),
  ]
    .join("\n")
    .slice(0, MAX_TEXT_TO_SONNET);

  const extracted = await extractCourseContext(env, extractionInput);

  // Check whether Sonnet found a final exam date. If not, alert via Telegram
  // so the user's friend can enter it manually.
  const hasFinalExam = (extracted.key_dates ?? []).some((d) =>
    /final/i.test(d.label) && /exam|examination|assessment/i.test(d.label),
  );
  if (!hasFinalExam) {
    const taskLogBase = env.TASK_LOG_BASE_URL.replace(/\/+$/, "");
    await sendTelegramAlert(
      env,
      `Handler couldn't find a final exam date for ${course.course_code || course.name}. Have your friend enter it manually. ${taskLogBase}/?manual-exam=${data.courseId}`,
    );
  }

  // Step 5 — persist on the course row.
  const combinedText = [
    syllabus.text,
    homepage.text,
    ...syllabusPdfs.map((p) => p.text),
  ]
    .filter(Boolean)
    .join("\n\n");

  const { error: updErr } = await supabase
    .from("courses")
    .update({
      course_code: course.course_code || undefined,
      course_name: course.name || undefined,
      syllabus_content: combinedText || null,
      grading_weights_json: extracted.grading_weights ?? null,
      key_dates_json: extracted.key_dates ?? null,
    })
    .eq("id", data.courseId);
  if (updErr) {
    throw new Error(`update course ${data.courseId} failed: ${updErr.message}`);
  }

  // Ensure learning_files has a row for this course (append-only, starts empty).
  await supabase
    .from("learning_files")
    .upsert({ course_id: data.courseId, content: "" }, { onConflict: "course_id" });

  // Step 6 — every assignment.
  const assignments = await canvas.listAssignments(data.canvasCourseId);
  // Pre-fetch files + modules once so per-assignment extraction can reuse them.
  const [files, modules] = await Promise.all([
    canvas.listCourseFiles(data.canvasCourseId).catch((err) => {
      console.warn("[ingest-course] files listing failed:", err instanceof Error ? err.message : err);
      return [] as CanvasFile[];
    }),
    canvas.listCourseModules(data.canvasCourseId).catch((err) => {
      console.warn("[ingest-course] modules listing failed:", err instanceof Error ? err.message : err);
      return [] as CanvasModule[];
    }),
  ]);

  const courseLite: CourseLite = {
    course_code: course.course_code,
    course_name: course.name,
    grading_weights_json: extracted.grading_weights ?? null,
  };

  for (const assignment of assignments) {
    try {
      await upsertAssignmentWithMaterials(
        env,
        supabase,
        canvas,
        data,
        courseLite,
        assignment,
        files,
        modules,
      );
    } catch (err) {
      console.error(
        `[ingest-course] assignment ${assignment.name} failed:`,
        err instanceof Error ? err.message : err,
      );
      // Don't throw — one bad assignment shouldn't fail the whole course.
    }
  }

  console.log(`[ingest-course] done: ${course.course_code} (${assignments.length} assignments)`);
}

// ---------------------------------------------------------------------------
// Sonnet: course-level extraction
// ---------------------------------------------------------------------------
async function extractCourseContext(
  env: Env,
  inputText: string,
): Promise<ExtractedCourseContext> {
  if (!inputText.trim()) return {};
  const system =
    "You extract structured course context from a university syllabus and homepage. " +
    "Return ONLY a JSON object with keys: syllabus_summary (string), grading_weights " +
    '(object mapping category name to fractional weight summing to ~1.0), key_dates ' +
    '(array of {label, date} with ISO dates), policies (array of short strings). ' +
    "Unknown fields → omit or empty. No prose, no markdown fences.";
  try {
    const parsed = await callSonnetJson<ExtractedCourseContext>(env, {
      system,
      user: inputText,
      maxTokens: 2048,
    });
    return parsed ?? {};
  } catch (err) {
    console.warn(
      "[ingest-course] Sonnet course extraction failed:",
      err instanceof Error ? err.message : err,
    );
    return {};
  }
}

// ---------------------------------------------------------------------------
// Per-assignment upsert + materials extraction
// ---------------------------------------------------------------------------
async function upsertAssignmentWithMaterials(
  env: Env,
  supabase: SupabaseClient,
  canvas: CanvasClient,
  data: IngestCourseJobData,
  course: CourseLite,
  assignment: CanvasAssignment,
  files: CanvasFile[],
  modules: CanvasModule[],
): Promise<void> {
  if (!assignment.due_at) {
    // No deadline → we can't schedule anything; skip entirely.
    return;
  }

  // Look up existing row.
  const { data: existing, error: lookupErr } = await supabase
    .from("assignments")
    .select("id")
    .eq("canvas_assignment_id", assignment.id)
    .maybeSingle();
  if (lookupErr) throw new Error(`lookup assignment ${assignment.id}: ${lookupErr.message}`);

  let assignmentId: string | null = existing?.id ?? null;

  if (!assignmentId) {
    const bufferDays = await pickBufferDays(supabase);
    const { data: inserted, error: insErr } = await supabase
      .from("assignments")
      .insert({
        course_id: data.courseId,
        canvas_assignment_id: assignment.id,
        name: assignment.name ?? null,
        description: assignment.description ?? null,
        real_deadline: encrypt(assignment.due_at),
        buffer_days: bufferDays,
        status: "pending",
      })
      .select("id")
      .single();
    if (insErr) {
      if (insErr.code === "23505") {
        const { data: race } = await supabase
          .from("assignments")
          .select("id")
          .eq("canvas_assignment_id", assignment.id)
          .single();
        assignmentId = race?.id ?? null;
      } else {
        throw new Error(`insert assignment ${assignment.id}: ${insErr.message}`);
      }
    } else {
      assignmentId = inserted?.id ?? null;
    }
  }

  if (!assignmentId) return;

  // Run study-material extraction for this assignment.
  const result = await extractStudyMaterialsForAssignment(
    env,
    canvas,
    data.canvasCourseId,
    course,
    assignment,
    files,
    modules,
  );

  const { error: upErr } = await supabase
    .from("assignments")
    .update({
      name: assignment.name ?? null,
      description: assignment.description ?? null,
      study_materials_json: result.materials ?? null,
      needs_manual_material_input: result.needsManualInput,
    })
    .eq("id", assignmentId);
  if (upErr) {
    throw new Error(`update assignment ${assignmentId} materials: ${upErr.message}`);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function absoluteUrl(href: string): string | null {
  try {
    const u = new URL(href);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.toString();
  } catch {
    return null;
  }
}

async function fetchPublicBinary(url: string): Promise<{ body: Buffer; contentType: string }> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`public GET ${url} failed: ${res.status} ${res.statusText}`);
  const contentType = res.headers.get("content-type") ?? "application/octet-stream";
  const body = Buffer.from(await res.arrayBuffer());
  return { body, contentType };
}

// CanvasCourse imported for type narrowing only.
export type { CanvasCourse };
