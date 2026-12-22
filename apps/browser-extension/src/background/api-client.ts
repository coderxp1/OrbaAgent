/**
 * Server API client — device-token model (EXTENSION-AUTH-DECISION
 * M1/M2, approved A′ as modified; supersedes the slice-1 stub, whose
 * "grant-exchanged Supabase session as bearer" assumption M1
 * rejected).
 *
 * The service worker holds a server-minted device token (`d1.`),
 * obtained by redeeming the pairing grant — the Supabase session
 * itself is validated server-side at redeem and is NEVER returned to
 * or held by this client. Every call goes to the /api/device/*
 * family (M2: no pre-existing route accepts the bearer), every fetch
 * uses credentials: "omit" (R7.1), and every state-changing call is
 * signed with the device key (proof-of-possession, R3) via the
 * injected signer. Refresh is a PoP-signed request to
 * /api/device/refresh (M5) — there is no refresh token.
 */

import type { PermissionDecision, PermissionRequestView } from "../shared/permission-contract";
import { buildPopCanonical, randomNonce, type DevicePopSigner } from "../shared/device-auth";

export interface DeviceTokens {
  deviceToken: string;
  expiresAt: number;
}

/**
 * One long-poll batch from GET /api/device/channel/poll (slice 5).
 * `commands` are raw envelopes, unvalidated here by design: the
 * CommandReceiver is the only authority on whether an envelope may
 * execute, so the client passes them through untouched.
 */
export interface ChannelPollBatch {
  sessionOpen: boolean;
  epoch: number | null;
  commands: unknown[];
}

export class DeviceApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
  ) {
    super(message);
    this.name = "DeviceApiError";
  }
}

export class NotPairedError extends Error {
  constructor() {
    super("device not paired: no device token");
    this.name = "NotPairedError";
  }
}

type FetchLike = typeof fetch;

export interface OrbaApiClientOptions {
  getTokens: () => DeviceTokens | null;
  /** Device-key signer for proof-of-possession (WebCrypto Ed25519). */
  signPop?: DevicePopSigner;
  fetchImpl?: FetchLike;
  now?: () => number;
}

interface DeviceTokenResponse {
  deviceToken: string;
  expiresAt: string;
  deviceId: string;
  scopes: string[];
}

export class OrbaApiClient {
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;

