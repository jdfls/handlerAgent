# Handler — AI Scheduling Agent

## What this is
A background agent that monitors UofT Quercus (Canvas API) for course deadlines and exam dates, generates chunked study plans with hidden real deadlines, and writes employer-style calendar events to Google Calendar. Outlook email is a secondary ingestion source for anything not in Canvas (registrar emails, exam schedules). The user never sees real deadlines — only assigned chunks. Per-course learning files and syllabus context make scheduling smarter over time.

## Stack
- **Runtime:** Node.js, TypeScript, ESM modules
- **Job queue:** BullMQ + ioredis
- **Database:** Supabase (service role key)
- **Primary ingestion:** Canvas REST API (q.utoronto.ca/api/v1) — personal access token, no OAuth needed
- **Secondary ingestion:** Microsoft Graph API (Outlook — tony.ruan@mail.utoronto.ca)
- **Calendar target:** Google Calendar API (primary calendar)
- **Notifications:** Telegram Bot API
- **AI:** Anthropic Claude API — Sonnet for everything
- **Hosting:** Railway
- **Scheduling:** BullMQ cron jobs

## Architecture
Pure worker process — no HTTP framework except:
- One webhook endpoint for Microsoft Graph push notifications
- One web server for the task log page (simple, minimal UI)

## What Handler does and does not do
**Does:**
- Poll Canvas API every 4 hours for new/updated assignments across all enrolled courses
- At semester start, auto-detect new courses and extract syllabus/homepage content
- Monitor Outlook email for deadline-related content not in Canvas (registrar, exam schedule emails)
- Generate chunked study plans with hidden deadlines, write to Google Calendar
- Apply random weighted buffer to all deadlines
- Create mystery block system for exams
- Auto-reschedule missed chunks within constraints
- Maintain per-course learning files and course context

**Does not:**
- Process non-course emails
- Send daily morning briefs
- Manage rehearsal schedules (user adds manually)
- Expose any real deadlines anywhere

## Ingestion — Canvas API (primary)
Poll every 4 hours:
- Fetch all enrolled courses → compare against `courses` table → detect new courses
- For each active course, fetch all assignments with due dates
- Compare against existing `assignments` table → detect new or updated deadlines
- New assignment → trigger `schedule-task` job
- Updated deadline → trigger reschedule of existing chunks

New course detected flow:
1. Fetch course homepage and syllabus page (HTML)
2. Download and parse any PDF syllabus attachments
3. Pass content to Sonnet → extract key dates, grading weights, important policies
4. Store structured output in `courses` table
5. Fetch all existing assignments for the course

Canvas personal access token stored in env vars — no expiry if configured without one.
Canvas API base URL: `https://q.utoronto.ca/api/v1`

## Ingestion — Outlook email (secondary)
Microsoft Graph webhook push notifications for real-time ingestion.
Only processes emails that contain deadline-relevant content not already in Canvas:
- Registrar emails (exam schedules, room assignments)
- Professor emails with date changes not reflected in Canvas
- UofT admin emails with academic calendar changes

Everything else ignored completely.

Low-confidence classification → ignore email + Telegram alert: "Handler couldn't classify an email from [sender]. Check your inbox manually."

## Calendar prefix system
Every Handler-created event has a prefix — Handler only ever modifies its own events:

- `[H]` — study/work chunks. Fully autonomous, movable, one reschedule allowed
- `[E]` — mystery blocks for exam period. Immovable, user-initiated reveal only

Everything without a Handler prefix = immovable. Handler schedules around it, never touches it.
1-hour buffer rule applies to ALL calendar events including classes, rehearsals, personal events.

## Deadline hiding — assignments
- Real deadline stored encrypted in Supabase only
- Random weighted buffer applied:
  - 40% chance: 0 days
  - 30% chance: 1 day
  - 20% chance: 2 days
  - 10% chance: 3 days
- Buffer weights stored in `buffer_config` table, configurable without exposing individual buffers
- Chunks scheduled to finish by: real deadline minus buffer
- Neither real deadline nor buffer ever exposed anywhere

## Exam detection
An assignment is treated as an exam (mystery block flow) if both are true:
- Name/description semantically matches test/midterm/term test/exam or any test variant (Sonnet classification)
- Worth more than 10% of final grade (cross-referenced against grading weights from syllabus)

If grade weight is unknown, default to normal chunk flow — no mystery blocks without confidence.

Final exams: extracted from course homepage during new-course ingestion. If not found there, Telegram alert fires with a deep link to the manual entry form for friend input.

Quizzes and anything ≤10% weight → normal chunk flow always.

## Mystery block system — exams
When Handler detects an exam date:
- Books 2–4 blocks in the exam period, all same duration as the real exam
- One block is real, rest are fake study sessions
- All labeled neutrally — no mention of exam or test
- All `[E]` blocks immovable
- Each calendar event contains a deep link to its entry on the task log page
- Revealed fake blocks disappear or convert to free time
- Revealed real block shows actual exam details: time, location, course

