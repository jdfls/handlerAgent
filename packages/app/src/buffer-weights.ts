import type { SupabaseClient } from "@supabase/supabase-js";

// Random weighted buffer days for assignment deadlines.
// Weights come from the `buffer_config` table (seeded in 0001_init.sql) and
// fall back to the CLAUDE.md default distribution if the row is missing.

const DEFAULT_WEIGHTS: Record<string, number> = {
  "0": 0.4,
  "1": 0.3,
  "2": 0.2,
  "3": 0.1,
};

let cachedWeights: Record<string, number> | null = null;

async function loadWeights(supabase: SupabaseClient): Promise<Record<string, number>> {
  if (cachedWeights) return cachedWeights;
  const { data, error } = await supabase
    .from("buffer_config")
    .select("weights_json")
    .limit(1)
    .maybeSingle();
  if (error) {
    console.warn("[buffer] could not load weights, using defaults:", error.message);
    cachedWeights = DEFAULT_WEIGHTS;
    return cachedWeights;
  }
  const weights = (data?.weights_json as Record<string, number> | null) ?? DEFAULT_WEIGHTS;
  cachedWeights = weights;
  return weights;
}

/** Draw a random integer number of buffer days from the configured weights. */
export async function pickBufferDays(supabase: SupabaseClient): Promise<number> {
  const weights = await loadWeights(supabase);
  const entries = Object.entries(weights).map(([k, v]) => [Number(k), v] as const);
  const total = entries.reduce((s, [, v]) => s + v, 0);
  if (total <= 0) return 0;
  let roll = Math.random() * total;
  for (const [days, weight] of entries) {
    roll -= weight;
    if (roll <= 0) return days;
  }
  return entries[entries.length - 1]?.[0] ?? 0;
}
