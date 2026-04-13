-- Add tracking_enabled to courses.
-- Courses default to disabled — poll-canvas will not process any assignments
-- or enqueue ingest-course until the user explicitly enables a course from
-- the /admin/courses page.

alter table courses
  add column if not exists tracking_enabled boolean not null default false;
