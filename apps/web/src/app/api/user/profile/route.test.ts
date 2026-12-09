import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));

import { GET, POST } from "./route";

const dirs: string[] = [];

const getRequest = (key?: string) =>
  new Request("https://orbaagent.dev/api/user/profile", {
    method: "GET",
    headers: key ? { authorization: `Bearer ${key}` } : {},
  });

const postRequest = (key: string | undefined, body: unknown) =>
  new NextRequest("https://orbaagent.dev/api/user/profile", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(key ? { authorization: `Bearer ${key}` } : {}),
    },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), "orba-profile-route-"));
  dirs.push(dir);
  vi.stubEnv("ORBA_AUTH_MODE", "required");
  delete process.env.ORBA_PRIVATE_STAGE_USER_ID;
  const hash = (v: string) => createHash("sha256").update(v).digest("hex");
  vi.stubEnv(
    "ORBA_API_KEYS",
    JSON.stringify({ [hash("one")]: { tenantId: "tenant-a", userId: "user-a" } }),
  );
  vi.stubEnv("ORBA_UPLOAD_DIR", dir);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("/api/user/profile notifications (Settings → Notifications)", () => {
  it("rejects unauthenticated callers", async () => {
    expect((await GET(getRequest())).status).toBe(401);
    expect((await POST(postRequest(undefined, { notifications: { completionAlerts: true } }))).status).toBe(401);
  });

  it("defaults completion alerts off, persists a boolean, and ignores invalid values", async () => {
    const initial = await (await GET(getRequest("one"))).json();
    expect(initial.notifications).toEqual({ completionAlerts: false });

    const saved = await (await POST(postRequest("one", { notifications: { completionAlerts: true } }))).json();
    expect(saved.profile.notifications).toEqual({ completionAlerts: true });

    const reread = await (await GET(getRequest("one"))).json();
    expect(reread.notifications).toEqual({ completionAlerts: true });

    // A non-boolean patch is ignored rather than persisted.
    const invalid = await (
      await POST(postRequest("one", { notifications: { completionAlerts: "yes" } }))
    ).json();
    expect(invalid.profile.notifications).toEqual({ completionAlerts: true });

    const off = await (await POST(postRequest("one", { notifications: { completionAlerts: false } }))).json();
    expect(off.profile.notifications).toEqual({ completionAlerts: false });
  });

  it("keeps the preferences fields intact alongside notifications", async () => {
    await POST(
      postRequest("one", {
        preferences: { defaultProfile: "max" },
        notifications: { completionAlerts: true },
      }),
    );
    const profile = await (await GET(getRequest("one"))).json();
    expect(profile.preferences.defaultProfile).toBe("max");
    expect(profile.notifications).toEqual({ completionAlerts: true });
  });
});
