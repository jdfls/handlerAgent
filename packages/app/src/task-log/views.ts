import type { TaskLogData, ChunkInfo, CourseInfo } from "./data.js";

// ---------------------------------------------------------------------------
// HTML rendering for the task log page. All pages are server-rendered with
// inline CSS and vanilla JS for interactivity.
// ---------------------------------------------------------------------------

function layout(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>
*,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#0d1117;color:#c9d1d9;line-height:1.5;padding:1.5rem;max-width:900px;margin:0 auto}
h1{font-size:1.4rem;font-weight:600;margin-bottom:1rem;color:#e6edf3}
h2{font-size:1.1rem;font-weight:600;margin:1.5rem 0 0.5rem;color:#e6edf3;border-bottom:1px solid #21262d;padding-bottom:0.3rem}
h3{font-size:0.95rem;font-weight:600;margin:1rem 0 0.4rem;color:#8b949e}
a{color:#58a6ff;text-decoration:none}
a:hover{text-decoration:underline}
.card{background:#161b22;border:1px solid #30363d;border-radius:6px;padding:1rem;margin-bottom:0.75rem}
.form-group{margin-bottom:0.75rem}
.form-group label{display:block;font-size:0.85rem;color:#8b949e;margin-bottom:0.25rem}
input[type="text"],input[type="password"],input[type="date"],input[type="time"],input[type="number"],select,textarea{
  width:100%;padding:0.5rem;background:#0d1117;border:1px solid #30363d;border-radius:4px;color:#c9d1d9;font-size:0.9rem}
textarea{min-height:80px;resize:vertical}
select{appearance:auto}
button,.btn{
  display:inline-block;padding:0.5rem 1rem;background:#238636;color:#fff;border:none;border-radius:4px;font-size:0.85rem;cursor:pointer;font-weight:500}
button:hover,.btn:hover{background:#2ea043}
button:disabled{background:#21262d;color:#484f58;cursor:not-allowed}
.btn-danger{background:#da3633}
.btn-danger:hover{background:#f85149}
.btn-secondary{background:#30363d;color:#c9d1d9}
.btn-secondary:hover{background:#3d444d}
.btn-reveal{background:#8957e5}
.btn-reveal:hover{background:#a371f7}
.btn-reveal:disabled{background:#21262d;color:#484f58}
.status-badge{display:inline-block;padding:0.1rem 0.5rem;border-radius:10px;font-size:0.75rem;font-weight:500}
.status-upcoming{background:#1f6feb33;color:#58a6ff}
.status-rescheduled{background:#d2992233;color:#d29922}
.status-complete{background:#23863633;color:#3fb950}
.status-expired{background:#da363333;color:#f85149}
.traffic-light{display:inline-block;width:16px;height:16px;border-radius:50%;margin-right:0.4rem;vertical-align:middle}
.traffic-green{background:#3fb950}
.traffic-yellow{background:#d29922}
.traffic-red{background:#f85149}
.token-balance{font-size:1.2rem;font-weight:600;color:#e6edf3}
.metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:0.75rem;margin-top:0.5rem}
.metric-card{background:#0d1117;border:1px solid #30363d;border-radius:6px;padding:0.75rem;text-align:center}
.metric-value{font-size:1.3rem;font-weight:700;color:#e6edf3}
.metric-label{font-size:0.75rem;color:#8b949e;margin-top:0.2rem}
.chunk-item{display:flex;justify-content:space-between;align-items:center;padding:0.5rem 0;border-bottom:1px solid #21262d}
.chunk-item:last-child{border-bottom:none}
.chunk-goal{flex:1;font-size:0.9rem}
.chunk-time{font-size:0.8rem;color:#8b949e;margin-left:0.5rem;white-space:nowrap}
.chunk-duration{font-size:0.8rem;color:#8b949e;margin-left:0.5rem}
.mystery-item{display:flex;justify-content:space-between;align-items:center;padding:0.5rem 0;border-bottom:1px solid #21262d}
.mystery-item:last-child{border-bottom:none}
.tabs{display:flex;gap:0.5rem;margin-bottom:1rem;border-bottom:1px solid #21262d;padding-bottom:0.5rem}
.tab{padding:0.4rem 0.8rem;border-radius:4px 4px 0 0;cursor:pointer;font-size:0.85rem;color:#8b949e;border:none;background:none}
.tab.active{color:#e6edf3;border-bottom:2px solid #58a6ff}
.tab-content{display:none}
.tab-content.active{display:block}
.empty{color:#484f58;font-size:0.85rem;padding:0.5rem 0}
.error-msg{color:#f85149;font-size:0.85rem;margin-top:0.25rem}
.success-msg{color:#3fb950;font-size:0.85rem;margin-top:0.25rem}
.header{display:flex;justify-content:space-between;align-items:center;margin-bottom:1rem}
.header h1{margin-bottom:0}
.auth-container{max-width:360px;margin:4rem auto}
.file-input{margin-top:0.25rem}
.file-input input[type="file"]{color:#8b949e}
.radio-group{display:flex;gap:1rem;margin-bottom:0.5rem}
.radio-group label{font-size:0.85rem;color:#c9d1d9;display:flex;align-items:center;gap:0.3rem}
</style>
</head>
<body>
${body}
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// Auth pages
// ---------------------------------------------------------------------------

export function renderSetPasswordPage(error?: string): string {
  return layout(
    "Handler — Set Password",
    `<div class="auth-container">
  <h1>Handler Task Log</h1>
  <p style="color:#8b949e;margin-bottom:1.5rem">Set a password to protect this page.</p>
  ${error ? `<div class="error-msg">${esc(error)}</div>` : ""}
  <form id="set-pw-form">
    <div class="form-group">
      <label for="password">Password</label>
      <input type="password" id="password" name="password" required minlength="4">
    </div>
    <div class="form-group">
      <label for="confirm">Confirm Password</label>
      <input type="password" id="confirm" name="confirm" required minlength="4">
    </div>
    <button type="submit">Set Password</button>
  </form>
</div>
<script>
document.getElementById("set-pw-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const pw = document.getElementById("password").value;
  const confirm = document.getElementById("confirm").value;
  if (pw !== confirm) { alert("Passwords do not match"); return; }
  const res = await fetch("/auth/set-password", {
    method: "POST",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify({ password: pw })
  });
  if (res.ok) { window.location.href = "/"; }
  else { const d = await res.json().catch(()=>({})); alert(d.error || "Failed to set password"); }
});
</script>`,
  );
}

export function renderLoginPage(error?: string): string {
  return layout(
    "Handler — Login",
    `<div class="auth-container">
  <h1>Handler Task Log</h1>
  <p style="color:#8b949e;margin-bottom:1.5rem">Enter your password to view the task log.</p>
  ${error ? `<div class="error-msg">${esc(error)}</div>` : ""}
  <form id="login-form">
    <div class="form-group">
      <label for="password">Password</label>
      <input type="password" id="password" name="password" required>
    </div>
    <button type="submit">Log In</button>
  </form>
</div>
<script>
document.getElementById("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const pw = document.getElementById("password").value;
  const res = await fetch("/auth/login", {
    method: "POST",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify({ password: pw })
  });
  if (res.ok) { window.location.href = "/"; }
  else { const d = await res.json().catch(()=>({})); alert(d.error || "Incorrect password"); }
});
</script>`,
  );
}

// ---------------------------------------------------------------------------
// Main dashboard
// ---------------------------------------------------------------------------

export function renderDashboard(data: TaskLogData, authenticated: boolean): string {
  return layout(
    "Handler — Task Log",
    `<div class="header">
  <h1>
    <span class="traffic-light traffic-${data.trafficLight}"></span>
    Handler Task Log
  </h1>
  <div style="display:flex;gap:0.5rem;align-items:center">
    <span class="token-balance" title="Reveal tokens available">${data.tokenBalance} token${data.tokenBalance !== 1 ? "s" : ""}</span>
    ${authenticated ? '<button class="btn-secondary" onclick="logout()">Logout</button>' : ""}
  </div>
</div>

<div class="tabs">
  <span class="tab active" data-tab="active">Active (${data.activeChunks.length})</span>
  <span class="tab" data-tab="completed">Completed (${data.completedChunks.length})</span>
  <span class="tab" data-tab="expired">Expired (${data.expiredChunks.length})</span>
  <span class="tab" data-tab="mystery">Mystery (${data.mysteryBlocks.length})</span>
  <span class="tab" data-tab="habits">Habits</span>
  <span class="tab" data-tab="manual">Manual Entry</span>
</div>

<div id="tab-active" class="tab-content active">
  ${renderActiveChunks(data.activeChunks)}
</div>
<div id="tab-completed" class="tab-content">
  ${renderCompletedChunks(data.completedChunks)}
</div>
<div id="tab-expired" class="tab-content">
  ${renderExpiredChunks(data.expiredChunks)}
</div>
<div id="tab-mystery" class="tab-content">
  ${renderMysteryBlocks(data.mysteryBlocks, data.tokenBalance)}
</div>
<div id="tab-habits" class="tab-content">
  ${renderHabits(data.habits)}
</div>
<div id="tab-manual" class="tab-content">
  ${renderManualEntry(data.courses, data.assignmentsNeedingMaterial, authenticated)}
</div>

<script>
${clientScript(data.tokenBalance)}
</script>`,
  );
}

// ---------------------------------------------------------------------------
// Tab sections
// ---------------------------------------------------------------------------

function renderActiveChunks(chunks: ChunkInfo[]): string {
  if (chunks.length === 0)
    return '<div class="card"><p class="empty">No active chunks.</p></div>';

  // Group by course.
  const grouped = groupByCourse(chunks);
  let html = "";
  for (const [courseCode, items] of grouped) {
    html += `<div class="card"><h3>${esc(courseCode)}</h3>`;
    for (const ch of items) {
      html += `<div class="chunk-item">
  <span class="chunk-goal">${esc(ch.goal)}</span>
  <span class="status-badge status-${ch.status}">${ch.status}</span>
  <span class="chunk-time">${formatDateShort(ch.scheduledStart)}</span>
</div>`;
    }
    html += "</div>";
  }
  return html;
}

function renderCompletedChunks(chunks: ChunkInfo[]): string {
  if (chunks.length === 0)
    return '<div class="card"><p class="empty">No completed chunks yet.</p></div>';

  const grouped = groupByCourse(chunks);
  let html = "";
  for (const [courseCode, items] of grouped) {
    html += `<div class="card"><h3>${esc(courseCode)}</h3>`;
    for (const ch of items) {
      const duration = computeDuration(ch.actualStart, ch.actualEnd);
      html += `<div class="chunk-item">
  <span class="chunk-goal">${esc(ch.goal)}</span>
  <span class="status-badge status-complete">complete</span>
  <span class="chunk-duration">${duration ? duration + " min" : ""}</span>
</div>`;
    }
    html += "</div>";
  }
  return html;
}

function renderExpiredChunks(chunks: ChunkInfo[]): string {
  if (chunks.length === 0)
    return '<div class="card"><p class="empty">No expired chunks.</p></div>';

  const grouped = groupByCourse(chunks);
  let html = "";
  for (const [courseCode, items] of grouped) {
    html += `<div class="card"><h3>${esc(courseCode)}</h3>`;
    for (const ch of items) {
      html += `<div class="chunk-item">
  <span class="chunk-goal">${esc(ch.goal)}</span>
  <span class="status-badge status-expired">expired</span>
</div>`;
    }
    html += "</div>";
  }
  return html;
}

function renderMysteryBlocks(
  blocks: import("./data.js").MysteryBlockInfo[],
  tokenBalance: number,
): string {
  if (blocks.length === 0)
    return '<div class="card"><p class="empty">No unrevealed mystery blocks.</p></div>';

  let html = '<div class="card">';
  for (const mb of blocks) {
    const dateStr = mb.scheduledStart
      ? formatDateShort(mb.scheduledStart)
      : "Unknown date";
    html += `<div class="mystery-item" id="mb-${esc(mb.id)}">
  <span>Unrevealed Block &mdash; ${esc(dateStr)}</span>
  <button class="btn-reveal" ${tokenBalance <= 0 ? "disabled" : ""} onclick="revealBlock('${esc(mb.id)}')">Reveal</button>
</div>`;
  }
  html += "</div>";
  return html;
}

function renderHabits(habits: import("./data.js").HabitMetrics): string {
  const avgEntries = Object.entries(habits.avgDurationByCourse);

  return `<div class="card">
  <h3>Performance</h3>
  <div class="metrics">
    <div class="metric-card">
      <div class="metric-value">${Math.round(habits.completionRate * 100)}%</div>
      <div class="metric-label">Completion Rate</div>
    </div>
    <div class="metric-card">
      <div class="metric-value">${Math.round(habits.earlyStartRate * 100)}%</div>
      <div class="metric-label">Early Start Rate</div>
    </div>
    <div class="metric-card">
      <div class="metric-value">${Math.round(habits.rescheduleRate * 100)}%</div>
      <div class="metric-label">Reschedule Rate</div>
    </div>
    <div class="metric-card">
      <div class="metric-value">${habits.streak}</div>
      <div class="metric-label">Current Streak</div>
    </div>
  </div>
  ${
    avgEntries.length > 0
      ? `<h3 style="margin-top:1rem">Avg Chunk Duration by Course</h3>
  <div class="metrics">
    ${avgEntries.map(([code, mins]) => `<div class="metric-card"><div class="metric-value">${mins} min</div><div class="metric-label">${esc(code)}</div></div>`).join("")}
  </div>`
      : ""
  }
</div>`;
}

// ---------------------------------------------------------------------------
// Manual entry form
// ---------------------------------------------------------------------------

function renderManualEntry(
  courses: CourseInfo[],
  assignmentsNeedingMaterial: Array<{
    id: string;
    name: string;
    courseCode: string;
  }>,
  authenticated: boolean,
): string {
  if (!authenticated) {
    return `<div class="card">
  <h3>Login Required</h3>
  <p style="color:#8b949e;font-size:0.85rem;margin-bottom:0.75rem">Enter your password to submit exam and study material entries.</p>
  <form id="manual-login-form">
    <div class="form-group">
      <label for="manual-password">Password</label>
      <input type="password" id="manual-password" required>
    </div>
    <button type="submit">Log In</button>
    <span id="manual-login-status"></span>
  </form>
</div>`;
  }
  const courseOptions = courses
    .map(
      (c) =>
        `<option value="${esc(c.id)}">${esc(c.course_code)} — ${esc(c.course_name)}</option>`,
    )
    .join("");

  const assignmentOptions = assignmentsNeedingMaterial
    .map(
      (a) =>
        `<option value="${esc(a.id)}">${esc(a.courseCode)} — ${esc(a.name)}</option>`,
    )
    .join("");

  return `<div class="card">
  <h3>Add Exam</h3>
  <p style="color:#8b949e;font-size:0.85rem;margin-bottom:0.75rem">Manually enter an exam not found in Canvas.</p>
  <form id="exam-form">
    <div class="form-group">
      <label for="exam-course">Course</label>
      <select id="exam-course" required>${courseOptions}</select>
    </div>
    <div class="form-group">
      <label for="exam-date">Date</label>
      <input type="date" id="exam-date" required>
    </div>
    <div class="form-group">
      <label for="exam-time">Time</label>
      <input type="time" id="exam-time" required>
    </div>
    <div class="form-group">
      <label for="exam-duration">Duration (minutes)</label>
      <input type="number" id="exam-duration" value="120" min="30" max="480" required>
    </div>
    <div class="form-group">
      <label for="exam-location">Location</label>
      <input type="text" id="exam-location" placeholder="e.g. EX 100">
    </div>
    <button type="submit">Submit Exam</button>
    <span id="exam-status"></span>
  </form>
</div>

<div class="card">
  <h3>Add Study Material</h3>
  <p style="color:#8b949e;font-size:0.85rem;margin-bottom:0.75rem">Provide material for an assignment that needs it.</p>
  ${
    assignmentsNeedingMaterial.length === 0
      ? '<p class="empty">No assignments need manual material input.</p>'
      : `<form id="material-form">
    <div class="form-group">
      <label for="mat-assignment">Assignment</label>
      <select id="mat-assignment" required>${assignmentOptions}</select>
    </div>
    <div class="form-group">
      <label>Material Type</label>
      <div class="radio-group">
        <label><input type="radio" name="mat-type" value="topics" checked> Topic List</label>
        <label><input type="radio" name="mat-type" value="rubric"> Rubric Text</label>
        <label><input type="radio" name="mat-type" value="pdf"> PDF Upload</label>
      </div>
    </div>
    <div id="mat-topics-field" class="form-group">
      <label for="mat-topics">Topics (one per line)</label>
      <textarea id="mat-topics" placeholder="negation proofs&#10;worst-case runtime&#10;induction practice"></textarea>
    </div>
    <div id="mat-rubric-field" class="form-group" style="display:none">
      <label for="mat-rubric">Rubric Text</label>
      <textarea id="mat-rubric" placeholder="Paste rubric criteria here..."></textarea>
    </div>
    <div id="mat-pdf-field" class="form-group" style="display:none">
      <label>PDF File</label>
      <div class="file-input"><input type="file" id="mat-pdf" accept=".pdf"></div>
    </div>
    <button type="submit">Submit Material</button>
    <span id="material-status"></span>
  </form>`
  }
</div>`;
}

// ---------------------------------------------------------------------------
// Client-side JavaScript
// ---------------------------------------------------------------------------

function clientScript(tokenBalance: number): string {
  return `
let currentTokenBalance = ${tokenBalance};

// Tab switching
document.querySelectorAll(".tab").forEach(tab => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach(t => t.classList.remove("active"));
    document.querySelectorAll(".tab-content").forEach(c => c.classList.remove("active"));
    tab.classList.add("active");
    document.getElementById("tab-" + tab.dataset.tab).classList.add("active");
  });
});

// Logout
async function logout() {
  await fetch("/auth/logout", { method: "POST" });
  window.location.href = "/";
}

// Reveal mystery block
async function revealBlock(id) {
  if (currentTokenBalance <= 0) return;
  const btn = document.querySelector("#mb-" + id + " .btn-reveal");
  if (btn) btn.disabled = true;
  try {
    const res = await fetch("/api/reveal", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({ mysteryBlockId: id })
    });
    const data = await res.json();
    if (data.ok) {
      currentTokenBalance = data.tokenBalance;
      document.querySelector(".token-balance").textContent =
        currentTokenBalance + " token" + (currentTokenBalance !== 1 ? "s" : "");
      const item = document.getElementById("mb-" + id);
      if (data.wasReal && data.examDetails) {
        item.innerHTML = '<span style="color:#3fb950">Revealed: ' +
          escHtml(data.examDetails.course) + ' — ' +
          escHtml(data.examDetails.time) + ' at ' +
          escHtml(data.examDetails.location) + '</span>';
      } else {
        item.innerHTML = '<span style="color:#8b949e">Revealed: study session (removed from calendar)</span>';
      }
      // Disable all reveal buttons if no tokens left
      if (currentTokenBalance <= 0) {
        document.querySelectorAll(".btn-reveal").forEach(b => b.disabled = true);
      }
    } else {
      alert(data.error || "Reveal failed");
      if (btn) btn.disabled = false;
    }
  } catch (err) {
    alert("Network error");
    if (btn) btn.disabled = false;
  }
}

function escHtml(s) {
  const d = document.createElement("div");
  d.textContent = s || "";
  return d.innerHTML;
}

// Manual entry login form (shown when not authenticated)
const manualLoginForm = document.getElementById("manual-login-form");
if (manualLoginForm) {
  manualLoginForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const status = document.getElementById("manual-login-status");
    status.textContent = " Logging in...";
    status.className = "";
    const pw = document.getElementById("manual-password").value;
    try {
      const res = await fetch("/auth/login", {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({ password: pw })
      });
      if (res.ok) {
        window.location.reload();
      } else {
        const d = await res.json().catch(() => ({}));
        status.textContent = " " + (d.error || "Incorrect password");
        status.className = "error-msg";
      }
    } catch {
      status.textContent = " Network error";
      status.className = "error-msg";
    }
  });
}

// Material type toggle
document.querySelectorAll('input[name="mat-type"]').forEach(radio => {
  radio.addEventListener("change", () => {
    const v = radio.value;
    document.getElementById("mat-topics-field").style.display = v === "topics" ? "" : "none";
    document.getElementById("mat-rubric-field").style.display = v === "rubric" ? "" : "none";
    document.getElementById("mat-pdf-field").style.display = v === "pdf" ? "" : "none";
  });
});

// Exam form submission
const examForm = document.getElementById("exam-form");
if (examForm) {
  examForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const status = document.getElementById("exam-status");
    status.textContent = " Submitting...";
    status.className = "";
    try {
      const res = await fetch("/api/manual/exam", {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({
          courseId: document.getElementById("exam-course").value,
          date: document.getElementById("exam-date").value,
          time: document.getElementById("exam-time").value,
          durationMinutes: parseInt(document.getElementById("exam-duration").value),
          location: document.getElementById("exam-location").value
        })
      });
      const data = await res.json();
      if (data.ok) {
        status.textContent = " Exam submitted. Check your calendar.";
        status.className = "success-msg";
        examForm.reset();
      } else {
        status.textContent = " " + (data.error || "Failed");
        status.className = "error-msg";
      }
    } catch {
      status.textContent = " Network error";
      status.className = "error-msg";
    }
  });
}

// Material form submission
const matForm = document.getElementById("material-form");
if (matForm) {
  matForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const status = document.getElementById("material-status");
    status.textContent = " Submitting...";
    status.className = "";
    const matType = document.querySelector('input[name="mat-type"]:checked').value;
    const payload = {
      assignmentId: document.getElementById("mat-assignment").value,
      type: matType,
    };

    if (matType === "topics") {
      payload.content = document.getElementById("mat-topics").value;
    } else if (matType === "rubric") {
      payload.content = document.getElementById("mat-rubric").value;
    } else if (matType === "pdf") {
      const file = document.getElementById("mat-pdf").files[0];
      if (!file) { status.textContent = " Select a PDF file"; status.className = "error-msg"; return; }
      const reader = new FileReader();
      const base64 = await new Promise((resolve, reject) => {
        reader.onload = () => resolve(reader.result.split(",")[1]);
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
      payload.pdfBase64 = base64;
    }

    try {
      const res = await fetch("/api/manual/material", {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (data.ok) {
        status.textContent = " Material submitted. Scheduling in progress.";
        status.className = "success-msg";
      } else {
        status.textContent = " " + (data.error || "Failed");
        status.className = "error-msg";
      }
    } catch {
      status.textContent = " Network error";
      status.className = "error-msg";
    }
  });
}
`;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function groupByCourse(chunks: ChunkInfo[]): Map<string, ChunkInfo[]> {
  const map = new Map<string, ChunkInfo[]>();
  for (const ch of chunks) {
    const key = ch.courseCode;
    const list = map.get(key) ?? [];
    list.push(ch);
    map.set(key, list);
  }
  return map;
}

function formatDateShort(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toLocaleDateString("en-CA", {
      timeZone: "America/Toronto",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

function computeDuration(
  start: string | null,
  end: string | null,
): number | null {
  if (!start || !end) return null;
  const ms = new Date(end).getTime() - new Date(start).getTime();
  return ms > 0 ? Math.round(ms / 60000) : null;
}
