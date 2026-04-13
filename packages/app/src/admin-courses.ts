import { Router, type Request, type Response } from "express";
import { createSupabase } from "@handler/shared";

// ---------------------------------------------------------------------------
// Admin — course tracking control.
//
// GET  /admin/courses           — list all detected courses with toggle UI
// POST /admin/courses/:id/toggle — flip tracking_enabled for a course
//
// No auth required — internal admin page only.
// ---------------------------------------------------------------------------

interface CourseRow {
  id: string;
  canvas_course_id: number;
  course_code: string;
  course_name: string;
  semester: string;
  status: string;
  tracking_enabled: boolean;
  created_at: string;
}

function escapeHtml(str: string): string {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderCoursesPage(courses: CourseRow[]): string {
  const rows = courses
    .map((c) => {
      const enabled = c.tracking_enabled;
      const badgeClass = enabled ? "badge-enabled" : "badge-disabled";
      const badgeText = enabled ? "Enabled" : "Disabled";
      const btnClass = enabled ? "btn-disable" : "btn-enable";
      const btnText = enabled ? "Disable" : "Enable";
      return `
<tr>
  <td class="col-code">${escapeHtml(c.course_code)}</td>
  <td class="col-name">${escapeHtml(c.course_name)}</td>
  <td class="col-semester">${escapeHtml(c.semester)}</td>
  <td class="col-status">
    <span class="badge ${badgeClass}">${badgeText}</span>
  </td>
  <td class="col-action">
    <button class="btn ${btnClass}" data-id="${escapeHtml(c.id)}" data-enabled="${enabled}">
      ${btnText}
    </button>
  </td>
</tr>`;
    })
    .join("\n");

  const emptyRow =
    courses.length === 0
      ? `<tr><td colspan="5" class="empty">No courses detected yet. Wait for the next poll-canvas run.</td></tr>`
      : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Handler — Course Tracking</title>
<style>
*,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#0d1117;color:#c9d1d9;line-height:1.5;padding:1.5rem;max-width:900px;margin:0 auto}
h1{font-size:1.4rem;font-weight:600;margin-bottom:0.4rem;color:#e6edf3}
.subtitle{font-size:0.875rem;color:#8b949e;margin-bottom:1.5rem}
table{width:100%;border-collapse:collapse;font-size:0.9rem}
th{text-align:left;padding:0.5rem 0.75rem;border-bottom:2px solid #30363d;color:#8b949e;font-weight:500;font-size:0.8rem;text-transform:uppercase;letter-spacing:0.04em}
td{padding:0.6rem 0.75rem;border-bottom:1px solid #21262d;vertical-align:middle}
tr:last-child td{border-bottom:none}
.col-code{font-weight:600;color:#e6edf3;width:130px}
.col-name{color:#c9d1d9}
.col-semester{color:#8b949e;width:120px}
.col-status{width:100px}
.col-action{width:100px;text-align:right}
.badge{display:inline-block;padding:0.15rem 0.55rem;border-radius:10px;font-size:0.75rem;font-weight:500}
.badge-enabled{background:#23863633;color:#3fb950}
.badge-disabled{background:#30363d;color:#8b949e}
.btn{display:inline-block;padding:0.35rem 0.75rem;border:none;border-radius:4px;font-size:0.8rem;cursor:pointer;font-weight:500}
.btn-enable{background:#238636;color:#fff}
.btn-enable:hover{background:#2ea043}
.btn-disable{background:#30363d;color:#c9d1d9}
.btn-disable:hover{background:#3d444d}
.btn:disabled{opacity:0.5;cursor:not-allowed}
.empty{text-align:center;color:#8b949e;padding:2rem 0}
#toast{position:fixed;bottom:1.5rem;right:1.5rem;padding:0.6rem 1rem;border-radius:6px;font-size:0.85rem;font-weight:500;display:none;z-index:9999}
.toast-ok{background:#23863699;color:#3fb950;border:1px solid #238636}
.toast-err{background:#da363399;color:#f85149;border:1px solid #da3633}
</style>
</head>
<body>
<h1>Course Tracking</h1>
<p class="subtitle">Only enabled courses are processed by Handler. Disabled courses are detected but produce no API calls, no calendar events, and no study plans.</p>
<table>
<thead>
<tr>
  <th>Code</th>
  <th>Name</th>
  <th>Semester</th>
  <th>Tracking</th>
  <th></th>
</tr>
</thead>
<tbody id="course-list">
${rows}${emptyRow}
</tbody>
</table>
<div id="toast"></div>
<script>
(function () {
  var toast = document.getElementById('toast');
  function showToast(msg, ok) {
    toast.textContent = msg;
    toast.className = ok ? 'toast-ok' : 'toast-err';
    toast.style.display = 'block';
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { toast.style.display = 'none'; }, 2500);
  }

  document.getElementById('course-list').addEventListener('click', function (e) {
    var btn = e.target.closest('button[data-id]');
    if (!btn) return;
    btn.disabled = true;
    var id = btn.dataset.id;
    fetch('/admin/courses/' + id + '/toggle', { method: 'POST' })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (!data.ok) throw new Error(data.error || 'Unknown error');
        var enabled = data.tracking_enabled;
        btn.dataset.enabled = String(enabled);
        btn.textContent = enabled ? 'Disable' : 'Enable';
        btn.className = 'btn ' + (enabled ? 'btn-disable' : 'btn-enable');
        var badge = btn.closest('tr').querySelector('.badge');
        badge.textContent = enabled ? 'Enabled' : 'Disabled';
        badge.className = 'badge ' + (enabled ? 'badge-enabled' : 'badge-disabled');
        showToast(enabled ? 'Tracking enabled' : 'Tracking disabled', true);
      })
      .catch(function (err) {
        showToast('Error: ' + err.message, false);
      })
      .finally(function () { btn.disabled = false; });
  });
}());
</script>
</body>
</html>`;
}

export function createAdminCoursesRouter(): Router {
  const router = Router();

  /** GET /admin/courses — HTML page listing all courses. */
  router.get("/admin/courses", (_req: Request, res: Response): void => {
    void handleListCourses(res);
  });

  /** POST /admin/courses/:id/toggle — flip tracking_enabled. */
  router.post("/admin/courses/:id/toggle", (req: Request, res: Response): void => {
    void handleToggle(req, res);
  });

  return router;
}

async function handleListCourses(res: Response): Promise<void> {
  try {
    const supabase = createSupabase();
    const { data, error } = await supabase
      .from("courses")
      .select("id, canvas_course_id, course_code, course_name, semester, status, tracking_enabled, created_at")
      .order("created_at", { ascending: true });
    if (error) throw new Error(error.message);
    res.type("text/html").send(renderCoursesPage((data ?? []) as CourseRow[]));
  } catch (err) {
    console.error("[admin-courses] list error:", err);
    res.status(500).type("text/plain").send("Internal server error");
  }
}

async function handleToggle(req: Request, res: Response): Promise<void> {
  const { id } = req.params;

  // Basic UUID check.
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    res.status(400).json({ ok: false, error: "Invalid course id" });
    return;
  }

  try {
    const supabase = createSupabase();

    const { data: course, error: fetchErr } = await supabase
      .from("courses")
      .select("id, tracking_enabled")
      .eq("id", id)
      .maybeSingle();
    if (fetchErr) throw new Error(fetchErr.message);
    if (!course) {
      res.status(404).json({ ok: false, error: "Course not found" });
      return;
    }

    const newValue = !course.tracking_enabled;
    const { error: updateErr } = await supabase
      .from("courses")
      .update({ tracking_enabled: newValue })
      .eq("id", id);
    if (updateErr) throw new Error(updateErr.message);

    console.log(`[admin-courses] course ${id} tracking_enabled → ${newValue}`);
    res.json({ ok: true, tracking_enabled: newValue });
  } catch (err) {
    console.error("[admin-courses] toggle error:", err);
    res.status(500).json({ ok: false, error: "Internal server error" });
  }
}
