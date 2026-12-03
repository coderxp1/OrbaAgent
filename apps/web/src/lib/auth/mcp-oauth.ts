import { type JWTVerifyGetKey, createRemoteJWKSet, jwtVerify } from "jose";

export const mcpProjectScope = "orba:mcp:projects:read";
export const mcpChatScope = "orba:mcp:chat";
const metadataPath = "/.well-known/oauth-protected-resource/api/mcp";

function httpsUrl(value: string | undefined) {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.hash && !url.search
      ? url
      : null;
  } catch {
    return null;
  }
}

export function mcpOAuthConfig() {
  const userId = process.env.ORBA_PRIVATE_STAGE_USER_ID;
  const issuer = process.env.ORBA_MCP_OAUTH_ISSUER;
  const issuerUrl = httpsUrl(issuer);
  const jwks = httpsUrl(process.env.ORBA_MCP_OAUTH_JWKS_URL);
  const resource = process.env.ORBA_MCP_OAUTH_RESOURCE;
  const resourceUrl = httpsUrl(resource);
  const clients = new Set(
    process.env.ORBA_MCP_OAUTH_CLIENT_IDS?.split(",")
      .map((id) => id.trim())
      .filter(Boolean),
  );
  if (
    !userId ||
    !issuer ||
    !issuerUrl ||
    !jwks ||
    jwks.origin !== issuerUrl.origin ||
    !resource ||
    resourceUrl?.pathname !== "/api/mcp" ||
    !clients.size
  )
    return null;
  return {
    userId,
    issuer,
    resource,
    jwks,
    clients,
    metadataUrl: new URL(metadataPath, resourceUrl).href,
  };
}

let cachedKeys: { url: string; get: JWTVerifyGetKey } | undefined;

function remoteKeys(url: URL): JWTVerifyGetKey {
  if (!cachedKeys || cachedKeys.url !== url.href) {
    cachedKeys = { url: url.href, get: createRemoteJWKSet(url, { timeoutDuration: 3000 }) };
  }
  return cachedKeys.get;
}

export async function verifyMcpOAuthToken(token: string, keys?: JWTVerifyGetKey) {
  const config = mcpOAuthConfig();
  if (!config || token.length > 8192) return null;
  try {
    const { payload } = await jwtVerify(token, keys ?? remoteKeys(config.jwks), {
      issuer: config.issuer,
      audience: config.resource,
      typ: "at+jwt",
      algorithms: ["RS256", "ES256", "EdDSA"],
      requiredClaims: ["exp", "sub", "client_id", "scope"],
    });
    const matchesClient =
      typeof payload.client_id === "string" && config.clients.has(payload.client_id);
    const scopes = typeof payload.scope === "string" ? payload.scope.split(/\s+/) : [];
    if (payload.sub !== config.userId || !matchesClient || !scopes.includes(mcpProjectScope))
      return null;
    return { tenantId: config.userId, userId: config.userId, chat: scopes.includes(mcpChatScope) };
  } catch {
    return null;
  }
}