## Reveal token system
- One `exam_reveal_token` minted per exam detected, inserted into `exam_reveal_tokens` table
- Tokens are fungible — can be spent on any unrevealed mystery block, regardless of which exam it belongs to (cross-exam use is intentional: needed for double-booking conflict resolution)
- A token expires when its originating exam's mystery block group is fully resolved (all blocks either revealed or the exam date has passed)
- Reveal action on task log page: spends one token from balance → reveals the selected mystery block
- Token balance visible on task log page, no other deadline info exposed
- Zero tokens → reveal button disabled

## Chunk scheduling logic
When a new deadline is detected:
1. Fetch user's full Google Calendar for the planning window
2. Load course context from `courses` table (syllabus, grading weights, key dates)
3. Load learning file for the course from `learning_files` table
4. Sonnet generates chunks fitting into genuine free slots
5. Apply 1-hour minimum buffer between any chunk and any calendar event
6. Only schedule chunks within waking hours: 9:00 AM – 1:00 AM (next calendar day)
7. Schedule chunks to finish by real deadline minus buffer
8. Write each chunk as `[H]` calendar event with employer-style title
9. Each event contains deep link to its entry on the task log page

Employer-style title examples:
```
[H] ASSIGNED: CSC165 — negation proofs
[H] ASSIGNED: MUS — Dallapiccola row analysis
```

Sonnet uses course grading weights to prioritize — a 40% exam gets more and longer chunks than a 5% quiz.

## Study material extraction
When building a study plan for any assignment, Sonnet attempts to extract the actual material to study:

1. **Canvas rubric API** (`/api/v1/courses/:id/assignments/:id/rubric`) — parse criteria and weights
2. **Assignment description HTML** — extract topic references, unit names, exercise pack numbers
3. **Linked PDFs in description** — Sonnet detects hyperlinks, fetches PDF if Canvas-hosted (using Canvas token) or publicly accessible, extracts content
4. **Canvas Files + Modules** (`/api/v1/courses/:id/files`, `/api/v1/courses/:id/modules`) — when description references named materials ("Exercise Pack 1–3", "Lecture 7–9"), Sonnet fuzzy-matches against all course files and downloads matches
5. **Large documents** — Sonnet summary pass first, then plans from summary

Chunks get specific goals from extracted material:
```
[H] ASSIGNED: CSC165 — Ex. Pack 2 Q4–Q9, contradiction proofs
[H] ASSIGNED: MUS — Dallapiccola row analysis, Crawford serial technique
```

Failure hierarchy:
- PDF behind non-Canvas auth → skip that source, continue with others
- No usable material found anywhere → Telegram alert: "Handler couldn't build a study plan for [course] — [assignment]. Upload relevant materials or have your friend enter them manually. [deep link to manual entry form]"
- Manual entry form accepts: PDF upload, pasted rubric text, or typed topic list for the specific assignment


Stored in `learning_files` table, one row per course, append-only text:
```
negation proofs (22 min, started early)
worst-case runtime (41 min)
induction practice (18 min, rescheduled once)
```

Every completed chunk appends: task name, actual duration, flags (started early / rescheduled).
Injected into Sonnet prompt on every planning call for that course.
Sonnet uses it to estimate duration and difficulty of upcoming topics based on actual pace.
No truncation — inject full history, let it grow unbounded.

## Task lifecycle
**Before scheduled time:**
- User clicks calendar event deep link
- Task page shows "Start early?" button
- Start → actual start time logged → complete → duration logged → learning file updated

**At scheduled time:**
- Calendar notification fires
- User clicks deep link → mark as done → logged

**Missed:**
- Cron job detects end time passed, not marked complete
- Auto-reschedule:
  - Must land no later than end of day after tomorrow (calendar day anchor, not rolling 48h)
  - Must be within waking hours: 9:00 AM – 1:00 AM
  - Must have 1-hour buffer from ALL calendar events
  - If no valid slot → task expires immediately, permanently
- One reschedule per chunk, no exceptions

**Expired tasks:**
- Removed from calendar
- Logged in Supabase as expired
- Visible on task log page as expired, no deadline shown
- No recovery

## Task log page
Minimal web UI — only user-facing interface beyond Telegram and calendar.

**Shows:**
- Active chunks grouped by course: task name, status (upcoming / rescheduled)
- Completed chunks per course with logged durations
- Expired chunks
- Mystery blocks: "Unrevealed Block — [date]" with reveal button (disabled when token balance is zero)
- Reveal token balance (integer count, no other context)
- Traffic light: green / yellow / red — overall on-track status, no deadline details
- Habit metrics: completion rate, average chunk duration per course, early start rate, reschedule rate, streak

**Does not show:**
- Any real deadlines
- Buffer values
- Which mystery block is the real exam
- Any course syllabus content or grading weights

