import type { Request, Response } from "express";
import { Router } from "express";
import { google } from "googleapis";
import { encrypt, createSupabase, type Env } from "@handler/shared";

// ---------------------------------------------------------------------------
// Admin — Google OAuth flow, browser-initiated.
//
// GET /admin/oauth/google          → redirect to Google consent screen
// GET /admin/oauth/google/callback → exchange code, store encrypted tokens
//
// GOOGLE_REDIRECT_URI must be set to:
//   https://<your-railway-app>.up.railway.app/admin/oauth/google/callback
// and registered as an authorized redirect URI in the Google Cloud Console.
// ---------------------------------------------------------------------------

const SCOPES = ["https://www.googleapis.com/auth/calendar"];

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function successPage(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>Google Calendar Authorized</title></head>
<body>
<h2>Google Calendar Authorized</h2>
<p>Tokens stored successfully. Handler can now write to Google Calendar.</p>
<p>You can close this tab.</p>
</body>
</html>`;
}

function errorPage(message: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>Google OAuth Error</title></head>
<body>
<h2>Google OAuth Error</h2>
<p>${escapeHtml(message)}</p>
</body>
</html>`;
}

export function createAdminOAuthRouter(env: Env): Router {
  const router = Router();

  /** GET /admin/oauth/google — redirect browser to Google's consent screen. */
  router.get("/admin/oauth/google", (_req: Request, res: Response): void => {
    const client = new google.auth.OAuth2(
      env.GOOGLE_CLIENT_ID,
      env.GOOGLE_CLIENT_SECRET,
      env.GOOGLE_REDIRECT_URI,
    );
    const authUrl = client.generateAuthUrl({
      access_type: "offline",
      prompt: "consent",
      scope: SCOPES,
    });
    res.redirect(authUrl);
  });

  /** GET /admin/oauth/google/callback — exchange code, persist encrypted tokens. */
  router.get("/admin/oauth/google/callback", (req: Request, res: Response): void => {
    void handleGoogleCallback(env, req, res);
  });

  return router;
}

async function handleGoogleCallback(env: Env, req: Request, res: Response): Promise<void> {
  const { code, error } = req.query as Record<string, string | undefined>;

  if (error) {
    res.status(400).type("text/html").send(errorPage(`Authorization denied: ${error}`));
    return;
  }

  if (!code || typeof code !== "string") {
    res.status(400).type("text/html").send(errorPage("Missing authorization code."));
    return;
  }

  const client = new google.auth.OAuth2(
    env.GOOGLE_CLIENT_ID,
    env.GOOGLE_CLIENT_SECRET,
    env.GOOGLE_REDIRECT_URI,
  );

  let tokens: import("googleapis").Auth.Credentials;
  try {
    const result = await client.getToken(code);
    tokens = result.tokens;
  } catch (err) {
    console.error("[admin-oauth/google] token exchange failed:", err);
    res.status(500).type("text/html").send(errorPage("Failed to exchange authorization code for tokens."));
    return;
  }

  if (!tokens.refresh_token) {
    res.status(400).type("text/html").send(
      errorPage(
        "Google did not return a refresh token. " +
          "Revoke the app at myaccount.google.com/permissions and visit /admin/oauth/google again.",
      ),
    );
    return;
  }

  try {
    const supabase = createSupabase();
    const payload = encrypt(JSON.stringify(tokens));
    const { error: dbError } = await supabase
      .from("oauth_tokens")
      .upsert(
        { provider: "google", encrypted_token: payload, updated_at: new Date().toISOString() },
        { onConflict: "provider" },
      );
    if (dbError) throw new Error(dbError.message);
  } catch (err) {
    console.error("[admin-oauth/google] failed to store token:", err);
    res.status(500).type("text/html").send(errorPage("Failed to store tokens in database."));
    return;
  }

  res.type("text/html").send(successPage());
}
