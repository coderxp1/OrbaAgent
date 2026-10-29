import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createEnvCredentialStore } from "./credentials";
import { authorize, resolveIdentityFromSources } from "./guard";
import { verifySessionToken } from "./session";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");

describe("M0 credential boundary", () => {
  it.each([undefined, "", "permissive", "invalid"])(
    "requires auth in production regardless of mode %s",
    async (mode) => {
      const env = { NODE_ENV: "production", ORBA_AUTH_MODE: mode };
      const resolved = await resolveIdentityFromSources(
        { headers: new Headers() },
        createEnvCredentialStore(env),
        env,
      );
      expect(resolved.mode).toBe("required");
      expect(authorize(resolved.identity, resolved.mode, undefined, env)?.status).toBe(401);
    },
  );
  it.each([
    { tenantId: "acme", expiresAt: "garbage" },
    { tenantId: "acme", expiresAt: "" },
    { tenantId: 42 },
    { tenantId: " " },
    { tenantId: "acme", userId: {} },
    { tenantId: "acme", revoked: "false" },
  ])("rejects malformed credential records %j", async (record) => {
    const store = createEnvCredentialStore({
      ORBA_API_KEYS: JSON.stringify({ [hash("fixture")]: record }),
    });
    expect(await store.findApiKey("fixture")).toBeNull();
  });
  it("rejects a forged token signed using a short configuration secret", () => {
    const secret = "short";
    const body = Buffer.from(JSON.stringify({ t: "tenant", u: "user", e: 4102444800 })).toString(
      "base64url",
    );
    const input = `v1.${body}`;
    const token = `${input}.${createHmac("sha256", secret).update(input).digest("base64url")}`;
    expect(verifySessionToken(secret, token)).toBeNull();
  });
});
