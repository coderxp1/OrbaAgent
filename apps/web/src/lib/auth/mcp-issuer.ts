import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { constants, closeSync, openSync } from "node:fs";
import { isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mcpChatScope, mcpProjectScope } from "./mcp-oauth";

const validId = /^[A-Za-z0-9._-]{1,100}$/;
const verifierPattern = /^[A-Za-z0-9._~-]{43,128}$/;
const challengePattern = /^[A-Za-z0-9_-]{43}$/;
export const issuerAccessPrefix = "orba_oauth_access_";
const lifetime = 300;
const refreshLifetime = 30 * 24 * 60 * 60;
const scopesSupported = [mcpProjectScope, mcpChatScope];

type Client = { name: string; redirectUris: string[] };
type Authorization = {
  clientId: string;
  clientName: string;
  redirectUri: string;
  state: string;
  challenge: string;
  scope: string;
};
type StoredGrant = {
  grant_id: string;
  owner_id: string;
  client_id: string;
  scope: string;
  redirect_uri: string;
  challenge: string;
  expires_at: number;
};

function validRedirect(value: string) {
  try {
    const url = new URL(value);
    const loopback = url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname);
    return (url.protocol === "https:" || loopback) && !url.username && !url.password && !url.hash;
  } catch {
    return false;
  }
}

export function stagingIssuer() {
  const owner = process.env.ORBA_PRIVATE_STAGE_USER_ID;
  const dbFile = process.env.ORBA_MCP_ISSUER_DB_FILE;
  const issuer = process.env.ORBA_MCP_ISSUER_ORIGIN;
  if (!owner || !dbFile || !isAbsolute(dbFile) || !issuer) return null;
  try {
    const origin = new URL(issuer);
    if (origin.protocol !== "https:" || origin.origin !== issuer) return null;
    const parsed = JSON.parse(process.env.ORBA_MCP_ISSUER_CLIENTS ?? "{}") as Record<
      string,
      Client
    >;
    const clients = new Map(
      Object.entries(parsed).filter(
        ([id, client]) =>
          validId.test(id) &&
          typeof client?.name === "string" &&
          client.name.length > 0 &&
          client.name.length <= 80 &&
          Array.isArray(client.redirectUris) &&
          client.redirectUris.length > 0 &&
          client.redirectUris.every(validRedirect),
      ),
    );
    if (!clients.size) return null;
    return {
      owner,
      dbFile,
      issuer,
      resource: `${issuer}/api/mcp`,
      clients,
      metadataUrl: `${issuer}/.well-known/oauth-protected-resource/api/mcp`,
    };
  } catch {
    return null;
  }
}
type Issuer = NonNullable<ReturnType<typeof stagingIssuer>>;

export function readAuthorization(params: URLSearchParams, config: Issuer): Authorization | null {
  const allowed = new Set([
    "client_id",
    "redirect_uri",
    "response_type",
    "state",
    "code_challenge",
    "code_challenge_method",
    "resource",
    "scope",
  ]);
  if ([...params.keys()].some((key) => !allowed.has(key) || params.getAll(key).length !== 1))
    return null;
  const clientId = params.get("client_id") ?? "";
  const client = config.clients.get(clientId);
  const redirectUri = params.get("redirect_uri") ?? "";
  const state = params.get("state") ?? "";
  const challenge = params.get("code_challenge") ?? "";
  const scopes = [...new Set((params.get("scope") || mcpProjectScope).split(" "))];
  if (
    !client ||
    !client.redirectUris.includes(redirectUri) ||
    !/^[!-~]{1,256}$/.test(state) ||
    !challengePattern.test(challenge) ||
    params.get("code_challenge_method") !== "S256" ||
    params.get("response_type") !== "code" ||
    params.get("resource") !== config.resource ||
    !scopes.includes(mcpProjectScope) ||
    scopes.some((s) => !scopesSupported.includes(s))
  )
    return null;
  return {
    clientId,
    clientName: client.name,
    redirectUri,
    state,
    challenge,
    scope: scopes.join(" "),
  };
}

