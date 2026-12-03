import { createHash, randomBytes } from "node:crypto";
import { type HttpPost, HubError, createPublicHttpsPost, validateEndpoint } from "./http.js";
import type { HubPrincipal } from "./hub.js";
import type { HubCredential, HubStore, HubVault } from "./store.js";

/** Operator-registered OAuth metadata. No endpoints or client secrets supplied by an agent. */
export interface HubOAuthConfig {
  id: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  issuer: string;
  redirectUri: string;
  clientId: string;
  scopes: string[];
  resource: string;
  clientSecretRef?: string;
}
interface PendingGrant {
  tenantId: string;
  userId: string;
  configId: string;
  credentialRef: string;
  verifier: string;
  expiresAt: number;
  autoConnect?: boolean;
}
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export class HubOAuth {
  private configs = new Map<string, HubOAuthConfig>();
  private post: HttpPost;
  constructor(
    private store: HubStore,
    private vault: HubVault,
    configs: HubOAuthConfig[],
    approvedEndpoints: readonly string[],
    post?: HttpPost,
  ) {
    for (const c of configs) {
      validateEndpoint(c.authorizationEndpoint, approvedEndpoints);
      validateEndpoint(c.tokenEndpoint, approvedEndpoints);
      validateEndpoint(c.resource, approvedEndpoints);
      validateEndpoint(c.redirectUri, [c.redirectUri]);
      if (this.configs.has(c.id)) throw new HubError("DUPLICATE_OAUTH_CONFIG");
      this.configs.set(c.id, structuredClone(c));
    }
    this.post = post || createPublicHttpsPost(configs.map((c) => c.tokenEndpoint));
  }
  private config(id: string): HubOAuthConfig {
    const c = this.configs.get(id);
    if (!c) throw new HubError("OAUTH_CONFIG_NOT_FOUND");
    return c;
  }
  begin(p: HubPrincipal, configId: string, credentialRef: string, autoConnect = false): string {
    const c = this.config(configId);
    // Reserve credential ownership before issuing consent; prevent alias collisions and takeover.
    const credentialKey = JSON.stringify([p.tenantId, credentialRef]);
    this.store.transaction(() => {
      const owner = this.store.get<{ userId: string; configId: string }>(
        "oauth-owners",
        credentialKey,
      );
      if (
        (owner && (owner.userId !== p.userId || owner.configId !== configId)) ||
        (!owner && this.store.get("credentials", credentialKey))
      )
        throw new HubError("CREDENTIAL_OWNERSHIP_DENIED");
      this.store.put("oauth-owners", credentialKey, { userId: p.userId, configId });
    });
    const state = randomBytes(32).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    this.store.put("oauth-pending", digest(state), {
      tenantId: p.tenantId,
      userId: p.userId,
      configId,
      credentialRef,
      verifier,
      autoConnect,
      expiresAt: Date.now() + 600000,
    } satisfies PendingGrant);
    const url = new URL(c.authorizationEndpoint);
    for (const [k, v] of Object.entries({
      response_type: "code",
      client_id: c.clientId,
      redirect_uri: c.redirectUri,
      scope: c.scopes.join(" "),
      resource: c.resource,
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    }))
      url.searchParams.set(k, v);
    return url.toString();
  }
  private async exchange(
    tenantId: string,
    c: HubOAuthConfig,
    fields: Record<string, string>,
  ): Promise<Record<string, unknown>> {
    const form = new URLSearchParams({ ...fields, client_id: c.clientId, resource: c.resource });
    if (c.clientSecretRef)
      form.set(
        "client_secret",
        this.vault.get(tenantId, c.clientSecretRef, c.tokenEndpoint).secret,
      );
    try {
      const reply = await this.post(
        c.tokenEndpoint,
        { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        form.toString(),
      );
      const value = reply.body as Record<string, unknown>;
      if (
        !value ||
        typeof value.access_token !== "string" ||
        !value.access_token ||
        value.access_token.length > 65536 ||
        /[\r\n]/.test(value.access_token) ||
        String(value.token_type).toLowerCase() !== "bearer" ||
        typeof value.expires_in !== "number" ||
        !Number.isFinite(value.expires_in) ||
        value.expires_in <= 0 ||
        value.expires_in > 31536000
      )
        throw new HubError("INVALID_OAUTH_TOKEN_RESPONSE");
      if (
        value.refresh_token !== undefined &&
        (typeof value.refresh_token !== "string" ||
          !value.refresh_token ||
          /[\r\n]/.test(value.refresh_token))
      )
        throw new HubError("INVALID_OAUTH_TOKEN_RESPONSE");
      if (
        value.scope !== undefined &&
        (typeof value.scope !== "string" ||
          value.scope.split(" ").some((s) => !c.scopes.includes(s)))
      )
        throw new HubError("OAUTH_SCOPE_ESCALATION");
      return value;
    } catch {
      throw new HubError("OAUTH_EXCHANGE_FAILED");
    }
  }
  private credential(
    value: Record<string, unknown>,
    c: HubOAuthConfig,
    ownerId: string,
    oldRefresh?: string,
  ): HubCredential {
    return {
      ownerId,
      kind: "oauth",
      audiences: [c.resource],
      secret: value.access_token as string,
      refreshToken: (value.refresh_token as string | undefined) || oldRefresh,
      expiresAt: Date.now() + (value.expires_in as number) * 1000,
    };
  }
  async complete(p: HubPrincipal, state: string, code: string, issuer?: string) {
    const pending = this.store.transaction(() => {
      const key = digest(state);
      const row = this.store.get<PendingGrant>("oauth-pending", key);
      if (
        !row ||
        row.tenantId !== p.tenantId ||
        row.userId !== p.userId ||
        row.expiresAt < Date.now()
      )
        throw new HubError("INVALID_OAUTH_STATE");
      const c = this.config(row.configId);
      if (issuer !== undefined && issuer !== c.issuer) throw new HubError("OAUTH_ISSUER_MISMATCH");
      this.store.remove("oauth-pending", key);
      return row;
    });
    const c = this.config(pending.configId);
    const value = await this.exchange(p.tenantId, c, {
      grant_type: "authorization_code",
      code,
      redirect_uri: c.redirectUri,
      code_verifier: pending.verifier,
    });
    this.store.transaction(() => {
      this.vault.put(p.tenantId, pending.credentialRef, this.credential(value, c, p.userId));
      this.store.put("oauth-bindings", JSON.stringify([p.tenantId, pending.credentialRef]), {
        configId: c.id,
        ownerId: p.userId,
      });
      this.store.remove("oauth-refresh-lock", JSON.stringify([p.tenantId, pending.credentialRef]));
    });
    return {
      endpoint: c.resource,
      credentialRef: pending.credentialRef,
      autoConnect: pending.autoConnect === true,
    };
  }
  /** Refresh before expiration. Never replay a token exchange with uncertain outcome. */
  async headers(
    tenantId: string,
    reference: string,
    endpoint: string,
  ): Promise<Record<string, string>> {
    const value = this.vault.get(tenantId, reference, endpoint);
    if (value.kind !== "oauth" || (value.expiresAt || 0) > Date.now() + 60000)
      return this.vault.headers(tenantId, reference, endpoint);
    const key = JSON.stringify([tenantId, reference]);
    const binding = this.store.get<{ configId: string }>("oauth-bindings", key);
    if (!binding || !value.refreshToken) throw new HubError("OAUTH_REAUTH_REQUIRED");
    const c = this.config(binding.configId);
    if (c.resource !== endpoint) throw new HubError("OAUTH_RESOURCE_MISMATCH");
    this.store.transaction(() => {
      if (this.store.get("oauth-refresh-lock", key))
        throw new HubError("OAUTH_REFRESH_PENDING_OR_UNKNOWN");
      this.store.put("oauth-refresh-lock", key, { startedAt: Date.now() });
    });
    try {
      const result = await this.exchange(tenantId, c, {
        grant_type: "refresh_token",
        refresh_token: value.refreshToken,
      });
      this.store.transaction(() => {
        if (this.vault.get(tenantId, reference, endpoint).secret !== value.secret)
          throw new HubError("OAUTH_CREDENTIAL_REPLACED");
        this.vault.put(
          tenantId,
          reference,
          this.credential(result, c, value.ownerId, value.refreshToken),
        );
        this.store.remove("oauth-refresh-lock", key);
      });
      return this.vault.headers(tenantId, reference, endpoint);
    } catch {
      throw new HubError("OAUTH_REAUTH_REQUIRED");
    }
  }
}
