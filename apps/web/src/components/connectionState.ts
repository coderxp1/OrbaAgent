/**
 * Connection-state derivation for the chat page's "Apps & Connectors"
 * bar (WS10 sidebar sync).
 *
 * The bar's GitHub shortcut carries a connected dot and title derived
 * from the `/api/connections` response. That derivation lives here as
 * a pure function so it is unit-testable: the page component itself
 * only wires it to the fetch and to the refresh triggers (surface
 * close, and refetch-on-return for changes made outside this page —
 * see `refetchOnReturn.ts`).
 */

interface IntegrationEntry {
  name?: unknown;
  connected?: unknown;
}

/** True only when the response lists GitHub as connected. Any
 * malformed or partial response derives to false (not connected),
 * matching the page's previous inline derivation. */
export function githubConnectedFromConnectionsResponse(data: unknown): boolean {
  if (!data || typeof data !== "object") return false;
  const integrations = (data as { integrations?: unknown }).integrations;
  if (!Array.isArray(integrations)) return false;
  const github = (integrations as IntegrationEntry[]).find((entry) => entry?.name === "github");
  return github?.connected === true;
}
