import { config as loadDotenv } from "dotenv";
import { z } from "zod";

// Load .env once per process. Subsequent calls are no-ops.
let dotenvLoaded = false;
function ensureDotenv(): void {
  if (dotenvLoaded) return;
  loadDotenv();
  dotenvLoaded = true;
}

const EnvSchema = z.object({
  // Canvas
  CANVAS_API_TOKEN: z.string().min(1),
  CANVAS_API_BASE: z.string().url().default("https://q.utoronto.ca/api/v1"),

  // Microsoft Graph (optional — omit all four to disable Outlook ingestion)
  MICROSOFT_CLIENT_ID: z.string().min(1).optional(),
  MICROSOFT_CLIENT_SECRET: z.string().min(1).optional(),
  MICROSOFT_TENANT_ID: z.string().min(1).optional(),
  MICROSOFT_REDIRECT_URI: z.string().url().optional(),

  // Google
  GOOGLE_CLIENT_ID: z.string().min(1),
  GOOGLE_CLIENT_SECRET: z.string().min(1),
  GOOGLE_REDIRECT_URI: z.string().url(),

  // Telegram
  TELEGRAM_BOT_TOKEN: z.string().min(1),
  TELEGRAM_CHAT_ID: z.string().min(1),

  // Supabase
  SUPABASE_URL: z.string().url(),
  SUPABASE_SERVICE_KEY: z.string().min(1),
  DATABASE_URL: z.string().min(1),

  // Redis
  REDIS_URL: z.string().min(1),

  // Anthropic
  ANTHROPIC_API_KEY: z.string().min(1),

  // Crypto — 32-byte hex => 64 hex chars.
  ENCRYPTION_KEY: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, "ENCRYPTION_KEY must be a 32-byte hex string (64 hex chars)"),

  // Public URL for deep links.
  TASK_LOG_BASE_URL: z.string().url(),

  // HTTP server port.
  PORT: z.coerce.number().int().positive().default(3002),
});

export type Env = z.infer<typeof EnvSchema>;

/**
 * Type predicate — true when all four Microsoft Graph env vars are present.
 * Use this to guard code paths that require Outlook integration.
 */
export function hasMicrosoftConfig(
  env: Env,
): env is Env & {
  MICROSOFT_CLIENT_ID: string;
  MICROSOFT_CLIENT_SECRET: string;
  MICROSOFT_TENANT_ID: string;
  MICROSOFT_REDIRECT_URI: string;
} {
  return (
    typeof env.MICROSOFT_CLIENT_ID === "string" &&
    typeof env.MICROSOFT_CLIENT_SECRET === "string" &&
    typeof env.MICROSOFT_TENANT_ID === "string" &&
    typeof env.MICROSOFT_REDIRECT_URI === "string"
  );
}

let cached: Env | null = null;

export function loadEnv(): Env {
  if (cached) return cached;
  ensureDotenv();
  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  cached = parsed.data;
  return cached;
}
