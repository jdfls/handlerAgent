import type { SupabaseClient } from "@supabase/supabase-js";
import { createSupabase } from "@handler/shared";
import { getTokenBalance } from "../reveal.js";

// ---------------------------------------------------------------------------
// Data types returned to the views layer. No real deadlines, buffer values,
// or mystery block identity are ever included.
// ---------------------------------------------------------------------------

export interface CourseInfo {
  id: string;
  course_code: string;
  course_name: string;
}

export interface ChunkInfo {
  id: string;
  courseCode: string;
  courseName: string;
  courseId: string;
  goal: string;
  scheduledStart: string;
  scheduledEnd: string;
  actualStart: string | null;
  actualEnd: string | null;
  status: string;
  rescheduleCount: number;
}

export interface MysteryBlockInfo {
  id: string;
  scheduledStart: string | null;
  scheduledEnd: string | null;
  revealed: boolean;
}

export interface HabitMetrics {
  completionRate: number;
  avgDurationByCourse: Record<string, number>; // course_code → avg minutes
  earlyStartRate: number;
  rescheduleRate: number;
  streak: number;
}

export interface TaskLogData {
  courses: CourseInfo[];
  activeChunks: ChunkInfo[];
  completedChunks: ChunkInfo[];
  expiredChunks: ChunkInfo[];
  mysteryBlocks: MysteryBlockInfo[];
  tokenBalance: number;
  trafficLight: "green" | "yellow" | "red";
  habits: HabitMetrics;
  assignmentsNeedingMaterial: Array<{
    id: string;
    name: string;
    courseCode: string;
  }>;
}

// ---------------------------------------------------------------------------
// Main data loader
// ---------------------------------------------------------------------------

export async function loadTaskLogData(): Promise<TaskLogData> {
  const supabase = createSupabase();

  const [courses, chunks, assignments, mysteryBlocks, tokenBalance] =
    await Promise.all([
      loadCourses(supabase),
      loadChunks(supabase),
      loadAssignments(supabase),
      loadMysteryBlocks(supabase),
      getTokenBalance(supabase),
    ]);

  // Build a map of course_id → course info.
  const courseMap = new Map<string, CourseInfo>();
  for (const c of courses) courseMap.set(c.id, c);

  // Build a map of assignment_id → assignment data (for chunk goals + course_id).
  const assignMap = new Map<
    string,
    { course_id: string; chunksJson: ChunkSummary[] }
  >();
  for (const a of assignments) {
    assignMap.set(a.id, {
      course_id: a.course_id,
      chunksJson: parseChunksJson(a.chunks_json),
    });
  }

  // Build a map of chunk_id → goal from assignments' chunks_json.
  const goalMap = new Map<string, string>();
  for (const a of assignMap.values()) {
    for (const c of a.chunksJson) {
      if (c.chunk_id && c.goal) goalMap.set(c.chunk_id, c.goal);
    }
  }

  // Enrich chunks with course info and goals.
  const enriched: ChunkInfo[] = [];
  for (const ch of chunks) {
    const assign = assignMap.get(ch.assignment_id);
    const course = assign ? courseMap.get(assign.course_id) : undefined;
    enriched.push({
      id: ch.id,
      courseCode: course?.course_code ?? "Unknown",
      courseName: course?.course_name ?? "Unknown",
      courseId: course?.id ?? "",
      goal: goalMap.get(ch.id) ?? "Study session",
      scheduledStart: ch.scheduled_start,
      scheduledEnd: ch.scheduled_end,
      actualStart: ch.actual_start,
      actualEnd: ch.actual_end,
      status: ch.status,
      rescheduleCount: ch.reschedule_count,
    });
  }

  const active = enriched.filter(
    (c) => c.status === "upcoming" || c.status === "rescheduled",
  );
  const completed = enriched.filter((c) => c.status === "complete");
  const expired = enriched.filter((c) => c.status === "expired");

  // Mystery blocks — only unrevealed ones shown.
  const unrevealed = mysteryBlocks.filter((mb) => !mb.revealed);

  // Traffic light based on completion rate.
  const totalResolved = completed.length + expired.length;
  const completionRate =
    totalResolved > 0 ? completed.length / totalResolved : 1;
  const trafficLight: TaskLogData["trafficLight"] =
    completionRate >= 0.8 ? "green" : completionRate >= 0.5 ? "yellow" : "red";

  // Habit metrics.
  const habits = computeHabits(enriched, courseMap);

  // Assignments needing manual material input (for the manual entry form).
  const needingMaterial = assignments
    .filter((a) => a.needs_manual_material_input)
    .map((a) => {
      const course = courseMap.get(a.course_id);
      return {
        id: a.id,
        name: a.name ?? "Unnamed Assignment",
        courseCode: course?.course_code ?? "Unknown",
      };
    });

  return {
    courses,
    activeChunks: active,
    completedChunks: completed,
    expiredChunks: expired,
    mysteryBlocks: unrevealed,
    tokenBalance,
    trafficLight,
    habits,
    assignmentsNeedingMaterial: needingMaterial,
  };
}

// ---------------------------------------------------------------------------
// Supabase queries
// ---------------------------------------------------------------------------

async function loadCourses(supabase: SupabaseClient): Promise<CourseInfo[]> {
  const { data, error } = await supabase
    .from("courses")
    .select("id, course_code, course_name")
    .eq("status", "active")
    .order("course_code");
  if (error) {
    console.warn("[task-log] load courses failed:", error.message);
    return [];
  }
  return (data ?? []) as CourseInfo[];
}

