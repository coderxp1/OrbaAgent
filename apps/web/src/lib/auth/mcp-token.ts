import { createHmac } from "node:crypto";
import { signSessionToken, verifySessionToken } from "./session";

const prefix = "orba_mcp_";

function signingKey() {
  const secret = (process.env.ORBA_MCP_TOKEN_SECRET ?? process.env.ORBA_SESSION_SECRET)?.trim();
  return secret && secret.length >= 32
    ? createHmac("sha256", secret).update("orba-mcp-read-only-v1").digest("hex")
    : null;
}

export function createMcpToken(scope: { tenantId: string; userId: string }) {
  const key = signingKey();
  if (!key) return null;
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  return {
    token: prefix + signSessionToken(key, { ...scope, expiresAt }),
    expiresAt: new Date(expiresAt * 1000).toISOString(),
  };
}

export function verifyMcpToken(credential: string) {
  const key = signingKey();
  if (!key || !credential.startsWith(prefix) || credential.length > 4096)
    return { status: "invalid" } as const;
  const session = verifySessionToken(key, credential.slice(prefix.length), 0);
  if (!session) return { status: "invalid" } as const;
  if (session.expiresAt * 1000 <= Date.now()) return { status: "expired" } as const;
  const { tenantId, userId } = session;
  return { status: "valid", scope: { tenantId, userId } } as const;
}
