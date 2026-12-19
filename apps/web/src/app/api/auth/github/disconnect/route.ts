import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";

export async function POST(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const denied = authorize(identity, mode, request);
  if (denied) return denied;
  const response = Response.json(
    {
      success: false,
      status: "CREDENTIAL_STORE_UNAVAILABLE",
      legacyCookieCleared: true,
      remoteRevocationPerformed: false,
      error:
        "Only the legacy browser cookie was cleared; server credential storage and provider revocation are unavailable.",
    },
    { status: 503, headers: { "Cache-Control": "no-store" } },
  );
  // Only clear this browser's obsolete cookie. Do not claim remote revocation
  // or change another caller's global credential/connection record.
  response.headers.append(
    "Set-Cookie",
    `orba_github_token=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax${process.env.NODE_ENV === "production" ? "; Secure" : ""}`,
  );
  return response;
}
export async function GET(_request: Request) {
  // No state-changing GET and no caller-controlled external redirect.
  return Response.json({ error: "Use POST" }, { status: 405, headers: { Allow: "POST" } });
}
