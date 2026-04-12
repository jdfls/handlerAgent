import type { SupabaseClient } from "@supabase/supabase-js";

export type JobStatus = "started" | "success" | "failure";

/** Append a row to jobs_log. Never throws — logging must not break jobs. */
export async function logJob(
  supabase: SupabaseClient,
  jobName: string,
  status: JobStatus,
  error?: unknown,
): Promise<void> {
  try {
    const errText =
      error instanceof Error ? error.stack ?? error.message : error != null ? String(error) : null;
    const { error: dbErr } = await supabase.from("jobs_log").insert({
      job_name: jobName,
      status,
      error: errText,
    });
    if (dbErr) {
      console.warn(`[jobs-log] insert failed for ${jobName} (${status}):`, dbErr.message);
    }
  } catch (err) {
    console.warn(`[jobs-log] exception for ${jobName} (${status}):`, err);
  }
}
