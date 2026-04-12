import { Router, type Request, type Response } from "express";
import { createSupabase, encrypt, type Env } from "@handler/shared";
import {
  hashPassword,
  verifyPassword,
  createSession,
  destroySession,
  getSessionToken,
  setSessionCookie,
  clearSessionCookie,
  getPasswordHash,
  setPasswordHash,
  isAuthenticated,
  requireAuth,
} from "./auth.js";
import { loadTaskLogData } from "./data.js";
import { renderSetPasswordPage, renderLoginPage, renderDashboard } from "./views.js";
import { pickBufferDays } from "../buffer-weights.js";
import {
  STANDARD_JOB_OPTS,
  getScheduleExamQueue,
  getScheduleTaskQueue,
} from "../queues.js";

// ---------------------------------------------------------------------------
// Task log router. Mounted at "/" in the main Express app.
// ---------------------------------------------------------------------------

export function createTaskLogRouter(env: Env): Router {
  const router = Router();

  // -----------------------------------------------------------------------
  // GET / — main page: set-password, login, or dashboard.
  // -----------------------------------------------------------------------
  router.get("/", (req, res) => {
    void handleIndex(req, res);
  });

  // -----------------------------------------------------------------------
  // Auth routes (no session required).
  // -----------------------------------------------------------------------
  router.post("/auth/set-password", (req, res) => {
    void handleSetPassword(req, res);
  });

  router.post("/auth/login", (req, res) => {
    void handleLogin(req, res);
  });

  router.post("/auth/logout", (req, res) => {
    void handleLogout(req, res);
  });

  // -----------------------------------------------------------------------
  // API routes (session required).
  // -----------------------------------------------------------------------
  router.get("/api/task-log", requireAuth, (req, res) => {
    void handleTaskLogApi(res);
  });

  router.post("/api/manual/exam", requireAuth, (req, res) => {
    void handleManualExam(env, req, res);
  });

  router.post("/api/manual/material", requireAuth, (req, res) => {
    void handleManualMaterial(env, req, res);
  });

  return router;
}

// ---------------------------------------------------------------------------
// Route handlers
// ---------------------------------------------------------------------------

async function handleIndex(req: Request, res: Response): Promise<void> {
  try {
    if (isAuthenticated(req)) {
      const data = await loadTaskLogData();
      res.type("html").send(renderDashboard(data));
      return;
    }

    const hash = await getPasswordHash();
    if (!hash) {
      res.type("html").send(renderSetPasswordPage());
    } else {
      res.type("html").send(renderLoginPage());
    }
  } catch (err) {
    console.error("[task-log] handleIndex error:", err);
    res.status(500).type("text/plain").send("Internal server error");
  }
}

async function handleSetPassword(req: Request, res: Response): Promise<void> {
  try {
    const { password } = (req.body ?? {}) as { password?: string };
    if (!password || typeof password !== "string" || password.length < 4) {
      res
        .status(400)
        .json({ ok: false, error: "Password must be at least 4 characters" });
      return;
    }

    // Only allow setting if no password exists yet.
    const existing = await getPasswordHash();
    if (existing) {
      res.status(400).json({ ok: false, error: "Password already set" });
      return;
    }

    const hash = hashPassword(password);
    await setPasswordHash(hash);

    const token = createSession();
    setSessionCookie(res, token);
    res.json({ ok: true });
  } catch (err) {
    console.error("[task-log] set-password error:", err);
    res.status(500).json({ ok: false, error: "Internal server error" });
  }
}

async function handleLogin(req: Request, res: Response): Promise<void> {
  try {
    const { password } = (req.body ?? {}) as { password?: string };
    if (!password || typeof password !== "string") {
      res.status(400).json({ ok: false, error: "Password is required" });
      return;
    }

    const hash = await getPasswordHash();
    if (!hash) {
      res.status(400).json({ ok: false, error: "No password set" });
      return;
    }

    if (!verifyPassword(password, hash)) {
      res.status(401).json({ ok: false, error: "Incorrect password" });
      return;
    }

    const token = createSession();
    setSessionCookie(res, token);
    res.json({ ok: true });
  } catch (err) {
    console.error("[task-log] login error:", err);
    res.status(500).json({ ok: false, error: "Internal server error" });
  }
}

function handleLogout(req: Request, res: Response): void {
  const token = getSessionToken(req);
  if (token) destroySession(token);
  clearSessionCookie(res);
  res.json({ ok: true });
}

async function handleTaskLogApi(res: Response): Promise<void> {
  try {
    const data = await loadTaskLogData();
    res.json({ ok: true, data });
  } catch (err) {
    console.error("[task-log] api error:", err);
    res.status(500).json({ ok: false, error: "Internal server error" });
  }
}

// ---------------------------------------------------------------------------
// Manual exam entry
// ---------------------------------------------------------------------------

interface ExamInput {
  courseId?: string;
  date?: string; // YYYY-MM-DD
  time?: string; // HH:MM
  durationMinutes?: number;
  location?: string;
}

