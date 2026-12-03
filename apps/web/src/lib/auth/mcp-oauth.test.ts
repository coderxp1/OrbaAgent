import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { afterEach, expect, it, vi } from "vitest";
import { mcpChatScope, mcpProjectScope, verifyMcpOAuthToken } from "./mcp-oauth";

afterEach(() => vi.unstubAllEnvs());

it("requires a signed OAuth access token for the resource, client, pilot and scope", async () => {
  const issuer = "https://auth.example.org";
  const resource = "https://staging.orbaagent.dev/api/mcp";
  vi.stubEnv("ORBA_PRIVATE_STAGE_USER_ID", "pilot");
  vi.stubEnv("ORBA_MCP_OAUTH_ISSUER", issuer);
  vi.stubEnv("ORBA_MCP_OAUTH_JWKS_URL", `${issuer}/keys`);
  vi.stubEnv("ORBA_MCP_OAUTH_RESOURCE", resource);
  vi.stubEnv("ORBA_MCP_OAUTH_CLIENT_IDS", "approved");
  const { privateKey, publicKey } = await generateKeyPair("ES256");
  const keys = createLocalJWKSet({ keys: [await exportJWK(publicKey)] });
  const sign = (
    audience = resource,
    client_id = "approved",
    sub = "pilot",
    typ = "at+jwt",
    scope = mcpProjectScope,
    expirationTime = "2m",
  ) =>
    new SignJWT({ client_id, scope })
      .setProtectedHeader({ alg: "ES256", typ })
      .setIssuer(issuer)
      .setSubject(sub)
      .setAudience(audience)
      .setExpirationTime(expirationTime)
      .sign(privateKey);

  expect(await verifyMcpOAuthToken(await sign(), keys)).toEqual({
    tenantId: "pilot",
    userId: "pilot",
    chat: false,
  });
  expect(
    await verifyMcpOAuthToken(
      await sign(resource, "approved", "pilot", "at+jwt", `${mcpProjectScope} ${mcpChatScope}`),
      keys,
    ),
  ).toMatchObject({ chat: true });
  for (const token of await Promise.all([
    sign("https://other.example.org/api/mcp"),
    sign(resource, "other"),
    sign(resource, "approved", "other-user"),
    sign(resource, "approved", "pilot", "JWT"),
    sign(resource, "approved", "pilot", "at+jwt", mcpChatScope),
    sign(resource, "approved", "pilot", "at+jwt", mcpProjectScope, "-2m"),
  ]))
    expect(await verifyMcpOAuthToken(token, keys)).toBeNull();
});
