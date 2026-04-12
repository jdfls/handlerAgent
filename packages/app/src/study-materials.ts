import type { Env } from "@handler/shared";
import { callSonnetJson } from "./anthropic.js";
import {
  CanvasClient,
  type CanvasAssignment,
  type CanvasFile,
  type CanvasModule,
  type CanvasRubricCriterion,
} from "./canvas.js";
import { extractHtml } from "./html.js";
import { extractPdfText } from "./pdf.js";

// ---------------------------------------------------------------------------
// Per-assignment study-material extraction.
//
// Sources considered (best-effort, failures degrade gracefully):
//   1. The Canvas rubric (embedded on the assignment)
//   2. The assignment description HTML — plain text + all hyperlinks
//   3. Any linked PDFs that we can fetch (Canvas-hosted w/ token, or public)
//   4. The course Files listing (fuzzy-matched by Sonnet)
//   5. The course Modules listing (fuzzy-matched by Sonnet)
//
// Sonnet is asked for a JSON object:
//   { topics: string[], sources: string[], notes?: string }
//
// If nothing usable comes back, we flag `needs_manual_material_input = true`
// so a downstream job can request manual entry later.
// ---------------------------------------------------------------------------

const MAX_PDF_CHARS = 8000;
const MAX_DESC_CHARS = 6000;
const MAX_LINK_FETCHES = 4;
const MAX_FILE_LIST = 80;
const MAX_MODULE_LIST = 40;

export interface StudyMaterials {
  topics: string[];
  sources: string[];
  notes?: string;
}

export interface StudyMaterialsResult {
  materials: StudyMaterials | null;
  needsManualInput: boolean;
}

export interface CourseLite {
  course_code: string;
  course_name: string;
  grading_weights_json?: Record<string, unknown> | null;
}

