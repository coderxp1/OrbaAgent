import { createHash, timingSafeEqual } from "node:crypto";

/** Shared, fail-closed authentication for privileged service endpoints. */
export function isValidAdminToken(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 32 &&
    value.length <= 4096 &&
    /^[\x21-\x7e]+$/.test(value)
  );
}

export function verifyAdminAuthorization(
  authorization: string | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean {
  // An explicitly invalid primary configuration must not be hidden by a fallback.
  const expected = env.ORBA_ADMIN_TOKEN !== undefined ? env.ORBA_ADMIN_TOKEN : env.ADMIN_API_KEY;
  if (!isValidAdminToken(expected) || typeof authorization !== "string") return false;
  const match = /^Bearer ([\x21-\x7e]+)$/.exec(authorization);
  if (!match || !isValidAdminToken(match[1])) return false;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(expected), digest(match[1]));
}
