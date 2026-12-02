import { redeemDesktopSession, validCode } from "@/lib/auth/desktop-handoff";
import { rejectUntrustedOrigin } from "@/lib/auth/flows";
import { emailIsVerified } from "@/lib/supabase/identity";
import { supabaseForRequest } from "@/lib/supabase/server";

export async function POST(request: Request) {
  const denied = rejectUntrustedOrigin(request);
  if (denied) return denied;
  try {
    const { code, verifier } = await request.json();
    if (!validCode(code) || !validCode(verifier)) return new Response(null, { status: 400 });
    const client = await supabaseForRequest();
    if (!client) return new Response(null, { status: 503 });
    const session = await redeemDesktopSession(code, verifier);
    if (!session) return new Response(null, { status: 401 });
    const { data, error } = await client.auth.setSession(session);
    if (error || !data.user || !emailIsVerified(data.user)) {
      await client.auth.signOut({ scope: "local" });
      return new Response(null, { status: 401 });
    }
    return Response.json({ success: true }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return new Response(null, { status: 503 });
  }
}