export async function extractStudyMaterialsForAssignment(
  env: Env,
  canvas: CanvasClient,
  courseCanvasId: number,
  course: CourseLite,
  assignment: CanvasAssignment,
  cachedFiles?: CanvasFile[],
  cachedModules?: CanvasModule[],
): Promise<StudyMaterialsResult> {
  const rubric = summariseRubric(assignment.rubric ?? null);
  const { text: descText, links } = extractHtml(assignment.description ?? "");
  const trimmedDesc = descText.slice(0, MAX_DESC_CHARS);

  // Pull in linked PDF content, best effort.
  const pdfExcerpts: Array<{ url: string; text: string }> = [];
  for (const href of links.slice(0, MAX_LINK_FETCHES)) {
    const abs = absolutise(href);
    if (!abs) continue;
    if (!abs.toLowerCase().endsWith(".pdf") && !looksLikeCanvasFileUrl(abs)) continue;
    try {
      const { body, contentType } = canvas.isCanvasUrl(abs)
        ? await canvas.downloadBinary(abs)
        : await fetchPublicBinary(abs);
      if (!contentType.includes("pdf") && !abs.toLowerCase().endsWith(".pdf")) continue;
      const text = await extractPdfText(body);
      if (text) pdfExcerpts.push({ url: abs, text: text.slice(0, MAX_PDF_CHARS) });
    } catch (err) {
      console.warn(`[study-materials] link fetch failed ${abs}:`, err instanceof Error ? err.message : err);
    }
  }

  // Resolve files + modules for fuzzy matching context.
  let files = cachedFiles;
  if (!files) {
    try {
      files = await canvas.listCourseFiles(courseCanvasId);
    } catch (err) {
      console.warn("[study-materials] files listing failed:", err instanceof Error ? err.message : err);
      files = [];
    }
  }
  let modules = cachedModules;
  if (!modules) {
    try {
      modules = await canvas.listCourseModules(courseCanvasId);
    } catch (err) {
      console.warn("[study-materials] modules listing failed:", err instanceof Error ? err.message : err);
      modules = [];
    }
  }

  const fileList = files
    .slice(0, MAX_FILE_LIST)
    .map((f) => `- ${f.display_name} (${f["content-type"] ?? "?"})`)
    .join("\n");
  const moduleList = modules
    .slice(0, MAX_MODULE_LIST)
    .map((m) => {
      const items = (m.items ?? [])
        .slice(0, 20)
        .map((it) => `    • [${it.type}] ${it.title}`)
        .join("\n");
      return `- ${m.name}\n${items}`;
    })
    .join("\n");

  const pdfBlock = pdfExcerpts
    .map((p, i) => `--- PDF ${i + 1} (${p.url}) ---\n${p.text}`)
    .join("\n\n");

  const gradingContext = course.grading_weights_json
    ? JSON.stringify(course.grading_weights_json)
    : "unknown";

  const system =
    "You extract concrete study topics for a single university assignment. " +
    "Return ONLY a JSON object of the form " +
    '{"topics": string[], "sources": string[], "notes"?: string}. ' +
    "Topics must be specific enough to study from (e.g. 'negation proofs', " +
    "'Dallapiccola row analysis') — never generic filler like 'do the assignment'. " +
    "Sources must reference where each topic came from (rubric, description, " +
    "PDF filename, course file name, module name). If no usable material can be " +
    'extracted from the inputs, return {"topics": [], "sources": [], "notes": "insufficient"}.';

  const user = [
    `Course: ${course.course_code} — ${course.course_name}`,
    `Assignment: ${assignment.name}`,
    `Points possible: ${assignment.points_possible ?? "unknown"}`,
    `Course grading weights (JSON): ${gradingContext}`,
    "",
    "Assignment description (plain text):",
    trimmedDesc || "(empty)",
    "",
    "Rubric criteria:",
    rubric || "(none)",
    "",
    "Linked PDF excerpts:",
    pdfBlock || "(none)",
    "",
    "Course files (candidate study materials):",
    fileList || "(none)",
    "",
    "Course modules and items:",
    moduleList || "(none)",
  ].join("\n");

  let materials: StudyMaterials | null = null;
  try {
    const parsed = await callSonnetJson<StudyMaterials>(env, {
      system,
      user,
      maxTokens: 2048,
    });
    if (parsed && Array.isArray(parsed.topics)) {
      materials = {
        topics: parsed.topics.map(String).filter((t) => t.trim().length > 0),
        sources: Array.isArray(parsed.sources) ? parsed.sources.map(String) : [],
        notes: typeof parsed.notes === "string" ? parsed.notes : undefined,
      };
    }
  } catch (err) {
    console.warn(
      `[study-materials] Sonnet extraction failed for ${assignment.name}:`,
      err instanceof Error ? err.message : err,
    );
  }

  const hasUsable = !!materials && materials.topics.length > 0;
  return {
    materials: hasUsable ? materials : null,
    needsManualInput: !hasUsable,
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function summariseRubric(rubric: CanvasRubricCriterion[] | null): string {
  if (!rubric || rubric.length === 0) return "";
  return rubric
    .map((c, i) => {
      const desc = c.description ?? `Criterion ${i + 1}`;
      const long = c.long_description ? ` — ${stripTags(c.long_description)}` : "";
      const points = c.points != null ? ` [${c.points} pts]` : "";
      return `- ${desc}${points}${long}`;
    })
    .join("\n");
}

function stripTags(html: string): string {
  return html.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
}

function absolutise(href: string): string | null {
  try {
    // Only accept http/https URLs.
    const u = new URL(href);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.toString();
  } catch {
    return null;
  }
}

function looksLikeCanvasFileUrl(url: string): boolean {
  return /\/files\/\d+/.test(url) || /\/api\/v1\/files\//.test(url);
}

async function fetchPublicBinary(url: string): Promise<{ body: Buffer; contentType: string }> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`public GET ${url} failed: ${res.status} ${res.statusText}`);
  }
  const contentType = res.headers.get("content-type") ?? "application/octet-stream";
  const body = Buffer.from(await res.arrayBuffer());
  return { body, contentType };
}
