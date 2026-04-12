import { createSupabase, decrypt, encrypt, type Env } from "@handler/shared";

// ---------------------------------------------------------------------------
// Google Calendar client — runtime side.
//
// Token flow:
//   1. Read the encrypted payload from oauth_tokens (provider='google'). The
//      payload is the full `tokens` object returned by googleapis at setup
//      time: { access_token, refresh_token, expiry_date, token_type, scope }.
//   2. If the access_token is still valid, use it.
//   3. Otherwise POST to https://oauth2.googleapis.com/token with
//      grant_type=refresh_token and persist the refreshed payload.
//
// We deliberately avoid pulling in the heavyweight `googleapis` package in
// the runtime app — the Calendar REST surface we need is tiny, and MSAL /
// Canvas are already REST-only. Setup still uses googleapis so the stored
// token shape matches what googleapis writes.
// ---------------------------------------------------------------------------

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const CAL_BASE = "https://www.googleapis.com/calendar/v3";
const REFRESH_SKEW_MS = 60_000; // refresh a minute before actual expiry

interface StoredGoogleToken {
  access_token: string;
  refresh_token: string;
  expiry_date?: number; // ms since epoch
  token_type?: string;
  scope?: string;
}

async function loadStoredToken(): Promise<StoredGoogleToken> {
  const supabase = createSupabase();
  const { data, error } = await supabase
    .from("oauth_tokens")
    .select("encrypted_token")
    .eq("provider", "google")
    .maybeSingle();
  if (error) throw new Error(`load google token: ${error.message}`);
  if (!data?.encrypted_token) {
    throw new Error(
      "No Google token stored. Run `npm run setup` to authorize Google Calendar.",
    );
  }
  const parsed = JSON.parse(decrypt(data.encrypted_token)) as Partial<StoredGoogleToken>;
  if (!parsed.refresh_token) {
    throw new Error(
      "Stored Google token has no refresh_token. Re-run `npm run setup`.",
    );
  }
  return {
    access_token: parsed.access_token ?? "",
    refresh_token: parsed.refresh_token,
    expiry_date: parsed.expiry_date,
    token_type: parsed.token_type,
    scope: parsed.scope,
  };
}

async function saveStoredToken(token: StoredGoogleToken): Promise<void> {
  const supabase = createSupabase();
  const payload = encrypt(JSON.stringify(token));
  const { error } = await supabase
    .from("oauth_tokens")
    .upsert(
      { provider: "google", encrypted_token: payload, updated_at: new Date().toISOString() },
      { onConflict: "provider" },
    );
  if (error) throw new Error(`save google token: ${error.message}`);
}

async function refreshAccessToken(
  env: Env,
  token: StoredGoogleToken,
): Promise<StoredGoogleToken> {
  const body = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    client_secret: env.GOOGLE_CLIENT_SECRET,
    refresh_token: token.refresh_token,
    grant_type: "refresh_token",
  });
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    throw new Error(
      `Google token refresh failed: ${res.status} ${res.statusText} — ${errBody.slice(0, 300)}`,
    );
  }
  const data = (await res.json()) as {
    access_token: string;
    expires_in: number;
    token_type?: string;
    scope?: string;
  };
  const updated: StoredGoogleToken = {
    refresh_token: token.refresh_token,
    access_token: data.access_token,
    expiry_date: Date.now() + data.expires_in * 1000,
    token_type: data.token_type ?? token.token_type,
    scope: data.scope ?? token.scope,
  };
  await saveStoredToken(updated);
  return updated;
}

export async function getGoogleAccessToken(env: Env): Promise<string> {
  let token = await loadStoredToken();
  const expired =
    !token.access_token ||
    !token.expiry_date ||
    token.expiry_date - Date.now() < REFRESH_SKEW_MS;
  if (expired) {
    token = await refreshAccessToken(env, token);
  }
  return token.access_token;
}

