import { google } from "googleapis";
import type { Env } from "@handler/shared";
import { captureOAuthCode } from "./oauth-callback.js";
import { storeEncryptedToken } from "./token-store.js";

const SCOPES = ["https://www.googleapis.com/auth/calendar"];

export async function runGoogleOAuth(env: Env): Promise<void> {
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

  console.log(`        open this URL in a browser to authorize Google Calendar:\n        ${authUrl}`);

  const code = await captureOAuthCode(env.GOOGLE_REDIRECT_URI);

  const { tokens } = await client.getToken(code);
  if (!tokens.refresh_token) {
    throw new Error(
      "Google did not return a refresh token. Revoke the app at myaccount.google.com/permissions and retry.",
    );
  }

  await storeEncryptedToken("google", tokens);
}
