import { describe, expect, it, vi } from "vitest";
import { DeviceApiError, NotPairedError, OrbaApiClient, type DeviceTokens } from "./api-client";

/**
 * The api-client speaks the device-token model (EXTENSION-AUTH-
 * DECISION M1/M2/R7.1): device bearer confined to /api/device/* (+
 * the pre-token redeem), credentials omitted on every fetch, and
 * device-key proof-of-possession on every state-changing call.
 */

const TOKENS: DeviceTokens = { deviceToken: "d1.test-token", expiresAt: Date.now() + 3600_000 };

interface RecordedCall {
  url: string;
  init: RequestInit;
}

function stubFetch(responseBody: unknown = {}, status = 200) {
  const calls: RecordedCall[] = [];
  const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => responseBody,
    } as Response;
  });
  return { calls, fetchImpl: fetchImpl as unknown as typeof fetch };
}

const signPop = vi.fn(async (_canonical: string) => "c2lnbmF0dXJl");

function client(fetchImpl: typeof fetch, tokens: DeviceTokens | null = TOKENS) {
  return new OrbaApiClient("https://orbaagent.dev", {
    getTokens: () => tokens,
    signPop,
    fetchImpl,
    now: () => 1_767_000_000_000,
  });
}

describe("OrbaApiClient (device-token model)", () => {
  it("listPermissions calls the device mirror with the bearer and omitted credentials", async () => {
    const { calls, fetchImpl } = stubFetch({ requests: [] });
    const api = client(fetchImpl);
    await expect(api.listPermissions("session_1796876932738")).resolves.toEqual([]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(
      "https://orbaagent.dev/api/device/permissions?c=session_1796876932738",
    );
    expect(calls[0]?.init.credentials).toBe("omit");
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer d1.test-token");
  });

  it("decidePermission posts to /api/device/permissions with a PoP-signed body", async () => {
    const { calls, fetchImpl } = stubFetch({ request: {} });
    signPop.mockClear();
    const api = client(fetchImpl);
    await api.decidePermission("perm_1", "allow_once");
    expect(calls[0]?.url).toBe("https://orbaagent.dev/api/device/permissions");
    const body = JSON.parse(calls[0]?.init.body as string) as Record<string, unknown>;
    expect(body.requestId).toBe("perm_1");
    expect(body.decision).toBe("allow_once");
    expect(body.popSignature).toBe("c2lnbmF0dXJl");
    expect(typeof body.popTimestamp).toBe("number");
    expect(typeof body.popNonce).toBe("string");
    // The signer was handed the R3.1 canonical string for this call.
    const canonical = signPop.mock.calls[0]?.[0] as string;
    expect(canonical.startsWith("ORBA-DEVICE-POP-V1\nPOST\n/api/device/permissions\n")).toBe(true);
  });

  it("cancelRun and revoke use the device family, never the cookie routes", async () => {
    const { calls, fetchImpl } = stubFetch({});
    const api = client(fetchImpl);
    await api.cancelRun("run-1");
    await api.revoke();
    expect(calls.map((c) => c.url)).toEqual([
      "https://orbaagent.dev/api/device/runs/cancel",
      "https://orbaagent.dev/api/device/revoke",
    ]);
    for (const call of calls) expect(call.init.credentials).toBe("omit");
  });

  it("redeemGrant posts to the extension redeem endpoint WITHOUT a bearer and returns device tokens", async () => {
    const { calls, fetchImpl } = stubFetch({
      deviceToken: "d1.minted",
      expiresAt: new Date().toISOString(),
      deviceId: "dev-1",
      scopes: ["device.self"],
    });
    const api = client(fetchImpl, null);
    const result = await api.redeemGrant({
      code: "A".repeat(43),
      verifier: "v".repeat(43),
      deviceId: "dev-1",
    });
    expect(result.deviceToken).toBe("d1.minted");
    expect(calls[0]?.url).toBe("https://orbaagent.dev/api/auth/extension/redeem");
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers.Authorization).toBeUndefined();
    const body = JSON.parse(calls[0]?.init.body as string) as Record<string, unknown>;
    expect(body.popSignature).toBe("c2lnbmF0dXJl");
    // No Supabase-shaped fields are sent or expected.
    expect(body.accessToken).toBeUndefined();
    expect(body.refreshToken).toBeUndefined();
  });

  it("refresh is a PoP-signed POST to /api/device/refresh", async () => {
    const { calls, fetchImpl } = stubFetch({
      deviceToken: "d1.fresh",
      expiresAt: new Date().toISOString(),
      deviceId: "dev-1",
      scopes: ["device.self"],
    });
    const api = client(fetchImpl);
    const result = await api.refresh();
    expect(result.deviceToken).toBe("d1.fresh");
    expect(calls[0]?.url).toBe("https://orbaagent.dev/api/device/refresh");
    const body = JSON.parse(calls[0]?.init.body as string) as Record<string, unknown>;
    expect(body.popSignature).toBe("c2lnbmF0dXJl");
  });

  it("throws NotPairedError before any fetch when there is no device token", async () => {
    const { calls, fetchImpl } = stubFetch({});
    const api = client(fetchImpl, null);
    await expect(api.listPermissions("session_1796876932738")).rejects.toBeInstanceOf(
      NotPairedError,
    );
    expect(calls).toHaveLength(0);
  });

  it("surfaces server failures as DeviceApiError with status and code", async () => {
    const { fetchImpl } = stubFetch({ error: "nope", code: "FORBIDDEN" }, 403);
    const api = client(fetchImpl);
    await expect(api.me()).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
    await expect(api.me()).rejects.toBeInstanceOf(DeviceApiError);
  });

  it("channelPoll long-polls the poll subroute with the bearer and normalizes the batch", async () => {
    const envelope = { v: 1, kind: "command", commandId: "cmd-1" };
    const { calls, fetchImpl } = stubFetch({
      sessionOpen: true,
      epoch: 3,
      commands: [envelope],
    });
    const api = client(fetchImpl);
    const batch = await api.channelPoll(20_000);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://orbaagent.dev/api/device/channel/poll?wait=20000");
    expect(calls[0]?.init.method).toBe("GET");
    expect(calls[0]?.init.credentials).toBe("omit");
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer d1.test-token");
    // Raw envelopes pass through unvalidated — the receiver judges.
    expect(batch).toEqual({ sessionOpen: true, epoch: 3, commands: [envelope] });
  });

  it("channelPoll tolerates a sparse batch body", async () => {
    const { fetchImpl } = stubFetch({});
    const api = client(fetchImpl);
    await expect(api.channelPoll(0)).resolves.toEqual({
      sessionOpen: false,
      epoch: null,
      commands: [],
    });
  });
});
