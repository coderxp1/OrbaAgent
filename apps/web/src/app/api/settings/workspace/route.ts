import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { getChatRunStore } from "@/lib/chat-runs";
import { getConversationStore } from "@/lib/conversations";
import { countDelegations } from "@/lib/delegation-store";
import {
  readStoredProfileBits,
  shapeWorkspaceOverview,
  type WorkspaceUsage,
} from "@/lib/workspace-overview";
import { NextResponse } from "next/server";

/**
 * Settings → Workspace (General / People / Analytics).
 *
 * Serves only real, owner-scoped data: the caller's own workspace
 * identity and member record, plus usage counted from the
 * platform's journals for exactly this tenant + user. A store the
 * deployment does not configure yields null for its metric — the
 * UI presents that honestly instead of a fabricated number.
 */
export async function GET(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const unauthenticated = authorize(identity, mode, request);
  if (unauthenticated) return unauthenticated;

  const scope = { tenantId: identity.tenantId, userId: identity.userId };
  const runStore = getChatRunStore();
  const conversationStore = getConversationStore();
  const usage: WorkspaceUsage = {
    conversations: conversationStore ? conversationStore.count(scope) : null,
    runs: runStore ? runStore.usageSummary(scope.tenantId, scope.userId) : null,
    delegations: countDelegations(scope),
  };
  const profile = await readStoredProfileBits(identity);
  return NextResponse.json(shapeWorkspaceOverview({ identity, profile, usage }), {
    headers: { "Cache-Control": "private, no-store" },
  });
}
