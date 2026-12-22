import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { DEVICE_SCOPES, mintDeviceToken, verifyDeviceToken } from "./device-token";
import { signSessionToken } from "./session";

const SECRET = "test-only-device-secret-at-least-32-chars";
const INPUT = {
  tenantId: "user-1",
  userId: "user-1",
  deviceId: "123e4567-e89b-12d3-a456-426614174000",
  scopes: [...DEVICE_SCOPES],
};

describe("device tokens (M1/R2)", () => {
  it("mint and verify round-trip with the full claim set", () => {
    const minted = mintDeviceToken(SECRET, INPUT);
    expect(minted?.token.startsWith("d1.")).toBe(true);
    const claims = verifyDeviceToken(SECRET, minted?.token ?? "");
    expect(claims?.tenantId).toBe("user-1");
    expect(claims?.deviceId).toBe(INPUT.deviceId);
    expect(claims?.scopes).toEqual([...DEVICE_SCOPES]);
    expect(claims?.tokenId).toBe(minted?.claims.tokenId);
    expect((claims?.expiresAt ?? 0) - (claims?.issuedAt ?? 0)).toBe(3600);
  });

  it("rejects a token whose claims were tampered with after signing", () => {
    const minted = mintDeviceToken(SECRET, INPUT);
    const [prefix, , signature] = (minted?.token ?? "").split(".");
    const forgedBody = Buffer.from(
      JSON.stringify({
        t: "user-1",
        u: "user-1",
        d: "attacker-device",
        ct: "extension",
        aud: "orba-device",
        sc: [...DEVICE_SCOPES],
        iat: 1,
        e: 9999999999,
        jti: "x",
      }),
    ).toString("base64url");
    expect(verifyDeviceToken(SECRET, `${prefix}.${forgedBody}.${signature}`)).toBeNull();
  });

  it("rejects an expired token", () => {
    const past = Date.now() - 2 * 3600_000;
    const minted = mintDeviceToken(SECRET, INPUT, past);
    expect(verifyDeviceToken(SECRET, minted?.token ?? "")).toBeNull();
  });

  it("fails closed without a configured secret", () => {
    expect(mintDeviceToken("", INPUT)).toBeNull();
    const minted = mintDeviceToken(SECRET, INPUT);
    expect(verifyDeviceToken("", minted?.token ?? "")).toBeNull();
    expect(verifyDeviceToken("short", minted?.token ?? "")).toBeNull();
  });

  // T4 (token confusion, unit level): every other Orba token family is
  // rejected here, and a device-shaped token signed with the wrong key
  // derivation is rejected — the families share no acceptance path.
  it("T4: rejects a v1. session token", () => {
    const session = signSessionToken(SECRET, {
      tenantId: "user-1",
      userId: "user-1",
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    expect(session).not.toBeNull();
    expect(verifyDeviceToken(SECRET, session ?? "")).toBeNull();
  });

  it("T4: rejects a d1. token signed with the raw secret instead of the device derivation", () => {
    const body = {
      t: "user-1",
      u: "user-1",
      d: INPUT.deviceId,
      ct: "extension",
      aud: "orba-device",
      sc: [...DEVICE_SCOPES],
      iat: Math.floor(Date.now() / 1000),
      e: Math.floor(Date.now() / 1000) + 3600,
      jti: "forged",
    };
    const encoded = Buffer.from(JSON.stringify(body)).toString("base64url");
    const signingInput = `d1.${encoded}`;
    const rawKeySignature = createHmac("sha256", SECRET).update(signingInput).digest("base64url");
    expect(verifyDeviceToken(SECRET, `${signingInput}.${rawKeySignature}`)).toBeNull();
    // Also: signed with the session token's construction (secret as-is is
    // what signSessionToken does) — covered above; and with the run-token
    // derivation label.
    const runKey = createHmac("sha256", SECRET).update("orba-run-token-v1").digest("hex");
    const runSignature = createHmac("sha256", runKey).update(signingInput).digest("base64url");
    expect(verifyDeviceToken(SECRET, `${signingInput}.${runSignature}`)).toBeNull();
  });

  it("T4: rejects tokens whose audience or client type claims are wrong, even correctly signed", () => {
    const key = createHmac("sha256", SECRET).update("orba-device-token-v1").digest();
    const craft = (overrides: Record<string, unknown>) => {
      const body = {
        t: "user-1",
        u: "user-1",
        d: INPUT.deviceId,
        ct: "extension",
        aud: "orba-device",
        sc: [...DEVICE_SCOPES],
        iat: Math.floor(Date.now() / 1000),
        e: Math.floor(Date.now() / 1000) + 3600,
        jti: "crafted",
        ...overrides,
      };
      const encoded = Buffer.from(JSON.stringify(body)).toString("base64url");
      const signingInput = `d1.${encoded}`;
      const signature = createHmac("sha256", key).update(signingInput).digest("base64url");
      return `${signingInput}.${signature}`;
    };
    expect(verifyDeviceToken(SECRET, craft({ aud: "orba-web" }))).toBeNull();
    expect(verifyDeviceToken(SECRET, craft({ ct: "desktop" }))).toBeNull();
    expect(verifyDeviceToken(SECRET, craft({ d: "" }))).toBeNull();
    expect(verifyDeviceToken(SECRET, craft({ sc: ["admin"] }))).toBeNull();
    expect(verifyDeviceToken(SECRET, craft({ sc: [] }))).toBeNull();
    // The untouched control token verifies.
    expect(verifyDeviceToken(SECRET, craft({}))).not.toBeNull();
  });
});
