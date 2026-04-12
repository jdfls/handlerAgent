// ---------------------------------------------------------------------------
// Planning-window helpers for schedule-task.
//
// All scheduling happens in the user's local timezone (America/Toronto for
// UofT). The CLAUDE.md spec restricts chunks to the waking window
//   09:00 – 01:00 (next calendar day)
// and requires a 1-hour buffer from every existing calendar event.
//
// This module exposes pure functions that:
//   * compute a wall-clock moment in a given IANA timezone as a UTC Date,
//     handling DST correctly via Intl.DateTimeFormat,
//   * generate the list of [09:00 → 01:00 next day] waking windows inside
//     a planning range,
//   * subtract buffered busy intervals from those waking windows to produce
//     the final list of free slots Sonnet is allowed to schedule into.
//
// The algorithm is deliberately event-driven rather than minute-bucketed so
// it scales with the number of events, not the length of the planning window.
// ---------------------------------------------------------------------------

export interface Interval {
  start: Date;
  end: Date;
}

const MS_PER_HOUR = 60 * 60 * 1000;
const MS_PER_DAY = 24 * MS_PER_HOUR;

/**
 * Convert `(year, month, day, hour, minute)` expressed in the given IANA
 * timezone into a UTC Date. Accounts for DST by computing the offset Intl
 * would apply at that wall-clock moment.
 */
export function zonedDate(
  year: number,
  month: number, // 1-12
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): Date {
  // Start with a naive UTC interpretation — if the tz had zero offset, this
  // would already be correct.
  const naiveUtc = Date.UTC(year, month - 1, day, hour, minute, 0);
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const parts = formatter.formatToParts(new Date(naiveUtc));
  const get = (type: string): number =>
    Number(parts.find((p) => p.type === type)?.value ?? "0");
  const asZoned = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    // Intl returns "24" for midnight in en-US hour12:false — normalise.
    get("hour") % 24,
    get("minute"),
    get("second"),
  );
  const offset = asZoned - naiveUtc;
  return new Date(naiveUtc - offset);
}

/**
 * Return the local (y, m, d) calendar date of a Date inside the given tz.
 */
export function zonedYMD(
  date: Date,
  timeZone: string,
): { year: number; month: number; day: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  return {
    year: Number(parts.find((p) => p.type === "year")?.value ?? "0"),
    month: Number(parts.find((p) => p.type === "month")?.value ?? "0"),
    day: Number(parts.find((p) => p.type === "day")?.value ?? "0"),
  };
}

/**
 * Generate the sequence of waking windows [09:00 day D → 01:00 day D+1] that
 * overlap the planning range `[from, to]`, clamped to the range. Each window
 * is returned as UTC Date bounds.
 */
export function generateWakingWindows(
  from: Date,
  to: Date,
  timeZone: string,
): Interval[] {
  if (to.getTime() <= from.getTime()) return [];
  const out: Interval[] = [];
  // Walk calendar days in tz starting from the day that contains `from`.
  let { year, month, day } = zonedYMD(from, timeZone);
  // Safety cap: never loop more than ~400 days.
  for (let i = 0; i < 400; i++) {
    const startAt9 = zonedDate(year, month, day, 9, 0, timeZone);
    // 01:00 of the following calendar day.
    const advance = new Date(Date.UTC(year, month - 1, day + 1));
    const ny = advance.getUTCFullYear();
    const nm = advance.getUTCMonth() + 1;
    const nd = advance.getUTCDate();
    const endAt1 = zonedDate(ny, nm, nd, 1, 0, timeZone);

    if (endAt1.getTime() > from.getTime() && startAt9.getTime() < to.getTime()) {
      const clampedStart = new Date(Math.max(startAt9.getTime(), from.getTime()));
      const clampedEnd = new Date(Math.min(endAt1.getTime(), to.getTime()));
      if (clampedEnd.getTime() > clampedStart.getTime()) {
        out.push({ start: clampedStart, end: clampedEnd });
      }
    }
    if (startAt9.getTime() >= to.getTime()) break;
    year = ny;
    month = nm;
    day = nd;
  }
  return out;
}

/**
 * Merge overlapping / touching intervals. Assumes input is not sorted.
 */
export function mergeIntervals(input: Interval[]): Interval[] {
  if (input.length === 0) return [];
  const sorted = [...input].sort((a, b) => a.start.getTime() - b.start.getTime());
  const out: Interval[] = [{ ...sorted[0]! }];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i]!;
    const last = out[out.length - 1]!;
    if (cur.start.getTime() <= last.end.getTime()) {
      if (cur.end.getTime() > last.end.getTime()) last.end = cur.end;
    } else {
      out.push({ ...cur });
    }
  }
  return out;
}

/**
 * Expand each busy interval by `bufferMs` on both sides — this implements
 * the "1-hour minimum buffer from all calendar events" rule from CLAUDE.md.
 */
export function bufferIntervals(intervals: Interval[], bufferMs: number): Interval[] {
  return intervals.map((iv) => ({
    start: new Date(iv.start.getTime() - bufferMs),
    end: new Date(iv.end.getTime() + bufferMs),
  }));
}

/**
 * Subtract a merged list of busy intervals from a single waking window,
 * producing the contiguous free sub-intervals.
 */
function subtractFromWindow(window: Interval, busy: Interval[]): Interval[] {
  const free: Interval[] = [];
  let cursor = window.start;
  for (const b of busy) {
    if (b.end.getTime() <= cursor.getTime()) continue;
    if (b.start.getTime() >= window.end.getTime()) break;
    if (b.start.getTime() > cursor.getTime()) {
      free.push({
        start: cursor,
        end: new Date(Math.min(b.start.getTime(), window.end.getTime())),
      });
    }
    if (b.end.getTime() > cursor.getTime()) {
      cursor = new Date(Math.min(b.end.getTime(), window.end.getTime()));
    }
    if (cursor.getTime() >= window.end.getTime()) break;
  }
  if (cursor.getTime() < window.end.getTime()) {
    free.push({ start: cursor, end: window.end });
  }
  return free;
}

/**
 * Compute free scheduling slots inside the planning range, honouring:
 *   * the 09:00–01:00 waking window
 *   * a symmetric `bufferMs` pad around every busy interval
 *   * a minimum slot duration
 */
export function computeFreeSlots(
  from: Date,
  to: Date,
  busyEvents: Interval[],
  options: { timeZone: string; bufferMs: number; minSlotMs: number },
): Interval[] {
  const waking = generateWakingWindows(from, to, options.timeZone);
  if (waking.length === 0) return [];
  const buffered = mergeIntervals(bufferIntervals(busyEvents, options.bufferMs));
  const free: Interval[] = [];
  for (const w of waking) {
    for (const slot of subtractFromWindow(w, buffered)) {
      if (slot.end.getTime() - slot.start.getTime() >= options.minSlotMs) {
        free.push(slot);
      }
    }
  }
  return free;
}
