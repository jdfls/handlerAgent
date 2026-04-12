import { randomBytes } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createSupabase, type Env } from "@handler/shared";
import { graphFetch } from "./graph-client.js";

// ---------------------------------------------------------------------------
// Microsoft Graph subscription — manages the push notification channel for
// inbox messages. Subscription metadata (id, clientState, expiration) is
// stashed in the `settings` table under a single key so the webhook handler
// and the renewal cron can both find it.
//
// Graph caps mailbox subscriptions at ~4230 minutes (~70.5 hours). Runtime
// behavior:
//   - boot / cron tick → ensureSubscription()
//   - if no stored sub, or stored sub expired → POST a new one
//   - else → PATCH to extend expiration
//   - on PATCH 404 (subscription garbage-collected by Graph) → recreate
// ---------------------------------------------------------------------------

const SETTINGS_KEY = "graph_subscription";
// Inbox messages resource. Delegated permission: Mail.Read.
const RESOURCE = "me/mailFolders('Inbox')/messages";
// Renew to 70 hours from now — just inside Graph's 4230-minute cap.
const EXPIRATION_MINUTES = 70 * 60;

export interface StoredSubscription {
  id: string;
  clientState: string;
  expirationDateTime: string;
  resource: string;
  notificationUrl: string;
}

interface GraphSubscriptionResponse {
  id: string;
  expirationDateTime: string;
  clientState?: string;
  resource?: string;
  notificationUrl?: string;
}

function webhookUrlFor(env: Env): string {
  const base = env.TASK_LOG_BASE_URL.replace(/\/+$/, "");
  return `${base}/webhooks/graph`;
}

function expirationIso(minutes = EXPIRATION_MINUTES): string {
  return new Date(Date.now() + minutes * 60_000).toISOString();
}

function randomClientState(): string {
  return randomBytes(24).toString("hex");
}

export async function loadStoredSubscription(
  supabase: SupabaseClient = createSupabase(),
): Promise<StoredSubscription | null> {
  const { data, error } = await supabase
    .from("settings")
    .select("value")
    .eq("key", SETTINGS_KEY)
    .maybeSingle();
  if (error) throw new Error(`load ${SETTINGS_KEY}: ${error.message}`);
  if (!data?.value) return null;
  try {
    return JSON.parse(data.value) as StoredSubscription;
  } catch {
    return null;
  }
}

async function saveStoredSubscription(
  supabase: SupabaseClient,
  sub: StoredSubscription,
): Promise<void> {
  const { error } = await supabase
    .from("settings")
    .upsert({ key: SETTINGS_KEY, value: JSON.stringify(sub) }, { onConflict: "key" });
  if (error) throw new Error(`save ${SETTINGS_KEY}: ${error.message}`);
}

async function clearStoredSubscription(supabase: SupabaseClient): Promise<void> {
  const { error } = await supabase.from("settings").delete().eq("key", SETTINGS_KEY);
  if (error) throw new Error(`clear ${SETTINGS_KEY}: ${error.message}`);
}

async function createSubscription(env: Env, supabase: SupabaseClient): Promise<StoredSubscription> {
  const notificationUrl = webhookUrlFor(env);
  const clientState = randomClientState();
  const body = {
    changeType: "created",
    notificationUrl,
    resource: RESOURCE,
    expirationDateTime: expirationIso(),
    clientState,
  };
  const result = await graphFetch<GraphSubscriptionResponse>(env, "/subscriptions", {
    method: "POST",
    body,
  });
  if (!result?.id) {
    throw new Error("Graph /subscriptions POST returned no subscription id");
  }
  const stored: StoredSubscription = {
    id: result.id,
    clientState,
    expirationDateTime: result.expirationDateTime,
    resource: result.resource ?? RESOURCE,
    notificationUrl: result.notificationUrl ?? notificationUrl,
  };
  await saveStoredSubscription(supabase, stored);
  console.log(
    `[graph-subscription] created ${stored.id} (expires ${stored.expirationDateTime})`,
  );
  return stored;
}

async function renewSubscription(
  env: Env,
  supabase: SupabaseClient,
  current: StoredSubscription,
): Promise<StoredSubscription | null> {
  const body = { expirationDateTime: expirationIso() };
  try {
    const result = await graphFetch<GraphSubscriptionResponse>(
      env,
      `/subscriptions/${current.id}`,
      { method: "PATCH", body, allow404: true },
    );
    if (!result) {
      // 404 — Graph has dropped the subscription. Caller will recreate.
      console.warn(
        `[graph-subscription] ${current.id} no longer exists (404); will recreate`,
      );
      return null;
    }
    const updated: StoredSubscription = {
      ...current,
      expirationDateTime: result.expirationDateTime ?? body.expirationDateTime,
    };
    await saveStoredSubscription(supabase, updated);
    console.log(
      `[graph-subscription] renewed ${updated.id} (expires ${updated.expirationDateTime})`,
    );
    return updated;
  } catch (err) {
    console.warn(
      `[graph-subscription] renew ${current.id} failed:`,
      err instanceof Error ? err.message : err,
    );
    return null;
  }
}

/**
 * Ensure there is an active Microsoft Graph subscription for the inbox.
 * Creates one if absent, renews in-place if present, recreates if Graph has
 * dropped it. Idempotent — safe to call from cron and boot bootstrap.
 */
export async function ensureGraphSubscription(env: Env): Promise<StoredSubscription> {
  const supabase = createSupabase();
  const current = await loadStoredSubscription(supabase);

  if (!current) {
    return createSubscription(env, supabase);
  }

  const expiresAt = Date.parse(current.expirationDateTime);
  if (Number.isFinite(expiresAt) && expiresAt - Date.now() < 5 * 60_000) {
    // Already expired (or about to). Don't bother with PATCH.
    console.warn(
      `[graph-subscription] ${current.id} expired at ${current.expirationDateTime}; recreating`,
    );
    await clearStoredSubscription(supabase);
    return createSubscription(env, supabase);
  }

  const renewed = await renewSubscription(env, supabase, current);
  if (renewed) return renewed;

  // Renewal failed (likely 404). Recreate.
  await clearStoredSubscription(supabase);
  return createSubscription(env, supabase);
}
