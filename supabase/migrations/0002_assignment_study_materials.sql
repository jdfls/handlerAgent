-- Part 2 — study material extraction.
-- Adds columns to assignments so ingest-course / downstream jobs can record
-- what specific material Sonnet extracted for each assignment, and flag the
-- row when nothing usable could be extracted (so manual entry can be
-- requested later).

alter table assignments
  add column if not exists study_materials_json jsonb,
  add column if not exists needs_manual_material_input boolean not null default false;
