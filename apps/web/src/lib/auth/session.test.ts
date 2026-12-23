import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { signSessionToken, verifySessionToken } from "./session";

const PAYLOAD = {
  tenantId: "tenant-1",
  userId: "user-1",
  expiresAt: Math.floor(Date.now() / 1000) + 3600,
};

/** Hand-mint a token with an arbitrary secret, bypassing the sign floor. */
function handMintedToken(secret: string): string {
  const encoded = Buffer.from(
    JSON.stringify({ t: PAYLOAD.tenantId, u: PAYLOAD.userId, e: PAYLOAD.expiresAt }),
  ).toString("base64url");
  const signingInput = `v1.${encoded}`;
  const signature = createHmac("sha256", secret).update(signingInput, "utf8").digest("base64url");
  return `${signingInput}.${signature}`;
}

describe("session-token secret floor (Register #18)", () => {
  it("mints and verifies with a 32-character secret", () => {
    const secret = "s".repeat(32);
    const token = signSessionToken(secret, PAYLOAD);
    expect(token).not.toBeNull();
    expect(verifySessionToken(secret, token as string)?.userId).toBe("user-1");
  });

  it("refuses to mint below 32 characters (16 and 31 included)", () => {
    expect(signSessionToken("s".repeat(16), PAYLOAD)).toBeNull();
    expect(signSessionToken("s".repeat(31), PAYLOAD)).toBeNull();
  });

  it("refuses to verify below 32 characters, even for a correctly signed token", () => {
    const shortSecret = "s".repeat(20);
    const token = handMintedToken(shortSecret);
    expect(verifySessionToken(shortSecret, token)).toBeNull();
  });

  it("still rejects a forged token under a compliant secret", () => {
    const secret = "s".repeat(32);
    const token = signSessionToken(secret, PAYLOAD) as string;
    expect(verifySessionToken(secret, `${token.slice(0, -2)}xx`)).toBeNull();
    expect(verifySessionToken("t".repeat(32), token)).toBeNull();
  });
});
