import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { chatPluginGrants } from "@/lib/chat-plugins";

export async function GET(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const denied = authorize(identity, mode, request);
  if (denied) return denied;
  const headers = { "Cache-Control": "no-store" };
  try {
    const { apps, servers } = await chatPluginGrants(identity, "plugin-catalog");
    return Response.json(
      {
        plugins: [
          ...apps.map(({ id, name, app }) => ({ id, name, app })),
          ...servers.map(({ id, name }) => ({ id, name })),
        ],
      },
      { headers },
    );
  } catch {
    return Response.json(
      { error: "Could not verify connected plugins." },
      { status: 503, headers },
    );
  }
}