## Telegram bot — minimal
Only sends:
- "New assignment detected and handled. Check your calendar." (new deadline processed)
- "Handler couldn't process an email from [sender]. Check your inbox manually." (job failure after 3 retries)
- "Handler couldn't classify an email from [sender]. Check your inbox manually." (low confidence)

Nothing else.

## Auto-reschedule constraints
- Must land no later than end of day after tomorrow (calendar day anchor, not rolling 48h)
- Only within waking hours: 9:00 AM – 1:00 AM
- Minimum 1 hour buffer from ALL calendar events
- No valid slot within constraints → task expires immediately
- One reschedule per chunk lifetime, no exceptions

## Supabase schema
```
courses
  id, canvas_course_id, course_code, course_name,
  semester, status (active/archived), syllabus_content,
  grading_weights_json, key_dates_json, created_at

assignments
  id, course_id (fk → courses), canvas_assignment_id,
  description, real_deadline (encrypted), buffer_days,
  chunks_json, calendar_event_ids, status, created_at

chunks
  id, assignment_id (fk → assignments),
  scheduled_start, scheduled_end, actual_start, actual_end,
  status (upcoming/complete/rescheduled/expired),
  reschedule_count, calendar_event_id

mystery_blocks
  id, assignment_id (fk → assignments), calendar_event_id,
  is_real, revealed

exam_reveal_tokens
  id, originating_assignment_id (fk → assignments),
  spent, spent_on_mystery_block_id (fk → mystery_blocks, nullable),
  expired, created_at

settings
  id, key, value
  -- used for: friend_password_hash

learning_files
  id, course_id (fk → courses), content (append-only text)

oauth_tokens
  id, provider, encrypted_token, updated_at

jobs_log
  id, job_name, status, error, created_at

buffer_config
  id, weights_json
```

## BullMQ queues
- `poll-canvas` — cron every 4 hours, fetches new/updated assignments and course changes
- `ingest-course` — triggered when new course detected, fetches and parses syllabus
- `ingest-email` — triggered by Graph webhook, classifies and routes
- `schedule-task` — generates chunks, writes Google Calendar events
- `check-missed-chunks` — cron every 30 min, detects missed chunks
- `auto-reschedule` — finds new slot or expires chunk
- `renew-graph-subscription` — cron every 2 days (Graph caps mailbox subscriptions at ~70.5h, so 3-day cadence would miss the window)

## Error handling
- All failures logged to `jobs_log`
- Jobs retry 3 times with exponential backoff
- After 3 failures: dead letter queue + Telegram alert
- Never silently drop a detected assignment or deadline
- Low confidence email classification → Telegram alert, email ignored

## Auth model
- Canvas: personal access token in env vars, no expiry
- Microsoft Graph + Google: OAuth flows run once locally via `npm run setup`, tokens stored encrypted in Supabase, Railway reads from Supabase
- Auto-refresh handled silently for Microsoft and Google
- Re-auth: run `npm run setup` locally again if tokens revoked

## Environment variables
```
CANVAS_API_TOKEN                # Generated from q.utoronto.ca/profile/settings
CANVAS_API_BASE=https://q.utoronto.ca/api/v1

MICROSOFT_CLIENT_ID
MICROSOFT_CLIENT_SECRET
MICROSOFT_TENANT_ID
MICROSOFT_REDIRECT_URI          # http://localhost:3000/callback for local setup

GOOGLE_CLIENT_ID
GOOGLE_CLIENT_SECRET
GOOGLE_REDIRECT_URI             # http://localhost:3001/callback for local setup

TELEGRAM_BOT_TOKEN
TELEGRAM_CHAT_ID

SUPABASE_URL
SUPABASE_SERVICE_KEY

REDIS_URL

ANTHROPIC_API_KEY

ENCRYPTION_KEY                  # 32-byte hex string: openssl rand -hex 32

TASK_LOG_BASE_URL               # public URL of task log page for deep links
```

## NPM scripts
- `npm run setup` — Microsoft + Google OAuth flows, Canvas API connectivity check, stores tokens in Supabase
- `npm run start` — starts worker process and task log web server
- `npm run dev` — ts-node with file watching

## Railway deployment
- `railway.toml` with start command
- `Procfile` as fallback
- Redis via Railway native Redis plugin
- All env vars set in Railway dashboard

## Claude API usage
- Sonnet for everything: email classification, syllabus/homepage extraction, rubric/PDF extraction, Canvas file matching, chunking, planning, rescheduling
- Never use streaming — await full response
- Keep system prompts concise

## Semester handling
- Courses get `status`: active or archived
- At end of semester, active courses flipped to archived
- Learning files preserved forever — future planning for similar courses can reference them
- New semester → `poll-canvas` detects new enrollments → new course rows created

## Working principles
- Outcome-based implementation — don't prescribe internals, find the best approach
- One clearly correct answer → make it, don't present options
- Fail loudly — visible errors always better than silent incorrect behaviour
- Each session ends in a working, committable state
- Never expose real deadlines, buffer values, or mystery block identity anywhere in the output layer
