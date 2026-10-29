import type { IntegrationName, IntegrationStatus } from "@orbaagent/shared";
// A catalog is not a connected account. No process-global credential can establish
// a user's connection. Re-enable mutation/verification only with the scoped vault.
const catalog: [IntegrationName, string][] = [
  ["github", "GitHub"],
  ["slack", "Slack"],
  ["notion", "Notion"],
  ["email", "Email"],
  ["gmail", "Gmail"],
  ["jira", "Jira"],
  ["atlassian", "Atlassian"],
  ["linear", "Linear"],
  ["google_calendar", "Google Calendar"],
  ["teams", "Microsoft Teams"],
  ["outlook", "Outlook"],
  ["salesforce", "Salesforce"],
  ["asana", "Asana"],
  ["box", "Box"],
  ["google_drive", "Google Drive"],
  ["sharepoint", "SharePoint & OneDrive"],
  ["google_workspace", "Google Workspace"],
  ["microsoft_365", "Microsoft 365"],
  ["vercel", "Vercel"],
  ["cloudflare", "Cloudflare"],
  ["supabase", "Supabase"],
];
export function disconnectedCatalog(): IntegrationStatus[] {
  return catalog.map(([name, displayName]) => ({ name, displayName, connected: false }));
}
export function connectionUnavailable(): Response {
  return Response.json(
    {
      success: false,
      status: "CREDENTIAL_STORE_UNAVAILABLE",
      error:
        "Principal-scoped credential storage and verification are not integrated. No credential was stored, verified or changed.",
    },
    { status: 503, headers: { "Cache-Control": "no-store" } },
  );
}