async function handleManualExam(
  env: Env,
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const input = (req.body ?? {}) as ExamInput;

    if (!input.courseId || !input.date || !input.time) {
      res
        .status(400)
        .json({ ok: false, error: "Course, date, and time are required" });
      return;
    }

    // Validate date/time.
    const examDateTime = new Date(`${input.date}T${input.time}:00`);
    if (Number.isNaN(examDateTime.getTime())) {
      res.status(400).json({ ok: false, error: "Invalid date/time" });
      return;
    }

    const duration = input.durationMinutes ?? 120;
    if (duration < 30 || duration > 480) {
      res
        .status(400)
        .json({ ok: false, error: "Duration must be between 30 and 480 minutes" });
      return;
    }

    const supabase = createSupabase();

    // Verify the course exists.
    const { data: course, error: courseErr } = await supabase
      .from("courses")
      .select("id, course_code")
      .eq("id", input.courseId)
      .maybeSingle();
    if (courseErr || !course) {
      res.status(400).json({ ok: false, error: "Course not found" });
      return;
    }

    // Generate a unique negative canvas_assignment_id for manual entries.
    const manualId = -Math.abs(Date.now() + Math.floor(Math.random() * 10000));

    const bufferDays = await pickBufferDays(supabase);
    const encryptedDeadline = encrypt(examDateTime.toISOString());

    const description = input.location
      ? `Location: ${input.location}\nDuration: ${duration} minutes\nManually entered exam.`
      : `Duration: ${duration} minutes\nManually entered exam.`;

    const { data: assignment, error: insErr } = await supabase
      .from("assignments")
      .insert({
        course_id: input.courseId,
        canvas_assignment_id: manualId,
        name: `Exam — ${course.course_code}`,
        description,
        real_deadline: encryptedDeadline,
        buffer_days: bufferDays,
        status: "exam-pending",
        needs_manual_material_input: false,
      })
      .select("id")
      .single();
    if (insErr || !assignment) {
      console.error("[task-log] insert manual exam failed:", insErr?.message);
      res.status(500).json({ ok: false, error: "Failed to create assignment" });
      return;
    }

    // Enqueue schedule-exam job.
    await getScheduleExamQueue(env).add(
      "schedule-exam",
      { assignmentId: assignment.id, reason: "new" as const },
      STANDARD_JOB_OPTS,
    );

    console.log(
      `[task-log] manual exam created: ${assignment.id} for ${course.course_code}`,
    );
    res.json({ ok: true, assignmentId: assignment.id });
  } catch (err) {
    console.error("[task-log] manual exam error:", err);
    res.status(500).json({ ok: false, error: "Internal server error" });
  }
}

// ---------------------------------------------------------------------------
// Manual study material entry
// ---------------------------------------------------------------------------

interface MaterialInput {
  assignmentId?: string;
  type?: "topics" | "rubric" | "pdf";
  content?: string;
  pdfBase64?: string;
}

async function handleManualMaterial(
  env: Env,
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const input = (req.body ?? {}) as MaterialInput;

    if (!input.assignmentId) {
      res.status(400).json({ ok: false, error: "Assignment is required" });
      return;
    }
    if (!input.type || !["topics", "rubric", "pdf"].includes(input.type)) {
      res.status(400).json({ ok: false, error: "Invalid material type" });
      return;
    }

    const supabase = createSupabase();

    // Verify assignment exists and needs material.
    const { data: assignment, error: assignErr } = await supabase
      .from("assignments")
      .select("id, needs_manual_material_input")
      .eq("id", input.assignmentId)
      .maybeSingle();
    if (assignErr || !assignment) {
      res.status(400).json({ ok: false, error: "Assignment not found" });
      return;
    }

    // Extract topics from the provided material.
    let topics: string[] = [];

    if (input.type === "topics" && input.content) {
      topics = input.content
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
    } else if (input.type === "rubric" && input.content) {
      topics = input.content
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
    } else if (input.type === "pdf" && input.pdfBase64) {
      topics = await extractTopicsFromPdf(input.pdfBase64);
    }

    if (topics.length === 0) {
      res.status(400).json({ ok: false, error: "No content provided" });
      return;
    }

    // Update the assignment.
    const studyMaterials = {
      topics,
      sources: [`manual-entry-${input.type}`],
      notes: `Manually entered via task log (${input.type}).`,
    };

    const { error: updErr } = await supabase
      .from("assignments")
      .update({
        study_materials_json: studyMaterials,
        needs_manual_material_input: false,
      })
      .eq("id", input.assignmentId);
    if (updErr) {
      console.error("[task-log] update material failed:", updErr.message);
      res
        .status(500)
        .json({ ok: false, error: "Failed to update assignment" });
      return;
    }

    // Enqueue schedule-task to re-plan.
    await getScheduleTaskQueue(env).add(
      "schedule-task",
      { assignmentId: input.assignmentId, reason: "new" as const },
      STANDARD_JOB_OPTS,
    );

    console.log(
      `[task-log] manual material submitted for ${input.assignmentId}: ${topics.length} topics`,
    );
    res.json({ ok: true, topicCount: topics.length });
  } catch (err) {
    console.error("[task-log] manual material error:", err);
    res.status(500).json({ ok: false, error: "Internal server error" });
  }
}

// ---------------------------------------------------------------------------
// PDF text extraction
// ---------------------------------------------------------------------------

async function extractTopicsFromPdf(base64Data: string): Promise<string[]> {
  try {
    const pdfParse = await import("pdf-parse");
    const buffer = Buffer.from(base64Data, "base64");
    const parsed = await pdfParse.default(buffer);
    const text = parsed.text ?? "";
    // Split into meaningful lines (filter out very short lines, blanks).
    return text
      .split("\n")
      .map((l: string) => l.trim())
      .filter((l: string) => l.length > 3);
  } catch (err) {
    console.error(
      "[task-log] PDF parse failed:",
      err instanceof Error ? err.message : err,
    );
    return [];
  }
}
