import type { SupabaseClient } from "@supabase/supabase-js";
import { createSupabase, decrypt, type Env } from "@handler/shared";
import { deleteCalendarEvent, updateCalendarEvent } from "./google-calendar.js";

// ---------------------------------------------------------------------------
// Reveal API — Part 5.
//
// Consumed by the task log page. A single reveal action:
//   1. Validates that the target mystery block exists and is unrevealed.
//   2. Checks the user has at least one unspent, unexpired token.
//   3. Marks the token as spent (pointing at this mystery block).
//   4. Marks the mystery block as revealed.
//   5. Calendar action:
//      - Fake block → delete the Google Calendar event.
//      - Real block → update the event with actual exam details.
//   6. Runs token expiry: any token whose originating assignment's mystery
//      blocks are ALL resolved (revealed or exam date passed) gets expired.
//
// Tokens are fungible — a token minted from exam A can reveal a mystery
// block belonging to exam B.
// ---------------------------------------------------------------------------

export interface RevealResult {
  ok: true;
  mysteryBlockId: string;
  wasReal: boolean;
  /** Only present when the revealed block was real. */
  examDetails?: {
    course: string;
    time: string;
    location: string;
  };
  tokenBalance: number;
}

export interface RevealError {
  ok: false;
  error: string;
  code: "NOT_FOUND" | "ALREADY_REVEALED" | "NO_TOKENS" | "INTERNAL";
}

export type RevealResponse = RevealResult | RevealError;

interface MysteryBlockRow {
  id: string;
  assignment_id: string;
  calendar_event_id: string | null;
  is_real: boolean;
  revealed: boolean;
}

interface TokenRow {
  id: string;
  originating_assignment_id: string;
  spent: boolean;
  expired: boolean;
}

export async function revealMysteryBlock(
  env: Env,
  mysteryBlockId: string,
): Promise<RevealResponse> {
  const supabase = createSupabase();

  // 1. Load the target mystery block.
  const { data: mbData, error: mbErr } = await supabase
    .from("mystery_blocks")
    .select("id, assignment_id, calendar_event_id, is_real, revealed")
    .eq("id", mysteryBlockId)
    .maybeSingle();
  if (mbErr) {
    return { ok: false, error: "Database error", code: "INTERNAL" };
  }
  const block = mbData as MysteryBlockRow | null;
  if (!block) {
    return { ok: false, error: "Mystery block not found", code: "NOT_FOUND" };
  }
  if (block.revealed) {
    return { ok: false, error: "Block already revealed", code: "ALREADY_REVEALED" };
  }

  // 2. Find an available token (unspent + unexpired).
  const { data: tokenData, error: tokenErr } = await supabase
    .from("exam_reveal_tokens")
    .select("id, originating_assignment_id, spent, expired")
    .eq("spent", false)
    .eq("expired", false)
    .limit(1)
    .maybeSingle();
  if (tokenErr) {
    return { ok: false, error: "Database error", code: "INTERNAL" };
  }
  const token = tokenData as TokenRow | null;
  if (!token) {
    return { ok: false, error: "No reveal tokens available", code: "NO_TOKENS" };
  }

  // 3. Spend the token.
  const { error: spendErr } = await supabase
    .from("exam_reveal_tokens")
    .update({ spent: true, spent_on_mystery_block_id: mysteryBlockId })
    .eq("id", token.id);
  if (spendErr) {
    return { ok: false, error: "Failed to spend token", code: "INTERNAL" };
  }

  // 4. Mark the mystery block as revealed.
  const { error: revealErr } = await supabase
    .from("mystery_blocks")
    .update({ revealed: true })
    .eq("id", block.id);
  if (revealErr) {
    // Attempt to roll back token spend.
    await supabase
      .from("exam_reveal_tokens")
      .update({ spent: false, spent_on_mystery_block_id: null })
      .eq("id", token.id);
    return { ok: false, error: "Failed to reveal block", code: "INTERNAL" };
  }

  // 5. Calendar action.
  let examDetails: RevealResult["examDetails"];
  if (block.is_real) {
    // Real block — update calendar event with actual exam info.
    examDetails = await revealRealBlock(env, supabase, block);
  } else {
    // Fake block — delete the calendar event.
    await revealFakeBlock(env, block);
  }

  // 6. Run token expiry check.
  await expireResolvedTokens(supabase);

  // 7. Compute remaining token balance for the response.
  const balance = await getTokenBalance(supabase);

  return {
    ok: true,
    mysteryBlockId: block.id,
    wasReal: block.is_real,
    examDetails,
    tokenBalance: balance,
  };
}

// ---------------------------------------------------------------------------
// Calendar actions
// ---------------------------------------------------------------------------

