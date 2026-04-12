import { scryptSync, randomBytes, timingSafeEqual } from "node:crypto";
import type { Request, Response, NextFunction } from "express";
import { createSupabase } from "@handler/shared";

// ---------------------------------------------------------------------------
// Password hashing — scrypt with random salt.
// ---------------------------------------------------------------------------

const SALT_LEN = 32;
const KEY_LEN = 64;

export function hashPassword(password: string): string {
  const salt = randomBytes(SALT_LEN).toString("hex");
  const derived = scryptSync(password, salt, KEY_LEN).toString("hex");
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [salt, hash] = stored.split(":");
  if (!salt || !hash) return false;
  const derived = scryptSync(password, salt, KEY_LEN);
  const expected = Buffer.from(hash, "hex");
  if (derived.length !== expected.length) return false;
  return timingSafeEqual(derived, expected);
}

// ---------------------------------------------------------------------------
// In-memory session store. Sessions are invalidated on process restart.
// ---------------------------------------------------------------------------

const sessions = new Map<string, { createdAt: number }>();
const SESSION_COOKIE = "handler_session";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export function createSession(): string {
  const token = randomBytes(32).toString("hex");
  sessions.set(token, { createdAt: Date.now() });
  return token;
}

export function validateSession(token: string): boolean {
  const session = sessions.get(token);
  if (!session) return false;
  if (Date.now() - session.createdAt > SESSION_TTL_MS) {
    sessions.delete(token);
    return false;
  }
  return true;
}

export function destroySession(token: string): void {
  sessions.delete(token);
}

// ---------------------------------------------------------------------------
// Cookie helpers
// ---------------------------------------------------------------------------

export function getSessionToken(req: Request): string | null {
  const cookie = req.headers.cookie;
  if (!cookie) return null;
  const match = cookie
    .split(";")
    .map((s) => s.trim())
    .find((s) => s.startsWith(`${SESSION_COOKIE}=`));
  if (!match) return null;
  return match.substring(SESSION_COOKIE.length + 1);
}

export function setSessionCookie(res: Response, token: string): void {
  res.setHeader(
    "Set-Cookie",
    `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
  );
}

export function clearSessionCookie(res: Response): void {
  res.setHeader(
    "Set-Cookie",
    `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`,
  );
}

// ---------------------------------------------------------------------------
// Settings table helpers
// ---------------------------------------------------------------------------

export async function getPasswordHash(): Promise<string | null> {
  const supabase = createSupabase();
  const { data, error } = await supabase
    .from("settings")
    .select("value")
    .eq("key", "friend_password_hash")
    .maybeSingle();
  if (error) {
    console.warn("[auth] load password hash failed:", error.message);
    return null;
  }
  return (data?.value as string | undefined) ?? null;
}

export async function setPasswordHash(hash: string): Promise<void> {
  const supabase = createSupabase();
  const { error } = await supabase
    .from("settings")
    .upsert(
      { key: "friend_password_hash", value: hash },
      { onConflict: "key" },
    );
  if (error) throw new Error(`set password hash: ${error.message}`);
}

// ---------------------------------------------------------------------------
// Auth check (non-middleware — used by GET / to decide what to render)
// ---------------------------------------------------------------------------

export function isAuthenticated(req: Request): boolean {
  const token = getSessionToken(req);
  return !!token && validateSession(token);
}

// ---------------------------------------------------------------------------
// Middleware — protects API routes.
// ---------------------------------------------------------------------------

export function requireAuth(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const token = getSessionToken(req);
  if (token && validateSession(token)) {
    next();
    return;
  }
  if (req.path.startsWith("/api/")) {
    res.status(401).json({ ok: false, error: "Unauthorized" });
  } else {
    res.redirect("/");
  }
}
