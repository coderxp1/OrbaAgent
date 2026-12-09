import * as fs from "node:fs/promises";
import * as path from "node:path";
import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import type { CallerIdentity } from "@orbaagent/shared";
import { type NextRequest, NextResponse } from "next/server";

interface UserProfile {
  id: string;
  email: string;
  displayName: string;
  avatarUrl?: string;
  role: "owner" | "admin" | "member";
  workspaceName: string;
  createdAt: string;
  updatedAt: string;
  preferences: {
    theme: string;
    modelTier: string;
    soundEnabled: boolean;
    autoSave: boolean;
    /** Settings → Preferences fields, applied by the client (see lib/preferences). */
    defaultProfile: string;
    defaultReasoning: string;
    sendBehavior: string;
  };
  /** Settings → Notifications fields, applied by the client (see lib/notifications). */
  notifications: {
    completionAlerts: boolean;
  };
  /** Subscription plan (account identities). */
  plan?: string;
  features?: string[];
}

/**
 * Profile storage. Account identities (Supabase) keep their profile per
 * tenant directory so users never share a file; the transitional operator
 * identity keeps the legacy single file.
 */
function profilePath(identity: CallerIdentity): string {
  const base = process.env.ORBA_UPLOAD_DIR || path.join(process.cwd(), ".uploads");
  return identity.source === "supabase"
    ? path.join(base, identity.tenantId, "user_profile.json")
    : path.join(base, "user_profile.json");
}

const DEFAULT_PREFERENCES: UserProfile["preferences"] = {
  theme: "dark",
  modelTier: "auto",
  soundEnabled: true,
  autoSave: true,
  defaultProfile: "pro",
  defaultReasoning: "medium",
  sendBehavior: "enter",
};

const DEFAULT_NOTIFICATIONS: UserProfile["notifications"] = {
  completionAlerts: false,
};

/** Keep only the notification fields the product actually applies. */
function sanitizeNotifications(input: unknown): UserProfile["notifications"] {
  if (!input || typeof input !== "object") return { ...DEFAULT_NOTIFICATIONS };
  const raw = input as Record<string, unknown>;
  return { completionAlerts: raw.completionAlerts === true };
}

/**
 * Merge a client-supplied notifications patch over the stored
 * values. Only a real boolean is writable; anything else leaves the
 * stored value untouched.
 */
function mergeNotifications(
  current: UserProfile["notifications"],
  patch: unknown,
): UserProfile["notifications"] {
  const next = sanitizeNotifications(current);
  if (!patch || typeof patch !== "object") return next;
  const raw = patch as Record<string, unknown>;
  if (typeof raw.completionAlerts === "boolean") next.completionAlerts = raw.completionAlerts;
  return next;
}

const VALID_DEFAULT_PROFILES = ["light", "pro", "max"];
const VALID_REASONING_LEVELS = ["minimal", "low", "medium", "high", "maximum"];
const VALID_SEND_BEHAVIORS = ["enter", "ctrlEnter"];

/**
 * Merge a client-supplied preferences patch over the stored values.
 * The Settings fields are validated value by value — an invalid or
 * unrelated field is ignored rather than persisted. Legacy fields are
 * preserved from storage but no longer writable through this route:
 * nothing in the product reads them.
 */
function mergePreferences(
  current: UserProfile["preferences"],
  patch: unknown,
): UserProfile["preferences"] {
  const next = { ...DEFAULT_PREFERENCES, ...current };
  if (!patch || typeof patch !== "object") return next;
  const raw = patch as Record<string, unknown>;
  if (typeof raw.defaultProfile === "string" && VALID_DEFAULT_PROFILES.includes(raw.defaultProfile))
    next.defaultProfile = raw.defaultProfile;
  if (
    typeof raw.defaultReasoning === "string" &&
    VALID_REASONING_LEVELS.includes(raw.defaultReasoning)
  )
    next.defaultReasoning = raw.defaultReasoning;
  if (typeof raw.sendBehavior === "string" && VALID_SEND_BEHAVIORS.includes(raw.sendBehavior))
    next.sendBehavior = raw.sendBehavior;
  return next;
}

async function getStoredProfile(identity: CallerIdentity): Promise<UserProfile> {
  const userId = identity.userId;
  try {
    const raw = await fs.readFile(profilePath(identity), "utf-8");
    const stored = JSON.parse(raw) as UserProfile;
    return identity.source === "supabase" ? withAccount(stored, identity) : stored;
  } catch {
    if (identity.source === "supabase") return withAccount(null, identity);
    const defaultProfile: UserProfile = {
      id: userId,
      email: identity.email ?? "",
      displayName: identity.displayName ?? "",
      role: "owner",
      workspaceName: "Workspace",
      createdAt: "2026-09-01T00:00:00.000Z",
      updatedAt: new Date().toISOString(),
      preferences: { ...DEFAULT_PREFERENCES },
      notifications: { ...DEFAULT_NOTIFICATIONS },
    };
    return defaultProfile;
  }
}

/** Account-derived fields always win over whatever was stored. */
function withAccount(stored: UserProfile | null, identity: CallerIdentity): UserProfile {
  const email = identity.email ?? stored?.email ?? "";
  const name = stored?.displayName || identity.displayName || email;
  return {
    id: identity.userId,
    email,
    displayName: name,
    avatarUrl: stored?.avatarUrl,
    role: identity.role === "administrator" ? "admin" : "member",
    workspaceName: stored?.workspaceName || name || "Workspace",
    createdAt: stored?.createdAt || new Date().toISOString(),
    updatedAt: stored?.updatedAt || new Date().toISOString(),
    preferences: { ...DEFAULT_PREFERENCES, ...(stored?.preferences ?? {}) },
    notifications: sanitizeNotifications(stored?.notifications),
    plan: identity.entitlements?.plan ?? "free",
    features: identity.entitlements ? [...identity.entitlements.features] : [],
  };
}

export async function GET(req: Request) {
  const { identity, mode } = await resolveRequestIdentity(req);
  const unauthenticated = authorize(identity, mode, req);
  if (unauthenticated) return unauthenticated;
  const profile = await getStoredProfile(identity);
  return NextResponse.json(profile, { headers: { "Cache-Control": "private, no-store" } });
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { identity, mode } = await resolveRequestIdentity(req);
    const unauthenticated = authorize(identity, mode, req);
    if (unauthenticated) return unauthenticated;
    const current = await getStoredProfile(identity);
    const file = profilePath(identity);

    const updated: UserProfile = {
      ...current,
      displayName:
        typeof body.displayName === "string" && body.displayName.trim()
          ? body.displayName.trim()
          : current.displayName,
      // The e-mail of an account identity is owned by the identity provider.
      email:
        identity.source !== "supabase" && typeof body.email === "string" && body.email.trim()
          ? body.email.trim()
          : current.email,
      workspaceName:
        typeof body.workspaceName === "string" && body.workspaceName.trim()
          ? body.workspaceName.trim()
          : current.workspaceName,
      preferences: mergePreferences(current.preferences, body.preferences),
      notifications: mergeNotifications(current.notifications, body.notifications),
      updatedAt: new Date().toISOString(),
    };

    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify(updated, null, 2), "utf-8");

    return NextResponse.json({ success: true, profile: updated });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 400 });
  }
}
