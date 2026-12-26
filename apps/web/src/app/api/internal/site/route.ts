import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { internalOperator, preview } from "@/lib/muse-internal";
export async function GET(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  if (authorize(identity, mode, request) || !internalOperator(request, identity))
    return new Response(null, { status: 404 });
  try {
    const html = await preview(identity, new URL(request.url).searchParams.get("c") ?? "");
    return new Response(html, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "private, no-store",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy":
          "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
      },
    });
  } catch {
    return new Response(null, { status: 404 });
  }
}
