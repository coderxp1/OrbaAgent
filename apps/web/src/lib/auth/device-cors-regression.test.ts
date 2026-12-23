import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * T12 — no-CORS regression (EXTENSION-AUTH-DECISION §5/T12).
 *
 * Option A′ adds ZERO CORS surface: the only files in the app tree
 * that may emit Access-Control-Allow-Origin are today's four known
 * sites (two OAuth discovery documents, the MCP issuer's token-gated
 * responses, the sandboxed project-preview route). Any new emitter —
 * in particular any /api/device/* route — fails this test. The same
 * test pins that the shared identity machinery (guard.ts,
 * session-cookie.ts) contains no device-bearer acceptance: the
 * device family authenticates in device-auth.ts only, and the two
 * auth worlds never mix (R2.4).
 */

const APP_DIR = join(__dirname, "..", "..", "app");
const SRC_DIR = join(__dirname, "..", "..");

const KNOWN_CORS_SITES = new Set([
  "app/.well-known/oauth-authorization-server/route.ts",
  "app/.well-known/oauth-protected-resource/api/mcp/route.ts",
  "app/api/project-preview/[project]/[version]/[token]/[...path]/route.ts",
  "lib/auth/mcp-issuer-http.ts",
]);

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (/\.(ts|tsx)$/.test(entry) && !entry.endsWith(".test.ts")) out.push(full);
  }
  return out;
}

describe("no-CORS regression (T12)", () => {
  it("no file outside the four known sites emits Access-Control-Allow-Origin", () => {
    const emitters = walk(APP_DIR)
      .concat(walk(join(SRC_DIR, "lib")))
      .filter((file) => readFileSync(file, "utf8").includes("Access-Control-Allow-Origin"))
      .map((file) => relative(SRC_DIR, file).split("\\").join("/"));
    expect(new Set(emitters)).toEqual(KNOWN_CORS_SITES);
  });

  it("guard.ts and session-cookie.ts contain no device-bearer acceptance", () => {
    for (const file of ["lib/auth/guard.ts", "lib/auth/session-cookie.ts"]) {
      const source = readFileSync(join(SRC_DIR, file), "utf8");
      expect(source).not.toContain("device-token");
      expect(source).not.toContain("verifyDeviceToken");
      expect(source).not.toContain("/api/device");
      expect(source).not.toContain("chrome-extension");
    }
  });

  it("no device route file emits CORS headers or consults cookie identity", () => {
    const deviceRoutes = walk(join(APP_DIR, "api", "device")).concat(
      walk(join(APP_DIR, "api", "auth", "extension")),
    );
    expect(deviceRoutes.length).toBeGreaterThan(0);
    for (const file of deviceRoutes) {
      const source = readFileSync(file, "utf8");
      expect(source).not.toContain("Access-Control-Allow-Origin");
      expect(source).not.toContain("findSupabaseSession");
    }
    // R2.4 for the /api/device/* family proper: no cookie-jar identity
    // resolution at all. (The extension REDEEM route is the one place
    // supabaseForRequest legitimately appears: it validates the paired
    // session server-side per R1.3 and returns no token material.)
    for (const file of walk(join(APP_DIR, "api", "device"))) {
      const source = readFileSync(file, "utf8");
      expect(source).not.toContain("supabaseForRequest");
      expect(source).not.toContain("nextCookieJar");
      expect(source).not.toContain("resolveRequestIdentity");
    }
  });
});
