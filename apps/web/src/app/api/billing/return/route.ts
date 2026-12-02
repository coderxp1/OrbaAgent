export function GET() {
  return new Response(
    "Return to Orba Desktop and select Check access. Orba verifies payment before restoring access.",
    {
      headers: {
        "Cache-Control": "no-store",
        "Content-Type": "text/plain; charset=utf-8",
      },
    },
  );
}