async function revealRealBlock(
  env: Env,
  supabase: SupabaseClient,
  block: MysteryBlockRow,
): Promise<RevealResult["examDetails"]> {
  // Load the assignment + course to build exam details.
  const { data: assignData } = await supabase
    .from("assignments")
    .select("id, course_id, name, description, real_deadline")
    .eq("id", block.assignment_id)
    .maybeSingle();

  if (!assignData) {
    console.warn(
      `[reveal] could not load assignment ${block.assignment_id} for real block details`,
    );
    return undefined;
  }

  const { data: courseData } = await supabase
    .from("courses")
    .select("course_code, course_name")
    .eq("id", assignData.course_id)
    .maybeSingle();

  const courseName = courseData
    ? `${courseData.course_code} — ${courseData.course_name}`
    : "Unknown Course";

  let examTime = "See course page for details";
  try {
    examTime = new Date(decrypt(assignData.real_deadline)).toLocaleString(
      "en-CA",
      { timeZone: "America/Toronto" },
    );
  } catch {
    // If decryption fails, leave the generic message.
  }

  // Extract location from assignment description if available.
  const location = extractLocation(assignData.description) ?? "See course page for details";

  const details = {
    course: courseName,
    time: examTime,
    location,
  };

  // Update the Google Calendar event with real exam info.
  if (block.calendar_event_id) {
    const examName = assignData.name ?? "Exam";
    try {
      await updateCalendarEvent(env, block.calendar_event_id, {
        summary: `[E] ${courseData?.course_code ?? "EXAM"} — ${examName}`,
        description: [
          `Course: ${courseName}`,
          `Time: ${examTime}`,
          `Location: ${location}`,
        ].join("\n"),
      });
    } catch (err) {
      console.error(
        `[reveal] updateCalendarEvent failed for ${block.calendar_event_id}:`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  return details;
}

async function revealFakeBlock(env: Env, block: MysteryBlockRow): Promise<void> {
  if (!block.calendar_event_id) return;
  try {
    await deleteCalendarEvent(env, block.calendar_event_id);
  } catch (err) {
    console.error(
      `[reveal] deleteCalendarEvent failed for fake block ${block.calendar_event_id}:`,
      err instanceof Error ? err.message : err,
    );
  }
}

// ---------------------------------------------------------------------------
// Token expiry
// ---------------------------------------------------------------------------

/**
 * Expire tokens whose originating assignment's mystery blocks are all
 * resolved. A mystery block is "resolved" when it is revealed=true.
 *
 * Called after every reveal action.
 */
async function expireResolvedTokens(supabase: SupabaseClient): Promise<void> {
  // Find all unspent, unexpired tokens.
  const { data: tokens, error: tokErr } = await supabase
    .from("exam_reveal_tokens")
    .select("id, originating_assignment_id")
    .eq("expired", false);
  if (tokErr || !tokens || tokens.length === 0) return;

  // Group by originating assignment.
  const assignmentIds = [
    ...new Set(tokens.map((t: { originating_assignment_id: string }) => t.originating_assignment_id)),
  ];

  for (const assignmentId of assignmentIds) {
    // Check if ALL mystery blocks for this assignment are resolved.
    const { data: blocks, error: blkErr } = await supabase
      .from("mystery_blocks")
      .select("id, revealed")
      .eq("assignment_id", assignmentId);
    if (blkErr || !blocks || blocks.length === 0) continue;

    const allResolved = blocks.every(
      (b: { revealed: boolean }) => b.revealed === true,
    );
    if (!allResolved) continue;

    // Expire all tokens originating from this assignment.
    const tokenIds = tokens
      .filter((t: { originating_assignment_id: string }) => t.originating_assignment_id === assignmentId)
      .map((t: { id: string }) => t.id);
    if (tokenIds.length === 0) continue;

    const { error: expErr } = await supabase
      .from("exam_reveal_tokens")
      .update({ expired: true })
      .in("id", tokenIds);
    if (expErr) {
      console.warn(
        `[reveal] expire tokens for assignment ${assignmentId} failed:`,
        expErr.message,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Token balance
// ---------------------------------------------------------------------------

export async function getTokenBalance(supabase: SupabaseClient): Promise<number> {
  const { count, error } = await supabase
    .from("exam_reveal_tokens")
    .select("id", { count: "exact", head: true })
    .eq("spent", false)
    .eq("expired", false);
  if (error) {
    console.warn(`[reveal] getTokenBalance failed: ${error.message}`);
    return 0;
  }
  return count ?? 0;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Simple heuristic to extract a location from assignment description HTML.
 * Looks for patterns like "Location: ...", "Room: ...", "EX 100", etc.
 */
function extractLocation(description: string | null): string | null {
  if (!description) return null;
  const plain = description
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();

  // Try explicit location/room patterns.
  const patterns = [
    /(?:location|room|venue|place)\s*[:]\s*([^\n,.;]{3,60})/i,
    /\b([A-Z]{2,4}\s+\d{2,4}[A-Z]?)\b/, // e.g. "EX 100", "BA 1170"
  ];
  for (const re of patterns) {
    const m = re.exec(plain);
    if (m?.[1]) return m[1].trim();
  }
  return null;
}