  constructor(
    private readonly baseUrl: string,
    private readonly options: OrbaApiClientOptions,
  ) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
  }

  private requireTokens(): DeviceTokens {
    const tokens = this.options.getTokens();
    if (!tokens) throw new NotPairedError();
    return tokens;
  }

  private async request(
    path: string,
    init: { method: string; body?: Record<string, unknown>; auth?: boolean },
  ): Promise<unknown> {
    const headers: Record<string, string> = {};
    if (init.auth !== false) {
      headers.Authorization = `Bearer ${this.requireTokens().deviceToken}`;
    }
    if (init.body !== undefined) headers["Content-Type"] = "application/json";
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: init.method,
      headers,
      credentials: "omit",
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
    const payload = (await response.json().catch(() => null)) as
      | (Record<string, unknown> & { error?: string; code?: string })
      | null;
    if (!response.ok) {
      throw new DeviceApiError(
        response.status,
        payload?.code ?? null,
        payload?.error ?? `request failed with ${response.status}`,
      );
    }
    return payload;
  }

  /** Attach proof-of-possession fields (signed) to a state-changing body. */
  private async signedBody(
    path: string,
    fields: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (!this.options.signPop) throw new Error("device signer unavailable");
    const timestamp = this.now();
    const nonce = randomNonce();
    const body = { ...fields, popTimestamp: timestamp, popNonce: nonce };
    const canonical = await buildPopCanonical({ method: "POST", path, body, timestamp, nonce });
    return { ...body, popSignature: await this.options.signPop(canonical) };
  }

  private async popPost(path: string, fields: Record<string, unknown>): Promise<unknown> {
    return this.request(path, { method: "POST", body: await this.signedBody(path, fields) });
  }

  // --- Pairing (pre-token) ---------------------------------------------

  /**
   * Redeem the pairing grant. The grant code + verifier plus a
   * device-key signature over the request (R1.4) exchange for the
   * device token; the response contains no Supabase token material.
   */
  async redeemGrant(input: {
    code?: string;
    challenge?: string;
    verifier: string;
    deviceId: string;
  }): Promise<DeviceTokenResponse> {
    const path = "/api/auth/extension/redeem";
    const body = await this.signedBody(path, {
      ...(input.code ? { code: input.code } : {}),
      ...(input.challenge ? { challenge: input.challenge } : {}),
      verifier: input.verifier,
      deviceId: input.deviceId,
    });
    return (await this.request(path, { method: "POST", body, auth: false })) as DeviceTokenResponse;
  }

  // --- Device family -----------------------------------------------------

  /** POST /api/device/refresh — PoP-signed; scopes may only narrow. */
  async refresh(scopes?: string[]): Promise<DeviceTokenResponse> {
    return (await this.popPost("/api/device/refresh", {
      ...(scopes ? { scopes } : {}),
    })) as DeviceTokenResponse;
  }

  /** GET /api/device/me */
  async me(): Promise<unknown> {
    return this.request("/api/device/me", { method: "GET" });
  }

  /** GET /api/device/permissions?c=<conversationId> */
  async listPermissions(conversationId: string): Promise<PermissionRequestView[]> {
    const payload = (await this.request(
      `/api/device/permissions?c=${encodeURIComponent(conversationId)}`,
      { method: "GET" },
    )) as { requests: PermissionRequestView[] };
    return payload.requests;
  }

  /** GET /api/device/permissions?counts=1 */
  async permissionCounts(): Promise<Record<string, number>> {
    const payload = (await this.request("/api/device/permissions?counts=1", { method: "GET" })) as {
      counts: Record<string, number>;
    };
    return payload.counts;
  }

  /** POST /api/device/permissions {requestId, decision} — PoP-signed. */
  async decidePermission(requestId: string, decision: PermissionDecision): Promise<void> {
    await this.popPost("/api/device/permissions", { requestId, decision });
  }

  /** GET /api/device/runs?conversationId=<id> */
  async listRuns(conversationId: string): Promise<unknown> {
    return this.request(
      `/api/device/runs?conversationId=${encodeURIComponent(conversationId)}`,
      { method: "GET" },
    );
  }

  /** POST /api/device/runs/cancel {runId} — PoP-signed (§4.5: run-level stop). */
  async cancelRun(runId: string): Promise<void> {
    await this.popPost("/api/device/runs/cancel", { runId });
  }

  /** GET /api/device/channel — fetch the single-use upgrade nonce. */
  async channelUpgradeNonce(): Promise<{ upgradeNonce: string; expiresAt: number }> {
    return (await this.request("/api/device/channel", { method: "GET" })) as {
      upgradeNonce: string;
      expiresAt: number;
    };
  }

  /** POST /api/device/channel — confirm the upgrade (PoP over the nonce-bearing body). */
  async channelUpgrade(upgradeNonce: string): Promise<{ epoch: number; deviceId: string }> {
    return (await this.popPost("/api/device/channel", { upgradeNonce })) as {
      epoch: number;
      deviceId: string;
    };
  }

  /** POST /api/device/channel/results — acks and device-signed result envelopes. */
  async submitChannelMessage(message: Record<string, unknown>): Promise<unknown> {
    return this.request("/api/device/channel/results", { method: "POST", body: message });
  }

  /**
   * GET /api/device/channel/poll?wait=<ms> — long-poll command
   * delivery (slice 5/6). Bearer + `channel` scope, checked by the
   * server on every poll along with the registry row, so a revoked
   * device's next poll is a 401 (R4.1). `wait` is the server's hold
   * budget; it caps at 25 s server-side. Delivery marks nothing —
   * an envelope the server has no result for is re-delivered
   * verbatim by a later poll, and the receiver answers re-delivery
   * from its cache.
   */
  async channelPoll(waitMs: number): Promise<ChannelPollBatch> {
    const wait = Math.max(0, Math.trunc(waitMs));
    const payload = (await this.request(`/api/device/channel/poll?wait=${wait}`, {
      method: "GET",
    })) as { sessionOpen?: unknown; epoch?: unknown; commands?: unknown } | null;
    return {
      sessionOpen: payload?.sessionOpen === true,
      epoch: typeof payload?.epoch === "number" ? payload.epoch : null,
      commands: Array.isArray(payload?.commands) ? payload.commands : [],
    };
  }

  /** POST /api/device/revoke — self-revocation on sign-out (R4.2). PoP-signed. */
  async revoke(): Promise<void> {
    await this.popPost("/api/device/revoke", {});
  }

  get origin(): string {
    return this.baseUrl;
  }
}
