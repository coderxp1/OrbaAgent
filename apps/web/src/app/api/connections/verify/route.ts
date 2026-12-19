import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { connectionUnavailable } from "@/lib/auth/connection-boundary";
import { isApp, managedApps } from "@/lib/managed-apps";
export async function POST(req: Request) {
  const { identity, mode } = await resolveRequestIdentity(req);
  const denied = authorize(identity, mode, req);
  if (denied) return denied;
  if (!identity.authenticated) return new Response(null, { status: 401 });
  const headers = { "Cache-Control": "no-store" };
  try {
    const service = managedApps();
    if (!service) return connectionUnavailable();
    const { provider } = await req.json();
    if (!isApp(provider))
      return Response.json({ success: false, message: "Unknown app." }, { status: 400, headers });
    await service.read(identity, provider, {}, true);
    return Response.json(
      {
        success: true,
        status: "AUTHORIZED",
        message: "The account is active and its read operation is available.",
      },
      { headers },
    );
  } catch {
    return Response.json(
      {
        success: false,
        status: "UNAVAILABLE",
        message: "Connect the account and check the provider permissions.",
      },
      { status: 409, headers },
    );
  }
}