interface CalendarFetchInit {
  method?: string;
  body?: unknown;
}

async function calendarFetch<T>(
  env: Env,
  pathOrUrl: string,
  init: CalendarFetchInit = {},
): Promise<T> {
  const accessToken = await getGoogleAccessToken(env);
  const url = pathOrUrl.startsWith("http") ? pathOrUrl : `${CAL_BASE}${pathOrUrl}`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
  };
  let body: string | undefined;
  if (init.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(init.body);
  }
  const res = await fetch(url, { method: init.method ?? "GET", headers, body });
  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    throw new Error(
      `Google Calendar ${init.method ?? "GET"} ${url} failed: ${res.status} ${res.statusText} — ${errBody.slice(0, 400)}`,
    );
  }
  const text = await res.text();
  if (!text) return null as unknown as T;
  return JSON.parse(text) as T;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface CalendarEventTime {
  dateTime?: string;
  date?: string; // all-day events
  timeZone?: string;
}

export interface CalendarEvent {
  id: string;
  summary?: string;
  description?: string;
  start: CalendarEventTime;
  end: CalendarEventTime;
  status?: string;
  transparency?: string; // "opaque" (busy) | "transparent" (free)
}

export interface NewCalendarEvent {
  summary: string;
  description?: string;
  start: { dateTime: string; timeZone: string };
  end: { dateTime: string; timeZone: string };
}

interface CalendarListResponse {
  items?: CalendarEvent[];
  nextPageToken?: string;
}

// ---------------------------------------------------------------------------
// API surface used by schedule-task
// ---------------------------------------------------------------------------

/**
 * List all events on the primary calendar overlapping [timeMin, timeMax].
 * `singleEvents=true` expands recurring events so each instance appears
 * individually — that's what we want for free-slot computation.
 */
export async function listCalendarEvents(
  env: Env,
  timeMin: Date,
  timeMax: Date,
): Promise<CalendarEvent[]> {
  const out: CalendarEvent[] = [];
  let pageToken: string | undefined;
  do {
    const qs = new URLSearchParams({
      timeMin: timeMin.toISOString(),
      timeMax: timeMax.toISOString(),
      singleEvents: "true",
      orderBy: "startTime",
      maxResults: "2500",
    });
    if (pageToken) qs.set("pageToken", pageToken);
    const page = await calendarFetch<CalendarListResponse>(
      env,
      `/calendars/primary/events?${qs.toString()}`,
    );
    if (page?.items) out.push(...page.items);
    pageToken = page?.nextPageToken ?? undefined;
  } while (pageToken);
  // Drop cancelled instances — Google still returns them in ranges spanning
  // deletions of recurring events.
  return out.filter((e) => e.status !== "cancelled");
}

/** Insert an event into the primary calendar. Returns the created event. */
export async function createCalendarEvent(
  env: Env,
  event: NewCalendarEvent,
): Promise<CalendarEvent> {
  return calendarFetch<CalendarEvent>(env, `/calendars/primary/events`, {
    method: "POST",
    body: event,
  });
}

/** Patch (partial update) an event on the primary calendar. Returns the updated event. */
export async function updateCalendarEvent(
  env: Env,
  eventId: string,
  patch: Partial<NewCalendarEvent>,
): Promise<CalendarEvent> {
  return calendarFetch<CalendarEvent>(
    env,
    `/calendars/primary/events/${encodeURIComponent(eventId)}`,
    { method: "PATCH", body: patch },
  );
}

/** Delete an event from the primary calendar. 404 → ignored. */
export async function deleteCalendarEvent(env: Env, eventId: string): Promise<void> {
  try {
    await calendarFetch<null>(env, `/calendars/primary/events/${encodeURIComponent(eventId)}`, {
      method: "DELETE",
    });
  } catch (err) {
    if (err instanceof Error && /\b404\b/.test(err.message)) return;
    throw err;
  }
}
