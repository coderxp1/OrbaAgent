import { describe, expect, it } from "vitest";
import {
  DEFAULT_SELECTION,
  PREFERENCES_STORAGE_KEY,
  PROFILE_DEFINITIONS,
  normalizeSelection,
  resolveIntelligenceRoute,
  selectionFromStoredPreferences,
  selectionLabel,
} from "./intelligence.js";

describe("Orba Intelligence Family profiles", () => {
  it("defaults to Orba Pro · Medium with automatic context", () => {
    expect(DEFAULT_SELECTION).toEqual({ profile: "pro", reasoning: "medium", context: "automatic" });
    expect(selectionLabel(DEFAULT_SELECTION)).toBe("Orba Pro · Medium");
  });

  it("routes Light to the fast economical IONOS model with limited delegation", () => {
    const route = resolveIntelligenceRoute({ profile: "light", reasoning: "low", context: "standard" });
    expect(route.diagnostics.provider).toBe("ionos");
    expect(route.diagnostics.modelId).toBe("mistralai/Mistral-Small-24B-Instruct");
    expect(route.delegation).toBe("limited");
    expect(route.multiAgent).toBe(false);
    expect(route.budgets.maxSpecialistCalls).toBe(1);
  });

  it("routes Pro and Max to the reasoning model with escalating budgets", () => {
    const pro = resolveIntelligenceRoute({ profile: "pro", reasoning: "medium", context: "automatic" });
    const max = resolveIntelligenceRoute({ profile: "max", reasoning: "maximum", context: "maximum" });
    expect(pro.diagnostics.modelId).toBe("openai/gpt-oss-120b");
    expect(max.diagnostics.modelId).toBe("openai/gpt-oss-120b");
    expect(pro.delegation).toBe("full");
    expect(max.delegation).toBe("advanced");
    expect(max.budgets.maxSteps).toBeGreaterThan(pro.budgets.maxSteps);
    expect(max.budgets.maxSpecialistCalls).toBeGreaterThan(pro.budgets.maxSpecialistCalls);
    expect(max.reasoningEffort).toBe(4);
  });

  it("caps every context budget at the routed model's catalogued window", () => {
    for (const profile of ["light", "pro", "max"] as const) {
      const route = resolveIntelligenceRoute({ profile, reasoning: "medium", context: "maximum" });
      expect(route.contextTokenBudget).toBeLessThanOrEqual(PROFILE_DEFINITIONS[profile].modelContextWindow);
      expect(route.contextTokenBudget).toBe(PROFILE_DEFINITIONS[profile].modelContextWindow);
    }
    const lightStd = resolveIntelligenceRoute({ profile: "light", reasoning: "low", context: "standard" });
    expect(lightStd.contextTokenBudget).toBe(16384); // 50% of Mistral Small's 32768
  });

  it("falls back safely on invalid input instead of throwing", () => {
    expect(normalizeSelection(null)).toEqual(DEFAULT_SELECTION);
    expect(normalizeSelection({ profile: "ultra", reasoning: "extreme", context: "infinite" })).toEqual(
      DEFAULT_SELECTION,
    );
    expect(normalizeSelection("pro")).toEqual(DEFAULT_SELECTION);
  });

  it("uses the profile's default reasoning when only a profile is given", () => {
    expect(normalizeSelection({ profile: "max" }).reasoning).toBe("high");
    expect(normalizeSelection({ profile: "light" }).reasoning).toBe("low");
  });
});

describe("selection persistence", () => {
  it("new conversations inherit the last-used selection", async () => {
    const store = new Map<string, string>();
    (globalThis as Record<string, unknown>).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    };
    const { loadSelection, saveSelection } = await import("./intelligence.js");
    saveSelection("conv-a", { profile: "max", reasoning: "high", context: "extended" });
    expect(loadSelection("conv-a")).toEqual({ profile: "max", reasoning: "high", context: "extended" });
    // A different, brand-new conversation inherits the last-used selection.
    expect(loadSelection("conv-b")).toEqual({ profile: "max", reasoning: "high", context: "extended" });
    delete (globalThis as Record<string, unknown>).localStorage;
  });

  it("falls back to the Settings default agent when nothing was ever chosen in chat", async () => {
    const store = new Map<string, string>();
    (globalThis as Record<string, unknown>).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    };
    const { loadSelection, saveSelection } = await import("./intelligence.js");
    store.set(
      PREFERENCES_STORAGE_KEY,
      JSON.stringify({ defaultProfile: "light", defaultReasoning: "maximum", sendBehavior: "ctrlEnter" }),
    );
    expect(loadSelection("conv-new")).toEqual({ profile: "light", reasoning: "maximum", context: "automatic" });
    // An explicit in-chat choice still wins over the Settings default.
    saveSelection("conv-a", { profile: "max", reasoning: "high", context: "extended" });
    expect(loadSelection("conv-other")).toEqual({ profile: "max", reasoning: "high", context: "extended" });
    delete (globalThis as Record<string, unknown>).localStorage;
  });
});

describe("selectionFromStoredPreferences", () => {
  it("derives a selection from a valid preferences payload", () => {
    expect(
      selectionFromStoredPreferences(JSON.stringify({ defaultProfile: "max", defaultReasoning: "low" })),
    ).toEqual({ profile: "max", reasoning: "low", context: "automatic" });
  });

  it("uses the profile's default reasoning when the stored one is invalid", () => {
    expect(
      selectionFromStoredPreferences(JSON.stringify({ defaultProfile: "light", defaultReasoning: "bogus" })),
    ).toEqual({ profile: "light", reasoning: "low", context: "automatic" });
  });

  it("rejects media profiles, garbage and absence", () => {
    expect(selectionFromStoredPreferences(JSON.stringify({ defaultProfile: "video" }))).toBeNull();
    expect(selectionFromStoredPreferences(JSON.stringify({ defaultProfile: "image" }))).toBeNull();
    expect(selectionFromStoredPreferences("not json")).toBeNull();
    expect(selectionFromStoredPreferences(null)).toBeNull();
    expect(selectionFromStoredPreferences(JSON.stringify({}))).toBeNull();
  });
});
