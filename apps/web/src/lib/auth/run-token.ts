import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Run tokens (paul, 2026-12-08): the platform-level authorization
 * for the Langdock execution bridge. Orba mints one token per
 * agent run, bound to the requesting user and their conversation;
 * the agent presents it with every Orba execution-tool call made
 * through the platform MCP connection, and Orba executes as that
 * user in that conversation's workspace — never as the connection
 * owner. Tokens are HMAC-signed with the MCP token secret, expire
 * after two hours, and are worthless outside their conversation.
 */

const PREFIX = "orba_run_";

export interface RunTokenScope {
  tenantId: string;
  userId: string;
  conversationId: string;
  runId: string;
  /** The Orba profile that minted the token (light/pro/max/...). */
  profile?: string;
  /**
   * True for tokens minted for a DELEGATED run (agent-to-agent
   * orchestration, paul 2026-12-09). A delegated token authorizes
   * workspace execution like any run token, but it can never
   * authorize a further delegation: delegation depth is one.
   */
  delegated?: boolean;
}

function signingKey(): string | null {
  const secret = (process.env.ORBA_MCP_TOKEN_SECRET ?? process.env.ORBA_SESSION_SECRET)?.trim();
  return secret && secret.length >= 32
    ? createHmac("sha256", secret).update("orba-run-token-v1").digest("hex")
    : null;
}

export function createRunToken(scope: RunTokenScope, ttlSeconds = 7200): string | null {
  const key = signingKey();
  if (!key) return null;
  const body = {
    t: scope.tenantId,
    u: scope.userId,
    c: scope.conversationId,
    r: scope.runId,
    ...(scope.profile ? { p: scope.profile } : {}),
    ...(scope.delegated ? { d: 1 } : {}),
    e: Math.floor(Date.now() / 1000) + ttlSeconds,
  };
  const encoded = Buffer.from(JSON.stringify(body)).toString("base64url");
  const signature = createHmac("sha256", key).update(encoded).digest("base64url");
  return `${PREFIX}${encoded}.${signature}`;
}

export function verifyRunToken(token: unknown): (RunTokenScope & { expiresAt: number }) | null {
  if (typeof token !== "string" || !token.startsWith(PREFIX) || token.length > 4096) return null;
  const key = signingKey();
  if (!key) return null;
  const rest = token.slice(PREFIX.length);
  const dot = rest.lastIndexOf(".");
  if (dot <= 0) return null;
  const encoded = rest.slice(0, dot);
  const presented = Buffer.from(rest.slice(dot + 1), "base64url");
  const expected = createHmac("sha256", key).update(encoded).digest();
  if (expected.length !== presented.length || !timingSafeEqual(expected, presented)) return null;
  let body: { t?: unknown; u?: unknown; c?: unknown; r?: unknown; p?: unknown; d?: unknown; e?: unknown };
  try {
    body = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as typeof body;
  } catch {
    return null;
  }
  if (
    typeof body.t !== "string" || typeof body.u !== "string" ||
    typeof body.c !== "string" || typeof body.r !== "string" ||
    typeof body.e !== "number" || body.e * 1000 <= Date.now()
  ) return null;
  return {
    tenantId: body.t,
    userId: body.u,
    conversationId: body.c,
    runId: body.r,
    ...(typeof body.p === "string" ? { profile: body.p } : {}),
    delegated: body.d === 1,
    expiresAt: body.e,
  };
}
