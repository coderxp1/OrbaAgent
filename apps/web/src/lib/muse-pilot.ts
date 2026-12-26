import { createHash } from "node:crypto";
import { constants, closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createMuseRunGateway, metaResponses } from "@orbaagent/model-gateway";
import { getConversationStore } from "./conversations";

type Identity = { authenticated: boolean; tenantId: string; userId: string };
export const MUSE_MODEL = "muse-spark-1.3";

// Never use ambient Meta credentials, a CLI session or client-supplied secrets.
function key() {
  const fd = openSync(
    join(homedir(), ".config", "orbaagent", "muse-api-key"),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.uid !== process.getuid?.() || (s.mode & 0o077) !== 0 || s.size > 4096)
      throw new Error("Unsafe Muse credential");
    const value = readFileSync(fd, "utf8").trim();
    if (!value || /\s/.test(value)) throw new Error("Missing Muse credential");
    return value;
  } finally {
    closeSync(fd);
  }
}

export function pilotSelected(identity: Identity, conversationId: string | null) {
  const env = process.env;
  return (
    env.ORBA_MUSE_PILOT === "true" &&
    identity.authenticated &&
    !!identity.tenantId &&
    identity.tenantId === env.ORBA_MUSE_TENANT &&
    !!identity.userId &&
    identity.userId === env.ORBA_MUSE_USER &&
    !!conversationId &&
    conversationId === env.ORBA_MUSE_CONVERSATION
  );
}

export function pilotGateway(
  identity: Identity,
  conversationId: string,
  agentRunId: string,
  signal: AbortSignal,
) {
  const { tenantId, userId } = identity;
  const scope = { tenantId, userId, conversationId, agentRunId };
  const entitled = () =>
    pilotSelected(identity, conversationId) &&
    process.env.ORBA_MUSE_API_APPROVED === "true" &&
    process.env.ORBA_IONOS_ONLY !== "true" &&
    !!getConversationStore()?.get({ tenantId, userId }, conversationId);
  if (!entitled()) throw new Error("Muse pilot unavailable");
  key();
  const safetyId = createHash("sha256")
    .update(JSON.stringify([tenantId, userId]))
    .digest("hex");
  return createMuseRunGateway({
    scope,
    modelId: MUSE_MODEL,
    signal,
    entitled,
    transport: (input, abort) => metaResponses(input, abort, key(), safetyId),
  });
}
