import { absoluteUrl } from "@/lib/auth/flows";

export function GET() {
  return new Response(null, {
    status: 303,
    headers: { "Cache-Control": "no-store", Location: absoluteUrl("/pricing#billing") },
  });
}
