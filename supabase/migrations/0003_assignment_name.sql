-- Part 4 — the schedule-task job needs the assignment name for employer-style
-- calendar titles and for the Sonnet classification/planning prompts. Add a
-- plain-text name column to assignments and populate it from Canvas in both
-- poll-canvas (insertAssignmentRow) and ingest-course (upsertAssignment…).
--
-- Nullable for backfill safety: existing rows created before Part 4 will be
-- filled in on the next poll-canvas cycle, or by the next ingest-course run.
alter table assignments add column if not exists name text;