function withDb<T>(config: Issuer, run: (db: DatabaseSync) => T): T {
  closeSync(
    openSync(
      config.dbFile,
      constants.O_CREAT | constants.O_RDWR | (constants.O_NOFOLLOW ?? 0),
      0o600,
    ),
  );
  const db = new DatabaseSync(config.dbFile);
  try {
    db.exec(`PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS mcp_issuer_tokens (
        digest TEXT PRIMARY KEY, kind TEXT NOT NULL, grant_id TEXT NOT NULL,
        owner_id TEXT NOT NULL, client_id TEXT NOT NULL, scope TEXT NOT NULL,
        redirect_uri TEXT NOT NULL, challenge TEXT NOT NULL, expires_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS mcp_issuer_grant ON mcp_issuer_tokens (owner_id, grant_id);`);
    return run(db);
  } finally {
    db.close();
  }
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const random = () => randomBytes(32).toString("base64url");
const now = () => Math.floor(Date.now() / 1000);
function save(db: DatabaseSync, token: string, kind: string, grant: StoredGrant, expires: number) {
  db.prepare("INSERT INTO mcp_issuer_tokens VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    digest(token),
    kind,
    grant.grant_id,
    grant.owner_id,
    grant.client_id,
    grant.scope,
    grant.redirect_uri,
    grant.challenge,
    expires,
  );
}

export function issueAuthorization(config: Issuer, owner: string, authorization: Authorization) {
  if (config.owner !== owner) return null;
  return withDb(config, (db) => {
    db.prepare("DELETE FROM mcp_issuer_tokens WHERE expires_at <= ?").run(now());
    const code = random();
    save(
      db,
      code,
      "code",
      {
        grant_id: random(),
        owner_id: owner,
        client_id: authorization.clientId,
        scope: authorization.scope,
        redirect_uri: authorization.redirectUri,
        challenge: authorization.challenge,
        expires_at: now() + 120,
      },
      now() + 120,
    );
    return code;
  });
}

export function exchangeIssuerToken(config: Issuer, form: URLSearchParams) {
  const clientId = form.get("client_id") ?? "";
  const type = form.get("grant_type");
  const isCode = type === "authorization_code";
  const token = form.get(isCode ? "code" : "refresh_token") ?? "";
  if (
    !config.clients.has(clientId) ||
    (!isCode && type !== "refresh_token") ||
    !/^[A-Za-z0-9_-]{43}$/.test(token) ||
    form.get("resource") !== config.resource
  )
    return null;
  return withDb(config, (db) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const grant = db
        .prepare("SELECT * FROM mcp_issuer_tokens WHERE digest=? AND kind=? AND expires_at > ?")
        .get(digest(token), isCode ? "code" : "refresh", now()) as StoredGrant | undefined;
      if (!grant || grant.client_id !== clientId || grant.owner_id !== config.owner) return null;
      if (isCode) {
        const verifier = form.get("code_verifier") ?? "";
        if (!verifierPattern.test(verifier) || form.get("redirect_uri") !== grant.redirect_uri)
          return null;
        const candidate = createHash("sha256").update(verifier).digest("base64url");
        if (
          !challengePattern.test(grant.challenge) ||
          !timingSafeEqual(Buffer.from(candidate), Buffer.from(grant.challenge))
        )
          return null;
      }
      const scope = form.get("scope");
      if (scope && scope !== grant.scope) return null;
      db.prepare("DELETE FROM mcp_issuer_tokens WHERE digest=? OR expires_at <= ?").run(
        digest(token),
        now(),
      );
      const accessToken = issuerAccessPrefix + random();
      const refreshToken = random();
      save(db, accessToken, "access", grant, now() + lifetime);
      save(db, refreshToken, "refresh", grant, now() + refreshLifetime);
      db.exec("COMMIT");
      return {
        access_token: accessToken,
        refresh_token: refreshToken,
        expires_in: lifetime,
        token_type: "Bearer",
        scope: grant.scope,
      };
    } finally {
      if (db.isTransaction) db.exec("ROLLBACK");
    }
  });
}

export function stagingIssuerOwner(token: string) {
  const config = stagingIssuer();
  if (!config || !/^orba_oauth_access_[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const grant = withDb(
    config,
    (db) =>
      db
        .prepare(
          "SELECT * FROM mcp_issuer_tokens WHERE digest=? AND kind='access' AND expires_at > ?",
        )
        .get(digest(token), now()) as StoredGrant | undefined,
  );
  if (!grant || grant.owner_id !== config.owner || !config.clients.has(grant.client_id))
    return null;
  return {
    tenantId: config.owner,
    userId: config.owner,
    chat: grant.scope.split(" ").includes(mcpChatScope),
  };
}

export function revokeIssuerToken(config: Issuer, clientId: string, token: string) {
  if (!config.clients.has(clientId) || !/^(?:orba_oauth_access_)?[A-Za-z0-9_-]{43}$/.test(token))
    return;
  withDb(config, (db) =>
    db
      .prepare(
        "DELETE FROM mcp_issuer_tokens WHERE grant_id = (SELECT grant_id FROM mcp_issuer_tokens WHERE digest=? AND client_id=? AND owner_id=? AND kind IN ('access','refresh'))",
      )
      .run(digest(token), clientId, config.owner),
  );
}

export const issuerScopes = scopesSupported;

export function issuerGrants(config: Issuer, owner: string) {
  if (owner !== config.owner) return [];
  const rows = withDb(
    config,
    (db) =>
      db
        .prepare(`
    SELECT DISTINCT grant_id, client_id, scope
    FROM mcp_issuer_tokens
    WHERE owner_id = ? AND kind = 'refresh' AND expires_at > ?
    ORDER BY client_id LIMIT 100
  `)
        .all(owner, now()) as { grant_id: string; client_id: string; scope: string }[],
  );
  return rows.map((row) => ({
    id: row.grant_id,
    client: config.clients.get(row.client_id)?.name ?? "Removed client",
    scope: row.scope,
  }));
}

export function revokeIssuerGrant(config: Issuer, owner: string, id: string) {
  if (owner !== config.owner || !challengePattern.test(id)) return;
  withDb(config, (db) =>
    db.prepare("DELETE FROM mcp_issuer_tokens WHERE owner_id = ? AND grant_id = ?").run(owner, id),
  );
}
