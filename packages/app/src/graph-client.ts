import { ConfidentialClientApplication, type AccountInfo } from "@azure/msal-node";
import { createSupabase, decrypt, encrypt, type Env } from "@handler/shared";

// ---------------------------------------------------------------------------
// Microsoft Graph client — runtime side.
//
// Token flow:
//   1. Read the encrypted payload from oauth_tokens (provider='microsoft').
//      The payload holds a serialized MSAL token cache, the authenticated
//      account's homeAccountId, and the scopes originally requested.
//   2. Rehydrate a ConfidentialClientApplication with that cache.
//   3. acquireTokenSilent — MSAL uses the cached refresh token to mint a
//      fresh access token when the current one is near expiry.
//   4. Re-serialize the (possibly updated) cache back into oauth_tokens.
//
// The app never stores a bare refresh token of its own — MSAL owns the
// refresh lifecycle. All we do is persist/restore its cache.
// ---------------------------------------------------------------------------

export const GRAPH_BASE = "https://graph.microsoft.com/v1.0";

interface StoredMicrosoftToken {
  cache: string;
  account: {
    homeAccountId: string;
    username: string;
    tenantId: string;
  } | null;
  scopes: string[];
}

function buildMsal(env: Env): ConfidentialClientApplication {
  // These vars are always present when this function is reached —
  // callers are guarded by hasMicrosoftConfig().
  return new ConfidentialClientApplication({
    auth: {
      clientId: env.MICROSOFT_CLIENT_ID!,
      clientSecret: env.MICROSOFT_CLIENT_SECRET!,
      authority: `https://login.microsoftonline.com/${env.MICROSOFT_TENANT_ID!}`,
    },
  });
}

async function loadStoredToken(): Promise<StoredMicrosoftToken> {
  const supabase = createSupabase();
  const { data, error } = await supabase
    .from("oauth_tokens")
    .select("encrypted_token")
    .eq("provider", "microsoft")
    .maybeSingle();
  if (error) throw new Error(`load microsoft token: ${error.message}`);
  if (!data?.encrypted_token) {
    throw new Error(
      "No Microsoft Graph token stored. Run `npm run setup` to authorize Outlook access.",
    );
  }
  const parsed = JSON.parse(decrypt(data.encrypted_token)) as Partial<StoredMicrosoftToken>;
  if (!parsed.cache || !Array.isArray(parsed.scopes)) {
    throw new Error(
      "Stored Microsoft token is missing MSAL cache data. Re-run `npm run setup`.",
    );
  }
  return {
    cache: parsed.cache,
    account: parsed.account ?? null,
    scopes: parsed.scopes,
  };
}

async function saveStoredToken(stored: StoredMicrosoftToken): Promise<void> {
  const supabase = createSupabase();
  const payload = encrypt(JSON.stringify(stored));
  const { error } = await supabase
    .from("oauth_tokens")
    .upsert(
      { provider: "microsoft", encrypted_token: payload, updated_at: new Date().toISOString() },
      { onConflict: "provider" },
    );
  if (error) throw new Error(`save microsoft token: ${error.message}`);
}

/**
 * Get a fresh Microsoft Graph access token, using MSAL's silent refresh
 * flow. Throws if no stored token or if refresh fails (token revoked).
 */
export async function getGraphAccessToken(env: Env): Promise<string> {
  const stored = await loadStoredToken();
  const msal = buildMsal(env);
  const tokenCache = msal.getTokenCache();
  tokenCache.deserialize(stored.cache);

  const account: AccountInfo | null = stored.account
    ? await tokenCache.getAccountByHomeId(stored.account.homeAccountId)
    : null;
  const fallback = account ?? (await tokenCache.getAllAccounts())[0] ?? null;
  if (!fallback) {
    throw new Error(
      "Microsoft token cache has no account. Re-run `npm run setup`.",
    );
  }

  const result = await msal.acquireTokenSilent({
    account: fallback,
    scopes: stored.scopes,
  });
  if (!result?.accessToken) {
    throw new Error("acquireTokenSilent returned no access token");
  }

  // Persist the cache back — MSAL may have rotated the refresh token.
  const updatedCache = tokenCache.serialize();
  if (updatedCache !== stored.cache) {
    await saveStoredToken({
      cache: updatedCache,
      account: stored.account,
      scopes: stored.scopes,
    });
  }

  return result.accessToken;
}

export interface GraphFetchInit {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  /** If true and the endpoint returns 404, return null instead of throwing. */
  allow404?: boolean;
}

/**
 * Call a Microsoft Graph endpoint. `pathOrUrl` may be a path like
 * `/me/messages/{id}` or an absolute `https://graph.microsoft.com/...` URL
 * (as received in webhook notifications).
 */
export async function graphFetch<T = unknown>(
  env: Env,
  pathOrUrl: string,
  init: GraphFetchInit = {},
): Promise<T | null> {
  const accessToken = await getGraphAccessToken(env);
  const url = pathOrUrl.startsWith("http")
    ? pathOrUrl
    : `${GRAPH_BASE}${pathOrUrl.startsWith("/") ? pathOrUrl : `/${pathOrUrl}`}`;

  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
    ...init.headers,
  };
  let body: string | undefined;
  if (init.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(init.body);
  }

  const res = await fetch(url, { method: init.method ?? "GET", headers, body });
  if (res.status === 404 && init.allow404) return null;
  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    throw new Error(
      `Graph ${init.method ?? "GET"} ${url} failed: ${res.status} ${res.statusText} — ${errBody.slice(0, 400)}`,
    );
  }
  if (res.status === 204) return null;
  const text = await res.text();
  if (!text) return null;
  return JSON.parse(text) as T;
}
