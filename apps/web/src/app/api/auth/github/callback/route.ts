import { connectionUnavailable } from "@/lib/auth/connection-boundary";
import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { GITHUB_STATE_COOKIE, statesMatch } from "@/lib/auth/oauth-state";
import { cookies } from "next/headers";

export async function handleGitHubCallback(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const denied = authorize(identity, mode, request);
  if (denied) return denied;
  const { searchParams } = new URL(request.url);
  if (searchParams.has("error") || !searchParams.get("code")) {
    // Never interpolate OAuth/provider/client text into HTML or JavaScript.
    return Response.json(
      { success: false, error: "Invalid authorization response" },
      { status: 400 },
    );
  }
  const cookieStore = await cookies();
  if (!statesMatch(searchParams.get("state"), cookieStore.get(GITHUB_STATE_COOKIE)?.value)) {
    return Response.json({ success: false, error: "Invalid authorization state" }, { status: 400 });
  }
  // A matching state is not a principal-scoped credential vault. No exchange,
  // shared environment write, account registration or bearer-token cookie.
  return connectionUnavailable();
}
export const GET = handleGitHubCallback;
