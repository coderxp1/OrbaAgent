import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  exchangeIssuerToken,
  issueAuthorization,
  issuerGrants,
  readAuthorization,
  revokeIssuerGrant,
  stagingIssuer,
  stagingIssuerOwner,
} from "./mcp-issuer";
import { mcpProjectScope } from "./mcp-oauth";

afterEach(() => vi.unstubAllEnvs());

it("binds authorization to exact client, redirect, resource, PKCE and owner, then rotates and revokes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orba-issuer-"));
  try {
    const redirect = "http://127.0.0.1:8765/callback";
    vi.stubEnv("ORBA_PRIVATE_STAGE_USER_ID", "owner");
    vi.stubEnv("ORBA_MCP_ISSUER_DB_FILE", join(dir, "oauth.sqlite"));
    vi.stubEnv("ORBA_MCP_ISSUER_ORIGIN", "https://staging.orbaagent.dev");
    vi.stubEnv(
      "ORBA_MCP_ISSUER_CLIENTS",
      JSON.stringify({
        test: { name: "Test Client", redirectUris: [redirect] },
        other: { name: "Other", redirectUris: [redirect] },
      }),
    );
    const config = stagingIssuer()!;
    const verifier = "a".repeat(43);
    const parameters = new URLSearchParams({
      client_id: "test",
      redirect_uri: redirect,
      response_type: "code",
      resource: config.resource,
      scope: mcpProjectScope,
      state: "state",
      code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    });
    expect(
      readAuthorization(new URLSearchParams([...parameters, ["redirect_uri", redirect]]), config),
    ).toBeNull();
    const badTarget = new URLSearchParams(parameters);
    badTarget.set("redirect_uri", "https://evil.example/callback");
    expect(readAuthorization(badTarget, config)).toBeNull();
    const auth = readAuthorization(parameters, config)!;
    expect(issueAuthorization(config, "different-account", auth)).toBeNull();
    const code = issueAuthorization(config, "owner", auth)!;
    const form = new URLSearchParams({
      client_id: "test",
      grant_type: "authorization_code",
      code,
      redirect_uri: redirect,
      resource: config.resource,
      code_verifier: verifier,
    });
    for (const [field, alternate] of [
      ["client_id", "other"],
      ["code_verifier", "b".repeat(43)],
      ["resource", "https://evil.example/api/mcp"],
      ["redirect_uri", "http://127.0.0.1:8766/callback"],
    ]) {
      const invalid = new URLSearchParams(form);
      invalid.set(field, alternate);
      expect(exchangeIssuerToken(config, invalid)).toBeNull();
    }
    const first = exchangeIssuerToken(config, form)!;
    expect(exchangeIssuerToken(config, form)).toBeNull();
    expect(stagingIssuerOwner(first.access_token)).toEqual({
      userId: "owner",
      tenantId: "owner",
      chat: false,
    });
    const refresh = new URLSearchParams({
      client_id: "test",
      grant_type: "refresh_token",
      refresh_token: first.refresh_token,
      resource: config.resource,
    });
    const second = exchangeIssuerToken(config, refresh)!;
    expect(second.refresh_token).not.toBe(first.refresh_token);
    expect(exchangeIssuerToken(config, refresh)).toBeNull();
    const [grant] = issuerGrants(config, "owner");
    expect(issuerGrants(config, "different-account")).toEqual([]);
    revokeIssuerGrant(config, "different-account", grant.id);
    expect(stagingIssuerOwner(second.access_token)).toBeTruthy();
    revokeIssuerGrant(config, "owner", grant.id);
    expect(stagingIssuerOwner(first.access_token)).toBeNull();
    expect(stagingIssuerOwner(second.access_token)).toBeNull();
    refresh.set("refresh_token", second.refresh_token);
    expect(exchangeIssuerToken(config, refresh)).toBeNull();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
