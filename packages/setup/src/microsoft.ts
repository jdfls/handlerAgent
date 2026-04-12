import { ConfidentialClientApplication } from "@azure/msal-node";
import type { Env } from "@handler/shared";
import { captureOAuthCode } from "./oauth-callback.js";
import { storeEncryptedToken } from "./token-store.js";

// Scopes requested at consent time. `offline_access` is what gets us the
// refresh token that MSAL stores in its token cache — without it, silent
// renewal at runtime is impossible.
const SCOPES = [
  "offline_access",
  "User.Read",
  "Mail.Read",
  "MailboxSettings.Read",
];

export async function runMicrosoftOAuth(env: Env): Promise<void> {
  // These vars must be set before running setup. The non-null assertions are
  // safe here — setup is invoked deliberately when configuring Outlook access.
  const msal = new ConfidentialClientApplication({
    auth: {
      clientId: env.MICROSOFT_CLIENT_ID!,
      clientSecret: env.MICROSOFT_CLIENT_SECRET!,
      authority: `https://login.microsoftonline.com/${env.MICROSOFT_TENANT_ID!}`,
    },
  });

  const authUrl = await msal.getAuthCodeUrl({
    scopes: SCOPES,
    redirectUri: env.MICROSOFT_REDIRECT_URI!,
    prompt: "select_account",
  });

  console.log(`        open this URL in a browser to authorize Microsoft Graph:\n        ${authUrl}`);

  const code = await captureOAuthCode(env.MICROSOFT_REDIRECT_URI!);

  const result = await msal.acquireTokenByCode({
    code,
    scopes: SCOPES,
    redirectUri: env.MICROSOFT_REDIRECT_URI!,
  });

  if (!result) {
    throw new Error("Microsoft token exchange returned no result");
  }

  // Serialize the whole MSAL token cache so the app can rehydrate it at
  // runtime and call acquireTokenSilent for refresh. We also record the
  // account identity (homeAccountId) so we don't have to guess which cached
  // account to use.
  const serializedCache = msal.getTokenCache().serialize();

  await storeEncryptedToken("microsoft", {
    cache: serializedCache,
    account: result.account
      ? {
          homeAccountId: result.account.homeAccountId,
          username: result.account.username,
          tenantId: result.account.tenantId,
        }
      : null,
    scopes: SCOPES,
  });
}