interface ChunkRow {
  id: string;
  assignment_id: string;
  scheduled_start: string;
  scheduled_end: string;
  actual_start: string | null;
  actual_end: string | null;
  status: string;
  reschedule_count: number;
}

async function loadChunks(supabase: SupabaseClient): Promise<ChunkRow[]> {
  const { data, error } = await supabase
    .from("chunks")
    .select(
      "id, assignment_id, scheduled_start, scheduled_end, actual_start, actual_end, status, reschedule_count",
    )
    .order("scheduled_start", { ascending: true });
  if (error) {
    console.warn("[task-log] load chunks failed:", error.message);
    return [];
  }
  return (data ?? []) as ChunkRow[];
}

interface AssignmentRow {
  id: string;
  course_id: string;
  name: string | null;
  chunks_json: unknown;
  needs_manual_material_input: boolean;
}

async function loadAssignments(
  supabase: SupabaseClient,
): Promise<AssignmentRow[]> {
  const { data, error } = await supabase
    .from("assignments")
    .select("id, course_id, name, chunks_json, needs_manual_material_input");
  if (error) {
    console.warn("[task-log] load assignments failed:", error.message);
    return [];
  }
  return (data ?? []) as AssignmentRow[];
}

interface MysteryBlockRow {
  id: string;
  scheduled_start: string | null;
  scheduled_end: string | null;
  revealed: boolean;
}

async function loadMysteryBlocks(
  supabase: SupabaseClient,
): Promise<MysteryBlockInfo[]> {
  const { data, error } = await supabase
    .from("mystery_blocks")
    .select("id, scheduled_start, scheduled_end, revealed")
    .order("scheduled_start", { ascending: true });
  if (error) {
    console.warn("[task-log] load mystery blocks failed:", error.message);
    return [];
  }
  return ((data ?? []) as MysteryBlockRow[]).map((mb) => ({
    id: mb.id,
    scheduledStart: mb.scheduled_start,
    scheduledEnd: mb.scheduled_end,
    revealed: mb.revealed,
  }));
}

// ---------------------------------------------------------------------------
// chunks_json parsing
// ---------------------------------------------------------------------------

interface ChunkSummary {
  chunk_id: string;
  goal: string;
}

function parseChunksJson(raw: unknown): ChunkSummary[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (item): item is { chunk_id: string; goal: string } =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as Record<string, unknown>).chunk_id === "string" &&
        typeof (item as Record<string, unknown>).goal === "string",
    )
    .map((item) => ({ chunk_id: item.chunk_id, goal: item.goal }));
}

// ---------------------------------------------------------------------------
// Habit metrics computation
// ---------------------------------------------------------------------------

function computeHabits(
  chunks: ChunkInfo[],
  courseMap: Map<string, CourseInfo>,
): HabitMetrics {
  const completed = chunks.filter((c) => c.status === "complete");
  const expired = chunks.filter((c) => c.status === "expired");
  const totalResolved = completed.length + expired.length;

  // Completion rate.
  const completionRate =
    totalResolved > 0 ? completed.length / totalResolved : 1;

  // Average duration per course (completed chunks only).
  const durationByCourse = new Map<string, number[]>();
  for (const ch of completed) {
    if (!ch.actualStart || !ch.actualEnd) continue;
    const ms =
      new Date(ch.actualEnd).getTime() - new Date(ch.actualStart).getTime();
    if (ms <= 0) continue;
    const minutes = Math.round(ms / 60000);
    const existing = durationByCourse.get(ch.courseCode) ?? [];
    existing.push(minutes);
    durationByCourse.set(ch.courseCode, existing);
  }
  const avgDurationByCourse: Record<string, number> = {};
  for (const [code, durations] of durationByCourse) {
    avgDurationByCourse[code] = Math.round(
      durations.reduce((a, b) => a + b, 0) / durations.length,
    );
  }

  // Early start rate: chunks started before scheduled time.
  let earlyStarts = 0;
  for (const ch of completed) {
    if (!ch.actualStart) continue;
    if (new Date(ch.actualStart) < new Date(ch.scheduledStart)) {
      earlyStarts++;
    }
  }
  const earlyStartRate =
    completed.length > 0 ? earlyStarts / completed.length : 0;

  // Reschedule rate: chunks that were rescheduled at least once.
  const totalChunks = chunks.length;
  const rescheduled = chunks.filter((c) => c.rescheduleCount > 0).length;
  const rescheduleRate = totalChunks > 0 ? rescheduled / totalChunks : 0;

  // Streak: consecutive completed chunks ordered by actual_end desc.
  const sortedCompleted = [...completed]
    .filter((c) => c.actualEnd)
    .sort(
      (a, b) =>
        new Date(b.actualEnd!).getTime() - new Date(a.actualEnd!).getTime(),
    );
  // Walk backward through all chunks by scheduled time to find consecutive completions.
  const allBySchedule = [...chunks].sort(
    (a, b) =>
      new Date(b.scheduledEnd).getTime() - new Date(a.scheduledEnd).getTime(),
  );
  let streak = 0;
  for (const ch of allBySchedule) {
    if (ch.status === "upcoming" || ch.status === "rescheduled") continue;
    if (ch.status === "complete") {
      streak++;
    } else {
      break;
    }
  }

  return {
    completionRate,
    avgDurationByCourse,
    earlyStartRate,
    rescheduleRate,
    streak,
  };
}
