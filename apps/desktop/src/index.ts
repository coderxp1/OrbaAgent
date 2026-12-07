// Tauri desktop entrypoint (Phase 0 baseline)
export const DESKTOP_CLIENT_VERSION = "0.1.0";

// Orba Intelligence Family: the desktop client resolves the exact same
// Light/Pro/Max profiles, reasoning levels, context budgets and
// delegation policies as Web, from the shared source of truth.
export {
  PROFILE_DEFINITIONS,
  PROFILE_ORDER,
  REASONING_LEVELS,
  CONTEXT_MODES,
  DEFAULT_SELECTION,
  normalizeSelection,
  resolveIntelligenceRoute,
  selectionLabel,
} from "@orbaagent/shared";
export type {
  OrbaProfileId,
  ReasoningLevel,
  ContextMode,
  IntelligenceSelection,
  IntelligenceRoute,
} from "@orbaagent/shared";
