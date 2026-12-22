/**
 * Pairing + device-session manager (design §3 as amended by
 * EXTENSION-AUTH-DECISION M1–M5).
 *
 * The service worker is the only component that ever holds the
 * device token: tokens live in chrome.storage.session (never in
 * chrome.storage.local, never in a message to the panel), the
 * pairing verifier lives there too, and every panel-facing method
 * returns status VIEWS — ids, scopes, expiry, server-rendered
 * permission/run data — from which the token is absent by
 * construction.
 *
 * Fail-closed state model (the panel renders exactly these):
 *  - "unpaired"        — no token, no pending pairing;
 *  - "pairing"         — finish tab opened, grant not yet redeemed;
 *  - "paired"          — token held (refreshed by PoP before expiry);
 *  - "pairing-expired" — the 90 s grant window closed unredeemed;
 *  - "grant-burned"    — redeem attempt caps burned the grant (R5.2);
 *  - "revoked"         — the server registry says this device is
 *                        revoked/expired: local state is wiped and
 *                        the deviceId + keypair are retired (design
 *                        §3: a revoked device re-pairs from step 1).
 */

import type { PermissionDecision, PermissionRequestView } from "../shared/permission-contract";
import {
  type ChannelPollBatch,
  DeviceApiError,
  type DeviceTokens,
  NotPairedError,
} from "./api-client";
import type { DeviceKeyProvider } from "./device-key";

export const GRANT_TTL_MS = 90_000;
const REFRESH_SKEW_MS = 60_000;
const POLL_INTERVAL_MS = 2_000;

const DEVICE_ID_KEY = "orba.deviceId";
const DEVICE_RECORD_KEY = "orba.deviceRecord";
const DEVICE_NOTICE_KEY = "orba.deviceNotice";
const TOKENS_KEY = "orba.deviceTokens";
const PENDING_KEY = "orba.pendingPairing";
const PAIRING_NOTICE_KEY = "orba.pairingNotice";

export interface KeyValueStorage {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
}

/** The slice of the device api-client the manager drives. */
export interface DeviceApi {
  redeemGrant(input: {
    code?: string;
    challenge?: string;
    verifier: string;
    deviceId: string;
  }): Promise<{ deviceToken: string; expiresAt: string; deviceId: string; scopes: string[] }>;
  refresh(scopes?: string[]): Promise<{
    deviceToken: string;
    expiresAt: string;
    deviceId: string;
    scopes: string[];
  }>;
  me(): Promise<unknown>;
  permissionCounts(): Promise<Record<string, number>>;
  listPermissions(conversationId: string): Promise<PermissionRequestView[]>;
  listRuns(conversationId: string): Promise<unknown>;
  decidePermission(requestId: string, decision: PermissionDecision): Promise<void>;
  revoke(): Promise<void>;
  /**
   * Channel surface (slice 4), optional on this interface: the
   * pairing fakes do not implement it, the real OrbaApiClient does.
   * PairingManager.channelApi() exposes it only when present.
   */
  channelUpgradeNonce?(): Promise<{ upgradeNonce: string; expiresAt: number }>;
  channelUpgrade?(upgradeNonce: string): Promise<{ epoch: number; deviceId: string }>;
  submitChannelMessage?(message: Record<string, unknown>): Promise<unknown>;
  /** Long-poll command delivery (slice 5/6), same optionality. */
  channelPoll?(waitMs: number): Promise<ChannelPollBatch>;
}

export type PairingPhase =
  | "unpaired"
  | "pairing"
  | "paired"
  | "pairing-expired"
  | "grant-burned"
  | "revoked";

export interface PairingStatusView {
  phase: PairingPhase;
  deviceId: string;
  /** Why an unpaired panel is showing a notice, when it is. */
  notice: "session-ended" | null;
  tokenExpiresAt: number | null;
  scopes: string[];
  pairedAt: number | null;
}

