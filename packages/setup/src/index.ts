import { loadEnv } from "@handler/shared";
import { runMigrations } from "./migrate.js";
import { verifyCanvas } from "./canvas.js";
import { runMicrosoftOAuth } from "./microsoft.js";
import { runGoogleOAuth } from "./google.js";

async function main(): Promise<void> {
  const env = loadEnv();

  console.log("Handler setup");
  console.log("=============\n");

  console.log("[1/4] Applying Supabase migrations…");
  await runMigrations(env);
  console.log("      ok\n");

  console.log("[2/4] Verifying Canvas API connectivity…");
  await verifyCanvas(env);
  console.log("      ok\n");

  console.log("[3/4] Microsoft Graph OAuth…");
  await runMicrosoftOAuth(env);
  console.log("      ok\n");

  console.log("[4/4] Google Calendar OAuth…");
  await runGoogleOAuth(env);
  console.log("      ok\n");

  console.log("Setup complete. Tokens stored (encrypted) in Supabase `oauth_tokens`.");
}

main().catch((err) => {
  console.error("\nSetup failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
