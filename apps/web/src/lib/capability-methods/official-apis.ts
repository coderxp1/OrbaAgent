import type { MethodCandidate, MethodSource, RouteRequest } from "./method-source";

/**
 * Rung 3 — official APIs (design §1.3): the hard-coded
 * integrations, behind this registry so a new API integration
 * registers candidates instead of being special-cased in the
 * router.
 *
 * The registry is intentionally EMPTY in this slice. The
 * integrations that exist today (Langdock Agent API, HeyGen) are
 * reached through the MCP hub and enumerate at rung 2; nothing
 * may be synthesized here from model text or from a static list.
 * Registering a real API integration means adding its candidate
 * factory here, with its own authorization surface — a separate,
 * reviewed change.
 */
export const officialApiMethodRegistry: readonly MethodCandidate[] = [];

export class OfficialApiMethodSource implements MethodSource {
  readonly rung = 3 as const;

  async enumerate(_req: RouteRequest): Promise<MethodCandidate[]> {
    return [...officialApiMethodRegistry];
  }
}
