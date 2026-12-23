import { chatApps } from "../connector-directory";
import { managedApps } from "../managed-apps";
import type { MethodCandidate, MethodSource, RouteRequest } from "./method-source";

/**
 * Rung 1 — native connectors (design §1.3): the Composio
 * managed-apps substrate. Enumeration is live state only: the
 * approved read operation for the target app, and the caller's
 * actual connected accounts. An app with an approved operation
 * but no active account enumerates as `not_connected` (a
 * connection card can fix it); an app the workspace cannot
 * connect at all enumerates as `unavailable`.
 *
 * The substrate is read-only by construction (the approved
 * operations are reads, gated again by the CONN-RW-CLASS
 * classification in managed-apps), so a non-read intent never
 * gets an available candidate here.
 */

type ManagedAppsService = NonNullable<ReturnType<typeof managedApps>>;

const KNOWN_APPS = Object.keys(chatApps);

/** Resolves the intent to a managed app id: the capability or
 *  tool may name the app directly, carry a `connector:`/`app:`
 *  prefix, or name the approved operation slug itself. */
function targetApp(req: RouteRequest, service: ManagedAppsService): string | null {
  for (const candidate of [req.intent.capability, req.intent.tool]) {
    if (!candidate) continue;
    if (service.approvedOperation(candidate)) return candidate;
    const prefixed = /^(?:connector|app):([a-z0-9_-]+)$/.exec(candidate);
    if (prefixed && service.approvedOperation(prefixed[1])) return prefixed[1];
    for (const app of KNOWN_APPS) {
      if (service.approvedOperation(app) === candidate) return app;
    }
  }
  return null;
}

export class ComposioManagedAppsMethodSource implements MethodSource {
  readonly rung = 1 as const;

  async enumerate(req: RouteRequest): Promise<MethodCandidate[]> {
    const service = managedApps();
    if (!service) return [];
    const app = targetApp(req, service);
    if (!app) return [];
    const operation = service.approvedOperation(app);
    if (!operation) return [];
    const label = chatApps[app as keyof typeof chatApps]?.name ?? app;
    const base = {
      rung: 1 as const,
      provider: "connector" as const,
      methodId: `connector:${app}:${operation.toLowerCase()}`,
      label: `${label} (${operation})`,
      tool: "read_connected_app",
      operation,
      reliability: 0.5,
    };
    if (req.intent.operationClass !== "read") {
      return [
        {
          ...base,
          status: "unavailable" as const,
          statusReason: "the connector substrate is read-only; this operation is not a read",
        },
      ];
    }
    const accounts = await service.accounts(req.identity);
    const account = accounts.find((entry) => entry.app === app);
    if (account) {
      return [{ ...base, status: "available" as const, connectionId: account.id }];
    }
    if (service.canConnect(req.identity, app)) {
      return [
        {
          ...base,
          status: "not_connected" as const,
          statusReason: "no active connection for this app",
        },
      ];
    }
    return [
      {
        ...base,
        status: "unavailable" as const,
        statusReason: "connecting this app is not configured for this workspace",
      },
    ];
  }
}
