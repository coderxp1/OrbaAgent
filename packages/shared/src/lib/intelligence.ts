/**
 * Orba Intelligence Family — customer-facing profiles (Light / Pro / Max)
 * with reasoning and context controls.
 *
 * The profiles are functional, not cosmetic: each selection resolves to a
 * concrete route (primary IONOS model), a reasoning effort, a context
 * token budget capped by the selected model's catalogued context window,
 * execution budgets, and a specialist-delegation policy. Provider/model
 * attribution is engineering diagnostics only and is never part of the
 * customer-facing label.
 *
 * Context budgets are always derived from the catalogued window of the
 * model actually routed to — never from advertised figures.
 */

export type OrbaProfileId = "light" | "pro" | "max" | "image" | "video";
export type ReasoningLevel = "minimal" | "low" | "medium" | "high" | "maximum";
export type ContextMode = "automatic" | "standard" | "extended" | "maximum";
export type DelegationPolicy = "limited" | "full" | "advanced";

export interface IntelligenceSelection {
  profile: OrbaProfileId;
  reasoning: ReasoningLevel;
  context: ContextMode;
}

export interface ExecutionBudgets {
  /** Maximum autonomous agent steps for one request. */
  maxSteps: number;
  /** Maximum Langdock specialist invocations for one request. */
  maxSpecialistCalls: number;
  /** Maximum tool calls for one request. */
  maxToolCalls: number;
}

export interface ProfileDefinition {
  id: OrbaProfileId;
  label: string;
  description: string;
  /** IONOS model id (engineering only; never shown to customers). */
  primaryModelId: string;
  /** Catalogued context window of the primary model, in tokens. */
  modelContextWindow: number;
  defaultReasoning: ReasoningLevel;
  delegation: DelegationPolicy;
  multiAgent: boolean;
  budgets: ExecutionBudgets;
}

/** IONOS models verified routable (services/model-gateway catalog). */
const IONOS_GPT_OSS_120B = "openai/gpt-oss-120b";
const IONOS_MISTRAL_SMALL_24B = "mistralai/Mistral-Small-24B-Instruct";

export const PROFILE_DEFINITIONS: Record<OrbaProfileId, ProfileDefinition> = {
  light: {
    id: "light",
    label: "Orba Light",
    description: "Fast and efficient for everyday work",
    primaryModelId: IONOS_MISTRAL_SMALL_24B,
    modelContextWindow: 32768,
    defaultReasoning: "low",
    delegation: "limited",
    multiAgent: false,
    budgets: { maxSteps: 12, maxSpecialistCalls: 1, maxToolCalls: 24 },
  },
  pro: {
    id: "pro",
    label: "Orba Pro",
    description: "Professional creation and autonomous execution",
    primaryModelId: IONOS_GPT_OSS_120B,
    modelContextWindow: 128000,
    defaultReasoning: "medium",
    delegation: "full",
    multiAgent: true,
    budgets: { maxSteps: 40, maxSpecialistCalls: 4, maxToolCalls: 120 },
  },
  max: {
    id: "max",
    label: "Orba Max",
    description: "Strongest reasoning and multi-agent engineering",
    primaryModelId: IONOS_GPT_OSS_120B,
    modelContextWindow: 128000,
    defaultReasoning: "high",
    delegation: "advanced",
    multiAgent: true,
    budgets: { maxSteps: 120, maxSpecialistCalls: 12, maxToolCalls: 400 },
  },
  // Media profiles (paul, 2026-12-08): Orba Image and Orba Video are
  // the Langdock Visual Image Creator and Orba Video Studio agents.
  // Their modelContextWindow is an internal history-budget cap only —
  // the agents' real windows are provider-side and are never
  // advertised to customers.
  image: {
    id: "image",
    label: "Orba Image",
    description: "Original images and visual design",
    primaryModelId: "langdock/visual-image-creator",
    modelContextWindow: 32768,
    defaultReasoning: "medium",
    delegation: "limited",
    multiAgent: false,
    budgets: { maxSteps: 16, maxSpecialistCalls: 1, maxToolCalls: 32 },
  },
  video: {
    id: "video",
    label: "Orba Video",
    description: "Cinematic video creation",
    primaryModelId: "langdock/orba-video-studio",
    modelContextWindow: 32768,
    defaultReasoning: "medium",
    delegation: "full",
    multiAgent: false,
    budgets: { maxSteps: 24, maxSpecialistCalls: 2, maxToolCalls: 48 },
  },
};

export const PROFILE_ORDER: OrbaProfileId[] = ["light", "pro", "max", "image", "video"];

export const REASONING_LEVELS: { id: ReasoningLevel; label: string; effort: number }[] = [
  { id: "minimal", label: "Minimal", effort: 0 },
  { id: "low", label: "Low", effort: 1 },
  { id: "medium", label: "Medium", effort: 2 },
  { id: "high", label: "High", effort: 3 },
  { id: "maximum", label: "Maximum", effort: 4 },
];

export const CONTEXT_MODES: { id: ContextMode; label: string; windowFraction: number | null }[] = [
  { id: "automatic", label: "Automatic", windowFraction: null },
  { id: "standard", label: "Standard", windowFraction: 0.5 },
  { id: "extended", label: "Extended", windowFraction: 0.8 },
  { id: "maximum", label: "Maximum", windowFraction: 1 },
];

/** Automatic context uses the Standard fraction; the router may raise it per task. */
const AUTOMATIC_WINDOW_FRACTION = 0.5;

export const DEFAULT_SELECTION: IntelligenceSelection = {
  profile: "pro",
  reasoning: "medium",
  context: "automatic",
};

