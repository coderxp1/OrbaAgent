import { connectionUnavailable } from "@/lib/auth/connection-boundary";
import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";

export async function GET(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const denied = authorize(identity, mode, request);
  if (denied) return denied;
  // Do not initiate a provider grant that cannot be stored for this principal.
  return connectionUnavailable();
}