export interface DeviceIdentityView {
  deviceId: string;
  label: string | null;
  browser: string | null;
  extensionVersion: string | null;
  state: string;
  scopes: string[];
  pairedAt: number | null;
  lastSeenAt: number | null;
}

export interface RunView {
  runId: string;
  status: string;
  text: string;
  createdAt: number;
  finishedAt: number | null;
  conversationId: string;
}

/** Everything the panel renders. Contains no credential material. */
export interface PanelData {
  status: PairingStatusView;
  device: DeviceIdentityView | null;
  account: { tenantId: string; userId: string } | null;
  permissions: PermissionRequestView[];
  pendingCounts: Record<string, number>;
  activity: RunView[];
}

interface DeviceRecord {
  deviceId: string;
  scopes: string[];
  pairedAt: number;
}

interface PendingPairing {
  verifier: string;
  challenge: string;
  startedAt: number;
}

export interface PairingDeps {
  createApi: (getTokens: () => DeviceTokens | null, sign: DeviceKeyProvider["sign"]) => DeviceApi;
  keys: DeviceKeyProvider;
  sessionStore: KeyValueStorage;
  localStore: KeyValueStorage;
  openTab: (url: string) => Promise<void>;
  extensionId: string;
  origin: string;
  extensionVersion?: string;
  now?: () => number;
  randomBytes?: (length: number) => Uint8Array;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  autoPoll?: boolean;
}

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256Base64url(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return base64url(new Uint8Array(digest));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export class PairingManager {
  private readonly now: () => number;
  private readonly randomBytes: (length: number) => Uint8Array;
  private readonly api: DeviceApi;
  private deviceId: string | null = null;
  private tokens: DeviceTokens | null = null;
  private record: DeviceRecord | null = null;
  private pending: PendingPairing | null = null;
  private revokedNotice = false;
  private pairingNotice: "expired" | "burned" | null = null;
  private sessionEndedNotice = false;
  private redeemInFlight: Promise<PairingStatusView> | null = null;
  private pollTimer: unknown = null;
  private pollGeneration = 0;
  private readonly initialized: Promise<void>;

  constructor(private readonly deps: PairingDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.randomBytes =
      deps.randomBytes ??
      ((length) => {
        const bytes = new Uint8Array(length);
        crypto.getRandomValues(bytes);
        return bytes;
      });
    this.api = deps.createApi(() => this.tokens, deps.keys.sign);
    this.initialized = this.init();
  }

  private async init(): Promise<void> {
    const [deviceId, tokens, record, pending, notice, pairingNotice] = await Promise.all([
      this.deps.localStore.get(DEVICE_ID_KEY),
      this.deps.sessionStore.get(TOKENS_KEY),
      this.deps.localStore.get(DEVICE_RECORD_KEY),
      this.deps.sessionStore.get(PENDING_KEY),
      this.deps.localStore.get(DEVICE_NOTICE_KEY),
      this.deps.sessionStore.get(PAIRING_NOTICE_KEY),
    ]);
    if (typeof deviceId === "string" && deviceId.length > 0) {
      this.deviceId = deviceId;
    } else {
      this.deviceId = crypto.randomUUID();
      await this.deps.localStore.set(DEVICE_ID_KEY, this.deviceId);
    }
    if (
      isRecord(tokens) &&
      typeof tokens.deviceToken === "string" &&
      typeof tokens.expiresAt === "number"
    ) {
      this.tokens = { deviceToken: tokens.deviceToken, expiresAt: tokens.expiresAt };
    }
    if (
      isRecord(record) &&
      typeof record.deviceId === "string" &&
      typeof record.pairedAt === "number" &&
      Array.isArray(record.scopes)
    ) {
      this.record = {
        deviceId: record.deviceId,
        pairedAt: record.pairedAt,
        scopes: record.scopes.filter((s): s is string => typeof s === "string"),
      };
    }
    if (
      isRecord(pending) &&
      typeof pending.verifier === "string" &&
      typeof pending.challenge === "string" &&
      typeof pending.startedAt === "number"
    ) {
      this.pending = {
        verifier: pending.verifier,
        challenge: pending.challenge,
        startedAt: pending.startedAt,
      };
    }
    this.revokedNotice = notice === "revoked";
    if (pairingNotice === "expired" || pairingNotice === "burned") {
      this.pairingNotice = pairingNotice;
    }
    if (this.record && !this.tokens) {
      // The registry row survives, but the token lived in session
      // storage and the browser session ended: pairing cannot resume
      // silently (refresh itself needs the bearer), so the honest
      // state is unpaired with the reason named. Re-pairing with the
      // same deviceId + key is an idempotent re-finish server-side.
      this.record = null;
      await this.deps.localStore.remove(DEVICE_RECORD_KEY);
      this.sessionEndedNotice = true;
    }
    if (this.pending && this.now() - this.pending.startedAt >= GRANT_TTL_MS) {
      await this.expirePending();
    }
    if (this.pending && !this.tokens && this.deps.autoPoll !== false) {
      // A service-worker restart mid-pairing resumes the polling
      // fallback; the hand-off path wakes the worker on its own.
      this.beginPolling();
    }
  }

  async currentDeviceId(): Promise<string> {
    await this.initialized;
    return this.deviceId as string;
  }

  /**
   * The channel-capable view of the device API (slice 4), or null
   * when the injected client has no channel surface. The returned
   * client reads tokens through the same closure as every other
   * device call, so the channel rides the live pairing session —
   * including its refresh and revocation handling.
   */
  channelApi(): {
    channelUpgradeNonce(): Promise<{ upgradeNonce: string; expiresAt: number }>;
    channelUpgrade(upgradeNonce: string): Promise<{ epoch: number; deviceId: string }>;
    submitChannelMessage(message: Record<string, unknown>): Promise<unknown>;
    channelPoll?: (waitMs: number) => Promise<ChannelPollBatch>;
  } | null {
    const api = this.api;
    if (!api.channelUpgradeNonce || !api.channelUpgrade || !api.submitChannelMessage) {
      return null;
    }
    return {
      channelUpgradeNonce: () => api.channelUpgradeNonce!(),
      channelUpgrade: (nonce) => api.channelUpgrade!(nonce),
      submitChannelMessage: (message) => api.submitChannelMessage!(message),
      ...(api.channelPoll ? { channelPoll: (waitMs: number) => api.channelPoll!(waitMs) } : {}),
    };
  }

  // --- Pairing ---------------------------------------------------------

  async startPairing(): Promise<PairingStatusView> {
    await this.initialized;
    this.stopPolling();
    this.revokedNotice = false;
    this.pairingNotice = null;
    this.sessionEndedNotice = false;
    await this.deps.localStore.remove(DEVICE_NOTICE_KEY);
    await this.deps.sessionStore.remove(PAIRING_NOTICE_KEY);

    const verifier = base64url(this.randomBytes(32));
    const challenge = await sha256Base64url(verifier);
    this.pending = { verifier, challenge, startedAt: this.now() };
    await this.deps.sessionStore.set(PENDING_KEY, this.pending);

    const deviceId = this.deviceId as string;
    const publicKey = await this.deps.keys.publicKeyBase64url();
    const finish = new URLSearchParams({
      client_type: "extension",
      challenge,
      device_id: deviceId,
      device_key: publicKey,
      extension_id: this.deps.extensionId,
      ...(this.deps.extensionVersion ? { version: this.deps.extensionVersion } : {}),
    });
    const finishPath = `/api/auth/extension/finish?${finish.toString()}`;
    const startUrl = `${this.deps.origin}/api/auth/oauth/google?next=${encodeURIComponent(finishPath)}`;
    await this.deps.openTab(startUrl);
    if (this.deps.autoPoll !== false) this.beginPolling();
    return this.statusView();
  }

  /**
   * The externally-connectable hand-off (design §3.4a): the callback
   * page delivers the one-time code; redeem it against the pending
   * pairing. Concurrent delivery (hand-off + polling) converges on
   * one in-flight redeem; the grant is single-use server-side too.
   */
  async handleGrantCode(code: string): Promise<PairingStatusView> {
    await this.initialized;
    if (!this.pending || typeof code !== "string" || code.length === 0) {
      return this.statusView();
    }
    return this.redeemOnce(() => ({ code }));
  }

  /** One polling-fallback attempt (design §3.4b). */
  async pollOnce(): Promise<void> {
    await this.initialized;
    if (!this.pending || this.tokens) return;
    if (this.now() - this.pending.startedAt >= GRANT_TTL_MS) {
      await this.expirePending();
      return;
    }
    await this.redeemOnce(() => ({ challenge: (this.pending as PendingPairing).challenge }));
  }

  private redeemOnce(
    shape: () => { code: string } | { challenge: string },
  ): Promise<PairingStatusView> {
    if (this.redeemInFlight) return this.redeemInFlight;
    const pending = this.pending;
    if (!pending) return Promise.resolve(this.statusView());
    const redeemShape = shape();
    this.redeemInFlight = (async () => {
      try {
        const result = await this.api.redeemGrant({
          ...redeemShape,
          verifier: pending.verifier,
          deviceId: this.deviceId as string,
        });
        this.tokens = {
          deviceToken: result.deviceToken,
          expiresAt: Date.parse(result.expiresAt),
        };
        this.record = {
          deviceId: result.deviceId,
          scopes: result.scopes,
          pairedAt: this.now(),
        };
        this.pending = null;
        this.pairingNotice = null;
        await Promise.all([
          this.deps.sessionStore.set(TOKENS_KEY, this.tokens),
          this.deps.localStore.set(DEVICE_RECORD_KEY, this.record),
          this.deps.sessionStore.remove(PENDING_KEY),
          this.deps.sessionStore.remove(PAIRING_NOTICE_KEY),
        ]);
        this.stopPolling();
      } catch (error) {
        if (error instanceof DeviceApiError && error.status === 429) {
          // R5.2: the code-path cap BURNS the grant; on the polling
          // path the cap means the window is unusable either way.
          // The pairing is dead — say so, never retry it.
          this.pending = null;
          this.pairingNotice = "burned";
          await Promise.all([
            this.deps.sessionStore.remove(PENDING_KEY),
            this.deps.sessionStore.set(PAIRING_NOTICE_KEY, "burned"),
          ]);
          this.stopPolling();
        } else if (
          error instanceof DeviceApiError &&
          error.status === 401 &&
          "code" in redeemShape
        ) {
          // The hand-off code was refused: expired, already consumed
          // by the racing poll, or not this client's grant. If the
          // poll already paired us the tokens check above wins; a
          // bare refusal with the window closed is expiry.
          if (!this.tokens && this.now() - pending.startedAt >= GRANT_TTL_MS) {
            await this.expirePending();
          }
        }
        // Polling-path 401s are the expected "grant not created yet"
        // signal and leave the pending pairing untouched.
      }
      return this.statusView();
    })().finally(() => {
      this.redeemInFlight = null;
    });
    return this.redeemInFlight;
  }

  private async expirePending(): Promise<void> {
    this.pending = null;
    this.pairingNotice = "expired";
    this.stopPolling();
    await Promise.all([
      this.deps.sessionStore.remove(PENDING_KEY),
      this.deps.sessionStore.set(PAIRING_NOTICE_KEY, "expired"),
    ]);
  }

  private beginPolling(): void {
    const generation = ++this.pollGeneration;
    const tick = () => {
      if (generation !== this.pollGeneration) return;
      void this.pollOnce().finally(() => {
        if (generation === this.pollGeneration && this.pending && !this.tokens) {
          this.pollTimer = (this.deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms)))(
            tick,
            POLL_INTERVAL_MS,
          );
        }
      });
    };
    this.pollTimer = (this.deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms)))(
      tick,
      POLL_INTERVAL_MS,
    );
  }

  private stopPolling(): void {
    this.pollGeneration += 1;
    if (this.pollTimer !== null) {
      (this.deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)))(
        this.pollTimer,
      );
      this.pollTimer = null;
    }
  }

  // --- Token lifecycle ---------------------------------------------------

  /**
   * Refresh by PoP before expiry (M5). A 401 from the device family
   * means the registry row is no longer active — revocation — and is
   * handled as such; transient failures keep the current token.
   */
  private async ensureFresh(): Promise<boolean> {
    if (!this.tokens) return false;
    if (this.now() < this.tokens.expiresAt - REFRESH_SKEW_MS) return true;
    try {
      const result = await this.api.refresh();
      this.tokens = {
        deviceToken: result.deviceToken,
        expiresAt: Date.parse(result.expiresAt),
      };
      if (this.record) this.record = { ...this.record, scopes: result.scopes };
      await this.deps.sessionStore.set(TOKENS_KEY, this.tokens);
      return true;
    } catch (error) {
      if (error instanceof DeviceApiError && error.status === 401) {
        await this.applyRevocation();
        return false;
      }
      return this.now() < this.tokens.expiresAt;
    }
  }

  /**
   * A device-family 401 observed outside the panel paths — the
   * standing example is the channel poll (slice 6), which runs
   * without any panel interaction to trip the checks above. The
   * registry row is no longer active, so the slice-3 revocation
   * handling applies unchanged: wipe + retire. A no-op when there
   * is no pairing state to clear.
   */
  async handleUnauthorized(): Promise<void> {
    await this.initialized;
    if (!this.tokens && !this.record) return;
    await this.applyRevocation();
  }

  /** Server-side revocation discovered through a 401: wipe + retire. */
  private async applyRevocation(): Promise<void> {
    this.stopPolling();
    this.tokens = null;
    this.record = null;
    this.pending = null;
    this.revokedNotice = true;
    await Promise.all([
      this.deps.sessionStore.remove(TOKENS_KEY),
      this.deps.sessionStore.remove(PENDING_KEY),
      this.deps.localStore.remove(DEVICE_RECORD_KEY),
      this.deps.localStore.set(DEVICE_NOTICE_KEY, "revoked"),
    ]);
    await this.deps.keys.retire();
    this.deviceId = crypto.randomUUID();
    await this.deps.localStore.set(DEVICE_ID_KEY, this.deviceId);
  }

  /**
   * Self-revoke from the panel's device controls (design §3): notify
   * the server when reachable, wipe locally regardless — the local
   * wipe never waits on the network.
   */
  async disconnect(): Promise<PairingStatusView> {
    await this.initialized;
    if (this.tokens) {
      try {
        await this.api.revoke();
      } catch {
        // Server unreachable or already revoked: local wipe proceeds.
      }
    }
    this.stopPolling();
    this.tokens = null;
    this.record = null;
    this.pending = null;
    this.revokedNotice = false;
    this.pairingNotice = null;
    await Promise.all([
      this.deps.sessionStore.remove(TOKENS_KEY),
      this.deps.sessionStore.remove(PENDING_KEY),
      this.deps.sessionStore.remove(PAIRING_NOTICE_KEY),
      this.deps.localStore.remove(DEVICE_RECORD_KEY),
      this.deps.localStore.remove(DEVICE_NOTICE_KEY),
    ]);
    await this.deps.keys.retire();
    this.deviceId = crypto.randomUUID();
    await this.deps.localStore.set(DEVICE_ID_KEY, this.deviceId);
    return this.statusView();
  }

  // --- Panel data ----------------------------------------------------------

  async status(): Promise<PairingStatusView> {
    await this.initialized;
    if (this.tokens) await this.ensureFresh();
    if (this.pending && this.now() - this.pending.startedAt >= GRANT_TTL_MS) {
      await this.expirePending();
    }
    return this.statusView();
  }

  private statusView(): PairingStatusView {
    const base = {
      deviceId: this.deviceId as string,
      notice: this.sessionEndedNotice ? ("session-ended" as const) : null,
      tokenExpiresAt: this.tokens?.expiresAt ?? null,
      scopes: this.record?.scopes ?? [],
      pairedAt: this.record?.pairedAt ?? null,
    };
    if (this.tokens) return { ...base, phase: "paired" };
    if (this.revokedNotice) return { ...base, phase: "revoked" };
    if (this.pending) return { ...base, phase: "pairing" };
    if (this.pairingNotice === "expired") return { ...base, phase: "pairing-expired" };
    if (this.pairingNotice === "burned") return { ...base, phase: "grant-burned" };
    return { ...base, phase: "unpaired" };
  }

  async panelData(): Promise<PanelData> {
    const status = await this.status();
    if (status.phase !== "paired") {
      return {
        status,
        device: null,
        account: null,
        permissions: [],
        pendingCounts: {},
        activity: [],
      };
    }
    try {
      const me = (await this.api.me()) as {
        device?: Record<string, unknown>;
        account?: { tenantId: string; userId: string };
      } | null;
      const counts = await this.api.permissionCounts();
      const permissions = await this.api.listPermissions("");
      const activity: RunView[] = [];
      for (const conversationId of Object.keys(counts).slice(0, 3)) {
        const payload = (await this.api.listRuns(conversationId)) as {
          runs?: Array<Record<string, unknown>>;
        } | null;
        for (const run of payload?.runs ?? []) {
          activity.push({
            runId: String(run.runId ?? ""),
            status: String(run.status ?? ""),
            text: String(run.text ?? ""),
            createdAt: typeof run.createdAt === "number" ? run.createdAt : 0,
            finishedAt: typeof run.finishedAt === "number" ? run.finishedAt : null,
            conversationId,
          });
        }
      }
      activity.sort((a, b) => b.createdAt - a.createdAt);
      const device = me?.device;
      return {
        status,
        device: device
          ? {
              deviceId: String(device.deviceId ?? ""),
              label: typeof device.label === "string" ? device.label : null,
              browser: typeof device.browser === "string" ? device.browser : null,
              extensionVersion:
                typeof device.extensionVersion === "string" ? device.extensionVersion : null,
              state: String(device.state ?? ""),
              scopes: Array.isArray(device.scopes)
                ? device.scopes.filter((s): s is string => typeof s === "string")
                : [],
              pairedAt: typeof device.pairedAt === "number" ? device.pairedAt : null,
              lastSeenAt: typeof device.lastSeenAt === "number" ? device.lastSeenAt : null,
            }
          : null,
        account: me?.account ?? null,
        permissions,
        pendingCounts: counts,
        activity: activity.slice(0, 10),
      };
    } catch (error) {
      if (error instanceof DeviceApiError && error.status === 401) {
        await this.applyRevocation();
        return {
          status: this.statusView(),
          device: null,
          account: null,
          permissions: [],
          pendingCounts: {},
          activity: [],
        };
      }
      if (error instanceof NotPairedError) {
        return {
          status: this.statusView(),
          device: null,
          account: null,
          permissions: [],
          pendingCounts: {},
          activity: [],
        };
      }
      throw error;
    }
  }

  async decide(requestId: string, decision: PermissionDecision): Promise<PanelData> {
    await this.initialized;
    if (!this.tokens) throw new NotPairedError();
    await this.ensureFresh();
    try {
      await this.api.decidePermission(requestId, decision);
    } catch (error) {
      if (error instanceof DeviceApiError && error.status === 401) {
        await this.applyRevocation();
      }
      throw error;
    }
    return this.panelData();
  }
}
