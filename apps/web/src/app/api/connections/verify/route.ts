import { connectionUnavailable } from "@/lib/auth/connection-boundary";
import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";

export async function POST(req: Request) {
  const { identity, mode } = await resolveRequestIdentity(req);
  const denied = authorize(identity, mode, req);
  if (denied) return denied;
  // Account identity is not proof of repository read/write permission. Never use
  // server-wide credentials or report ACTIVE for an unsupported verifier.
  return connectionUnavailable();
}
