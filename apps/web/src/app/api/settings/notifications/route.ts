import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { getChatRunStore } from "@/lib/chat-runs";
import { shapeNotificationActivity } from "@/lib/notifications";
import { NextResponse } from "next/server";

/**
 * Settings → Notifications: the recent-activity record.
 *
 * Serves the caller's own journaled finished runs (newest first),
 * shaped by lib/notifications. The notification *preference* itself
 * lives in the account profile (/api/user/profile), alongside the
 * Settings → Preferences fields. When the deployment does not
 * configure a run journal, activity is null and the UI says run
 * history is not recorded — it never invents entries.
 */
export async function GET(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const unauthenticated = authorize(identity, mode, request);
  if (unauthenticated) return unauthenticated;

  const store = getChatRunStore();
  const activity = store
    ? shapeNotificationActivity(store.recentFinishedRuns(identity.tenantId, identity.userId, 20))
    : null;
  return NextResponse.json(
    { activity },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}
