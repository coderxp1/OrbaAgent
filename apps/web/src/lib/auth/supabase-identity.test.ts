import type { CredentialStore } from "@orbaagent/shared";
import { describe, expect, it } from "vitest";
import { safeNextPath } from "./flows";
import {
  authorize,
  authorizeAdministrator,
  authorizeFeature,
  resolveIdentityFromSources,
} from "./guard";

const emptyStore: CredentialStore = {
  findSession: async () => null,
  findApiKey: async () => null,
  hasCredentials: () => true,
};
const headers = { get: () => null };
const prodEnv = { NODE_ENV: "production" } as Record<string, string>;

describe("Supabase identity in the request guard", () => {
  it("authenticates a verified provider session as its own tenant with role + entitlements", async () => {
    const { identity, mode } = await resolveIdentityFromSources(
      {
        headers,
        providerSession: async () => ({
          tenantId: "11111111-1111-4111-8111-111111111111",
          userId: "11111111-1111-4111-8111-111111111111",
          source: "supabase",
          role: "administrator",
          email: "jp@paulhartmann.dev",
          entitlements: {
            plan: "pro",
            features: ["workspace.access", "media.video.generate"],
            limits: { imagesPerDay: 500, videosPerDay: 60, maxVideoSeconds: 10, storageGb: 50 },
            source: "manual",
          },
        }),
      },
      emptyStore,
      prodEnv,
    );
    expect(identity.authenticated).toBe(true);
    expect(identity.source).toBe("supabase");
    expect(identity.tenantId).toBe(identity.userId);
    expect(identity.role).toBe("administrator");
    expect(identity.entitlements?.plan).toBe("pro");
    expect(authorize(identity, mode)).toBeNull();
    expect(authorizeAdministrator(identity)).toBeNull();
    expect(authorizeFeature(identity, "media.video.generate")).toBeNull();
  });

  it("denies a feature the plan does not include with a structured 403", async () => {
    const { identity } = await resolveIdentityFromSources(
      {
        headers,
        providerSession: async () => ({
          tenantId: "u2",
          userId: "u2",
          source: "supabase",
          role: "user",
          entitlements: {
            plan: "free",
            features: ["workspace.access"],
            limits: { imagesPerDay: 0, videosPerDay: 0, maxVideoSeconds: 0, storageGb: 1 },
            source: "default",
          },
        }),
      },
      emptyStore,
      prodEnv,
    );
    const denied = authorizeFeature(identity, "media.image.generate");
    expect(denied?.status).toBe(403);
    const body = await denied?.json();
    expect(body.code).toBe("ENTITLEMENT_REQUIRED");
    expect(body.requiredPlans).toEqual(["basic", "pro", "enterprise"]);
    expect(authorizeAdministrator(identity)?.status).toBe(403);
  });

  it("treats an unverified or failing provider lookup as unauthenticated in production", async () => {
    const none = await resolveIdentityFromSources(
      { headers, providerSession: async () => null },
      emptyStore,
      prodEnv,
    );
    expect(none.identity.authenticated).toBe(false);
    expect(authorize(none.identity, none.mode)?.status).toBe(401);
    const failing = await resolveIdentityFromSources(
      {
        headers,
        providerSession: async () => {
          throw new Error("network");
        },
      },
      emptyStore,
      prodEnv,
    );
    expect(failing.identity.authenticated).toBe(false);
  });

  it("prefers an Orba credential over the provider session and never consults the provider then", async () => {
    let consulted = false;
    const store: CredentialStore = {
      ...emptyStore,
      findApiKey: async () => ({ tenantId: "default-tenant", userId: "owner" }),
    };
    const { identity } = await resolveIdentityFromSources(
      {
        headers: { get: (n: string) => (n.toLowerCase() === "authorization" ? "Bearer k" : null) },
        providerSession: async () => {
          consulted = true;
          return null;
        },
      },
      store,
      prodEnv,
    );
    expect(identity.source).toBe("api-key");
    expect(consulted).toBe(false);
    // Credential-only identities carry no entitlement snapshot: legacy behaviour.
    expect(authorizeFeature(identity, "media.video.generate")).toBeNull();
  });
});

describe("safeNextPath", () => {
  it("accepts only same-origin paths outside the auth pages", () => {
    expect(safeNextPath("/app/projects?x=1")).toBe("/app/projects?x=1");
    expect(safeNextPath("https://evil.example")).toBe("/app");
    expect(safeNextPath("//evil.example")).toBe("/app");
    expect(safeNextPath("/login")).toBe("/app");
    expect(safeNextPath(null, "/reset-password")).toBe("/reset-password");
  });
});
