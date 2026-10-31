import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { type WebHubRuntime, getWebHubRuntime } from "@/lib/mcp-hub/runtime";
import { HubError, type HubPrincipal } from "@orbaagent/agent-runtime";

export const noStore = { "Cache-Control": "no-store" };
export async function withHub(
  request: Request,
  run: (runtime: WebHubRuntime, p: HubPrincipal) => Promise<Response>,
): Promise<Response> {
  try {
    const { identity, mode } = await resolveRequestIdentity(request);
    const denied = authorize(identity, mode, request);
    if (denied) {
      denied.headers.set("Cache-Control", "no-store");
      return denied;
    }
    if (!identity.authenticated)
      return Response.json({ code: "UNAUTHENTICATED" }, { status: 401, headers: noStore });
    const runtime = getWebHubRuntime();
    return await run(runtime, runtime.principal(identity.tenantId, identity.userId));
  } catch (error) {
    const code = error instanceof HubError ? error.code : "MCP_HUB_UNAVAILABLE";
    const status = /DENIED|ADMIN_REQUIRED|MISMATCH/.test(code)
      ? 403
      : /INVALID|TOO_LARGE/.test(code)
        ? 400
        : /DISABLED|CONFIGURATION|UNAVAILABLE/.test(code)
          ? 503
          : 409;
    return Response.json({ code }, { status, headers: noStore });
  }
}
export async function hubBody(request: Request): Promise<Record<string, unknown>> {
  if (!request.headers.get("content-type")?.startsWith("application/json"))
    throw new HubError("INVALID_CONTENT_TYPE");
  const reader = request.body?.getReader();
  if (!reader) throw new HubError("INVALID_JSON");
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 65536) {
        await reader.cancel();
        throw new HubError("BODY_TOO_LARGE");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || Array.isArray(value) || typeof value !== "object") throw new Error();
    return value;
  } catch {
    throw new HubError("INVALID_JSON");
  }
}
export function text(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 2048)
    throw new HubError("INVALID_FIELD");
  return value;
}
export function strings(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 1000) throw new HubError("INVALID_LIST");
  return value.map(text);
}
