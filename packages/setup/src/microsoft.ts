import { ConfidentialClientApplication } from "@azure/msal-node";
import type { Env } from "@handler/shared";
import { captureOAuthCode } from "./oauth-callback.js";
import { storeEncryptedToken } from "./token-store.js";

const SCOPES = [
  "offline_access",
  "User.Read",
  "Mail.Read",
  "MailboxSettings.Read",
];

export async function runMicrosoftOAuth(env: Env): Promise<void> {
  const msal = new ConfidentialClientApplication({
    auth: {
      clientId: env.MICROSOFT_CLIENT_ID,
      clientSecret: env.MICROSOFT_CLIENT_SECRET,
      authority: `https://login.microsoftonline.com/${env.MICROSOFT_TENANT_ID}`,
    },
  });

  const authUrl = await msal.getAuthCodeUrl({
    scopes: SCOPES,
    redirectUri: env.MICROSOFT_REDIRECT_URI,
    prompt: "select_account",
  });

  console.log(`        open this URL in a browser to authorize Microsoft Graph:\n        ${authUrl}`);

  const code = await captureOAuthCode(env.MICROSOFT_REDIRECT_URI);

  const result = await msal.acquireTokenByCode({
    code,
    scopes: SCOPES,
    redirectUri: env.MICROSOFT_REDIRECT_URI,
  });

  if (!result) {
    throw new Error("Microsoft token exchange returned no result");
  }

  await storeEncryptedToken("microsoft", {
    accessToken: result.accessToken,
    expiresOn: result.expiresOn?.toISOString() ?? null,
    account: result.account
      ? {
          homeAccountId: result.account.homeAccountId,
          username: result.account.username,
          tenantId: result.account.tenantId,
        }
      : null,
    scopes: result.scopes,
  });
}
