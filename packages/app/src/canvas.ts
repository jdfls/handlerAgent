import type { Env } from "@handler/shared";

// ---------------------------------------------------------------------------
// Canvas REST API client — UofT Quercus (https://q.utoronto.ca/api/v1).
// Uses the personal access token in env.CANVAS_API_TOKEN.
// Handles pagination by following the `next` link in the Link header.
// ---------------------------------------------------------------------------

export interface CanvasCourse {
  id: number;
  name: string;
  course_code: string;
  enrollment_term_id?: number;
  term?: { id: number; name: string };
  workflow_state?: string;
  // Only present when ?include[]=syllabus_body is requested.
  syllabus_body?: string | null;
}

export interface CanvasRubricCriterion {
  id?: string;
  description?: string;
  long_description?: string;
  points?: number;
  ratings?: Array<{ description?: string; points?: number }>;
}

export interface CanvasAssignment {
  id: number;
  name: string;
  description: string | null;
  due_at: string | null;
  points_possible: number | null;
  html_url?: string;
  assignment_group_id?: number;
  rubric?: CanvasRubricCriterion[] | null;
  submission_types?: string[];
  updated_at?: string;
}

export interface CanvasPage {
  url: string;
  title: string;
  body: string | null;
}

export interface CanvasFile {
  id: number;
  display_name: string;
  filename: string;
  "content-type"?: string;
  url: string;
  size: number;
}

export interface CanvasModuleItem {
  id: number;
  title: string;
  type: string; // 'File', 'Page', 'Assignment', 'ExternalUrl', ...
  content_id?: number;
  page_url?: string;
  external_url?: string;
  url?: string;
}

export interface CanvasModule {
  id: number;
  name: string;
  items?: CanvasModuleItem[];
}

export class CanvasClient {
  private readonly base: string;
  private readonly token: string;

  constructor(env: Env) {
    this.base = env.CANVAS_API_BASE.replace(/\/+$/, "");
    this.token = env.CANVAS_API_TOKEN;
  }

  // -------------------------------------------------------------------------
  // Core HTTP
  // -------------------------------------------------------------------------

  private async requestRaw(url: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${this.token}`);
    if (!headers.has("Accept")) headers.set("Accept", "application/json+canvas-string-ids, application/json");
    const res = await fetch(url, { ...init, headers });
    return res;
  }

  private async requestJson<T>(pathOrUrl: string): Promise<T> {
    const url = pathOrUrl.startsWith("http") ? pathOrUrl : `${this.base}${pathOrUrl}`;
    const res = await this.requestRaw(url);
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Canvas GET ${url} failed: ${res.status} ${res.statusText} — ${body.slice(0, 300)}`);
    }
    return (await res.json()) as T;
  }

  // Follow the RFC 5988 Link header until there's no `rel="next"`.
  private async paginate<T>(path: string): Promise<T[]> {
    let url: string | null = path.startsWith("http") ? path : `${this.base}${path}`;
    const out: T[] = [];
    while (url) {
      const res: Response = await this.requestRaw(url);
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(`Canvas GET ${url} failed: ${res.status} ${res.statusText} — ${body.slice(0, 300)}`);
      }
      const page = (await res.json()) as T[];
      if (Array.isArray(page)) out.push(...page);
      url = parseNextLink(res.headers.get("link"));
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // High-level endpoints
  // -------------------------------------------------------------------------

  /** Courses the user is actively enrolled in. */
  async listActiveCourses(): Promise<CanvasCourse[]> {
    return this.paginate<CanvasCourse>(
      "/courses?enrollment_state=active&include[]=term&per_page=100",
    );
  }

  /** Single course with syllabus_body included. */
  async getCourseWithSyllabus(courseId: number): Promise<CanvasCourse> {
    return this.requestJson<CanvasCourse>(
      `/courses/${courseId}?include[]=syllabus_body&include[]=term`,
    );
  }

  /** Course front page (homepage). Returns null if the course has none. */
  async getCourseFrontPage(courseId: number): Promise<CanvasPage | null> {
    const url = `${this.base}/courses/${courseId}/front_page`;
    const res = await this.requestRaw(url);
    if (res.status === 404) return null;
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Canvas GET ${url} failed: ${res.status} ${res.statusText} — ${body.slice(0, 300)}`);
    }
    return (await res.json()) as CanvasPage;
  }

  /** All assignments in a course, with rubric criteria included. */
  async listAssignments(courseId: number): Promise<CanvasAssignment[]> {
    return this.paginate<CanvasAssignment>(
      `/courses/${courseId}/assignments?include[]=rubric&per_page=100`,
    );
  }

  /** All files in a course. */
  async listCourseFiles(courseId: number): Promise<CanvasFile[]> {
    return this.paginate<CanvasFile>(`/courses/${courseId}/files?per_page=100`);
  }

  /** All modules (+ their items) in a course. */
  async listCourseModules(courseId: number): Promise<CanvasModule[]> {
    return this.paginate<CanvasModule>(
      `/courses/${courseId}/modules?include[]=items&per_page=100`,
    );
  }

  /**
   * Download a file whose URL points at Canvas (or anywhere we're allowed to hit
   * with the Canvas bearer token). Returns the raw bytes plus content-type.
   */
  async downloadBinary(url: string): Promise<{ body: Buffer; contentType: string }> {
    const res = await this.requestRaw(url);
    if (!res.ok) {
      throw new Error(`Canvas download ${url} failed: ${res.status} ${res.statusText}`);
    }
    const contentType = res.headers.get("content-type") ?? "application/octet-stream";
    const body = Buffer.from(await res.arrayBuffer());
    return { body, contentType };
  }

  /** True if a URL is hosted on the same Canvas instance as this client. */
  isCanvasUrl(url: string): boolean {
    try {
      const u = new URL(url);
      const base = new URL(this.base);
      return u.host === base.host;
    } catch {
      return false;
    }
  }
}

// ---------------------------------------------------------------------------
// Link header parsing — extracts `rel="next"` if present.
// ---------------------------------------------------------------------------
function parseNextLink(header: string | null): string | null {
  if (!header) return null;
  const parts = header.split(",");
  for (const part of parts) {
    const match = part.match(/<([^>]+)>\s*;\s*rel="next"/);
    if (match) return match[1] ?? null;
  }
  return null;
}
