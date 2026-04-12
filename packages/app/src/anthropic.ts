import Anthropic from "@anthropic-ai/sdk";
import type { Env } from "@handler/shared";

// Sonnet wrapper. Non-streaming, full response awaited. Concise system prompts.

const MODEL = "claude-sonnet-4-5";
const DEFAULT_MAX_TOKENS = 4096;

let cached: Anthropic | null = null;

function client(env: Env): Anthropic {
  if (cached) return cached;
  cached = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  return cached;
}

export interface SonnetCallOptions {
  system: string;
  user: string;
  maxTokens?: number;
}

/** Call Sonnet and return the concatenated text content of the response. */
export async function callSonnet(env: Env, opts: SonnetCallOptions): Promise<string> {
  const anthropic = client(env);
  const res = await anthropic.messages.create({
    model: MODEL,
    max_tokens: opts.maxTokens ?? DEFAULT_MAX_TOKENS,
    system: opts.system,
    messages: [{ role: "user", content: opts.user }],
  });
  return res.content
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("")
    .trim();
}

/**
 * Call Sonnet expecting a single JSON object back. Extracts the first `{…}` /
 * `[…]` block so minor preamble ("Here is the JSON:") doesn't break parsing.
 * Throws if no JSON can be parsed.
 */
export async function callSonnetJson<T = unknown>(
  env: Env,
  opts: SonnetCallOptions,
): Promise<T> {
  const text = await callSonnet(env, opts);
  const parsed = extractJson(text);
  if (parsed === undefined) {
    throw new Error(`Sonnet response was not valid JSON: ${text.slice(0, 500)}`);
  }
  return parsed as T;
}

function extractJson(text: string): unknown {
  // Try the whole string first.
  try {
    return JSON.parse(text);
  } catch {
    // Fall through to bracket-scanning.
  }
  // Find the first balanced {..} or [..] block.
  for (const open of ["{", "["] as const) {
    const start = text.indexOf(open);
    if (start === -1) continue;
    const close = open === "{" ? "}" : "]";
    let depth = 0;
    let inString = false;
    let escape = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (escape) {
        escape = false;
        continue;
      }
      if (ch === "\\") {
        escape = true;
        continue;
      }
      if (ch === '"') {
        inString = !inString;
        continue;
      }
      if (inString) continue;
      if (ch === open) depth++;
      else if (ch === close) {
        depth--;
        if (depth === 0) {
          const slice = text.slice(start, i + 1);
          try {
            return JSON.parse(slice);
          } catch {
            break;
          }
        }
      }
    }
  }
  return undefined;
}
