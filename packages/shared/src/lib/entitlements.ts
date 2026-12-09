/**
 * Subscription entitlements.
 *
 * Entitlements are deliberately independent from roles: an administrator is
 * not automatically on a paid plan, and a paying customer is not an
 * administrator. A plan maps to a set of feature keys; backends check feature
 * keys, never plan names, so plans can be re-shaped without touching call
 * sites.
 *
 * The matrix below is the single source of truth for what each plan may do.
 * Enforcement happens on the server (tool router, API routes); the UI only
 * mirrors it.
 */

export const PLAN_IDS = ["free", "basic", "pro", "enterprise"] as const;
export type PlanId = (typeof PLAN_IDS)[number];

export const ROLE_IDS = ["user", "administrator"] as const;
export type RoleId = (typeof ROLE_IDS)[number];

/** Feature keys that backends gate on. Keep them stable: they are stored in audit logs. */
export const FEATURE_KEYS = [
  "workspace.access",
  "projects.read",
  "projects.write",
  "media.image.generate",
  "media.image.edit",
  "media.image.upscale4k",
  "media.video.generate",
  "media.video.audio",
  "agent.code",
  "integrations.github",
  "org.manage",
] as const;
export type FeatureKey = (typeof FEATURE_KEYS)[number];

/** Per-plan limits. `null` means unlimited. */
export interface PlanLimits {
  imagesPerDay: number | null;
  videosPerDay: number | null;
  maxVideoSeconds: number;
  storageGb: number | null;
}

export interface PlanDefinition {
  id: PlanId;
  name: string;
  features: readonly FeatureKey[];
  limits: PlanLimits;
}

export const PLANS: Record<PlanId, PlanDefinition> = {
  free: {
    id: "free",
    name: "Free",
    features: ["workspace.access", "projects.read", "projects.write", "agent.code"],
    limits: { imagesPerDay: 0, videosPerDay: 0, maxVideoSeconds: 0, storageGb: 1 },
  },
  basic: {
    id: "basic",
    name: "Basic",
    features: [
      "workspace.access",
      "projects.read",
      "projects.write",
      "agent.code",
      "integrations.github",
      "media.image.generate",
    ],
    limits: { imagesPerDay: 10, videosPerDay: 0, maxVideoSeconds: 0, storageGb: 1 },
  },
  pro: {
    id: "pro",
    name: "Pro",
    features: [
      "workspace.access",
      "projects.read",
      "projects.write",
      "agent.code",
      "integrations.github",
      "media.image.generate",
      "media.image.edit",
      "media.image.upscale4k",
      "media.video.generate",
      "media.video.audio",
    ],
    limits: { imagesPerDay: 500, videosPerDay: 60, maxVideoSeconds: 10, storageGb: 50 },
  },
  enterprise: {
    id: "enterprise",
    name: "Enterprise",
    features: [...FEATURE_KEYS],
    limits: { imagesPerDay: null, videosPerDay: null, maxVideoSeconds: 10, storageGb: null },
  },
};

/** Which feature a tool requires. Tools not listed are governed by the plan's base access only. */
export const TOOL_FEATURE_REQUIREMENTS: Readonly<Record<string, FeatureKey>> = {
  media_image_generate: "media.image.generate",
  media_video_generate: "media.video.generate",
};

/** Additional feature required by a tool argument (e.g. an edit or upscale mode). */
export function featureForToolCall(name: string, args: Record<string, unknown>): FeatureKey | null {
  const base = TOOL_FEATURE_REQUIREMENTS[name];
  if (!base) return null;
  if (name === "media_image_generate") {
    const mode = typeof args.mode === "string" ? args.mode : "generate";
    if (mode === "edit") return "media.image.edit";
    if (mode === "upscale4k") return "media.image.upscale4k";
  }
  return base;
}

/** The entitlement snapshot attached to an authenticated request. */
export interface Entitlements {
  plan: PlanId;
  features: readonly FeatureKey[];
  limits: PlanLimits;
  /** Where the plan came from: manual grant, billing provider, or default. */
  source: "default" | "manual" | "billing";
  /** ISO timestamp when the plan expires, if it does. */
  expiresAt?: string | undefined;
}

export function isPlanId(value: unknown): value is PlanId {
  return typeof value === "string" && (PLAN_IDS as readonly string[]).includes(value);
}

export function isRoleId(value: unknown): value is RoleId {
  return typeof value === "string" && (ROLE_IDS as readonly string[]).includes(value);
}

/** Build the entitlement snapshot for a plan. An expired plan degrades to Free. */
export function entitlementsForPlan(
  plan: PlanId,
  options: { source?: Entitlements["source"]; expiresAt?: string | null; now?: number } = {},
): Entitlements {
  const now = options.now ?? Date.now();
  const expiresAt = options.expiresAt ?? undefined;
  const expired = expiresAt ? Date.parse(expiresAt) <= now : false;
  const effective = expired ? "free" : plan;
  const def = PLANS[effective];
  return {
    plan: effective,
    features: def.features,
    limits: def.limits,
    source: expired ? "default" : (options.source ?? "default"),
    expiresAt,
  };
}

export function hasFeature(entitlements: Entitlements | undefined, feature: FeatureKey): boolean {
  if (!entitlements) return false;
  return entitlements.features.includes(feature);
}

/** Stable machine-readable denial for a missing entitlement. */
export interface EntitlementDenial {
  code: "ENTITLEMENT_REQUIRED";
  feature: FeatureKey;
  plan: PlanId;
  requiredPlans: PlanId[];
  message: string;
}

export function denyFeature(
  entitlements: Entitlements | undefined,
  feature: FeatureKey,
): EntitlementDenial {
  const plan = entitlements?.plan ?? "free";
  const requiredPlans = PLAN_IDS.filter((p) => PLANS[p].features.includes(feature));
  return {
    code: "ENTITLEMENT_REQUIRED",
    feature,
    plan,
    requiredPlans,
    message: `This action requires the ${requiredPlans.map((p) => PLANS[p].name).join(" or ")} plan (current plan: ${PLANS[plan].name}).`,
  };
}
