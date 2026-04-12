-- Part 7 — task log page needs to display mystery block dates.
-- Store scheduled start/end directly on mystery_blocks so the task log
-- can render "Unrevealed Block — [date]" without a Google Calendar API call.

alter table mystery_blocks
  add column if not exists scheduled_start timestamptz,
  add column if not exists scheduled_end timestamptz;