export interface IntelligenceRoute {
  selection: IntelligenceSelection;
  /** Engineering diagnostics only — never surface to customers. */
  diagnostics: {
    provider: "ionos";
    modelId: string;
    profile: OrbaProfileId;
  };
  reasoningEffort: number;
  /** Hard cap for the request's context, in tokens. */
  contextTokenBudget: number;
  budgets: ExecutionBudgets;
  delegation: DelegationPolicy;
  multiAgent: boolean;
}

function isProfileId(v: unknown): v is OrbaProfileId {
  return v === "light" || v === "pro" || v === "max" || v === "image" || v === "video";
}
function isReasoningLevel(v: unknown): v is ReasoningLevel {
  return REASONING_LEVELS.some((r) => r.id === v);
}
function isContextMode(v: unknown): v is ContextMode {
  return CONTEXT_MODES.some((c) => c.id === v);
}

/** Validate untrusted input (client payloads, stored values); never throws. */
export function normalizeSelection(input: unknown): IntelligenceSelection {
  if (!input || typeof input !== "object") return { ...DEFAULT_SELECTION };
  const raw = input as Record<string, unknown>;
  const profile = isProfileId(raw.profile) ? raw.profile : DEFAULT_SELECTION.profile;
  const def = PROFILE_DEFINITIONS[profile];
  return {
    profile,
    reasoning: isReasoningLevel(raw.reasoning) ? raw.reasoning : def.defaultReasoning,
    context: isContextMode(raw.context) ? raw.context : DEFAULT_SELECTION.context,
  };
}

export function resolveIntelligenceRoute(input: unknown): IntelligenceRoute {
  const selection = normalizeSelection(input);
  const def = PROFILE_DEFINITIONS[selection.profile];
  const reasoning = REASONING_LEVELS.find((r) => r.id === selection.reasoning) ?? REASONING_LEVELS[2];
  const mode = CONTEXT_MODES.find((c) => c.id === selection.context) ?? CONTEXT_MODES[0];
  const fraction = mode.windowFraction ?? AUTOMATIC_WINDOW_FRACTION;
  return {
    selection,
    diagnostics: { provider: "ionos", modelId: def.primaryModelId, profile: def.id },
    reasoningEffort: reasoning.effort,
    contextTokenBudget: Math.floor(def.modelContextWindow * fraction),
    budgets: { ...def.budgets },
    delegation: def.delegation,
    multiAgent: def.multiAgent,
  };
}

/** Customer-facing label, e.g. "Orba Pro · Medium". */
export function selectionLabel(selection: IntelligenceSelection): string {
  const def = PROFILE_DEFINITIONS[selection.profile];
  const reasoning = REASONING_LEVELS.find((r) => r.id === selection.reasoning);
  return `${def.label} · ${reasoning?.label ?? "Medium"}`;
}

const STORAGE_PREFIX = "orba.intelligence.";
/** Last selection the user made anywhere; new conversations inherit it. */
const LAST_USED_KEY = "orba.intelligence.last";
/**
 * Account preferences mirror (written by Settings → Preferences and by
 * the account sync on app load). Only the default agent / reasoning
 * fields are read here; the full preferences shape is owned by the web
 * app's preferences module, which uses this same key.
 */
export const PREFERENCES_STORAGE_KEY = "orba.preferences.v1";

/**
 * Derive the starting selection from a stored account-preferences JSON
 * payload. Returns null when the payload is absent, unparsable, or does
 * not name a chat profile (Light / Pro / Max) — media profiles are task
 * profiles and are never a conversation default. Never throws.
 */
export function selectionFromStoredPreferences(raw: string | null): IntelligenceSelection | null {
  if (!raw) return null;
  try {
    const prefs = JSON.parse(raw) as Record<string, unknown>;
    const profile = prefs.defaultProfile;
    if (!isProfileId(profile) || profile === "image" || profile === "video") return null;
    const def = PROFILE_DEFINITIONS[profile];
    return {
      profile,
      reasoning: isReasoningLevel(prefs.defaultReasoning) ? prefs.defaultReasoning : def.defaultReasoning,
      context: DEFAULT_SELECTION.context,
    };
  } catch {
    return null;
  }
}

export function storageKeyForConversation(conversationId: string): string {
  return `${STORAGE_PREFIX}${conversationId}`;
}

/** Per-conversation persistence (client side). Server re-validates via normalizeSelection. */
export function loadSelection(conversationId: string): IntelligenceSelection {
  try {
    const raw = globalThis.localStorage?.getItem(storageKeyForConversation(conversationId));
    if (raw) return normalizeSelection(JSON.parse(raw));
    // A brand-new conversation inherits the user's last-used selection;
    // failing that, the default agent chosen in Settings → Preferences
    // (persisted on the account, mirrored locally by the account sync);
    // only a user who set neither gets the product default.
    const last = globalThis.localStorage?.getItem(LAST_USED_KEY);
    if (last) return normalizeSelection(JSON.parse(last));
    const fromPreferences = selectionFromStoredPreferences(
      globalThis.localStorage?.getItem(PREFERENCES_STORAGE_KEY) ?? null,
    );
    if (fromPreferences) return fromPreferences;
    return { ...DEFAULT_SELECTION };
  } catch {
    return { ...DEFAULT_SELECTION };
  }
}

export function saveSelection(conversationId: string, selection: IntelligenceSelection): void {
  try {
    const normalized = normalizeSelection(selection);
    globalThis.localStorage?.setItem(storageKeyForConversation(conversationId), JSON.stringify(normalized));
    globalThis.localStorage?.setItem(LAST_USED_KEY, JSON.stringify(normalized));
  } catch {
    // Storage unavailable (private mode, SSR) — selection still applies in-memory.
  }
}
