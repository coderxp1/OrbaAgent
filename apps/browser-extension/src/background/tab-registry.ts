/**
 * Authorized-tab registry (EXTENSION-DESIGN.md §5).
 *
 * Default-deny: the registry starts empty and a tab is visible to the
 * agent engine only after the user approves it, at one of three
 * granularities — this tab once, this tab for the session, or this
 * origin persistently. Tab-scoped grants are bound to the origin the
 * tab showed at approval time; navigation to a different origin drops
 * them, so a grant can never silently follow a tab across sites.
 *
 * Pure module (no chrome.* APIs): the service worker feeds it tab
 * lifecycle events, the executor consults it before every action.
 */

export type TabGrantScope = "once" | "session" | "origin";

export interface AuthorizedTab {
  tabId: number;
  origin: string;
  scope: TabGrantScope;
}

export class TabRegistry {
  /** tabId -> origin, single-use grants. */
  private onceTabs = new Map<number, string>();
  /** tabId -> origin, grants lasting until tab close / browser exit. */
  private sessionTabs = new Map<number, string>();
  /** Origins with a persistent grant (mirrors the server policy row). */
  private originGrants = new Set<string>();

  approve(tabId: number, origin: string, scope: TabGrantScope): void {
    if (scope === "once") this.onceTabs.set(tabId, origin);
    else if (scope === "session") this.sessionTabs.set(tabId, origin);
    else this.originGrants.add(origin);
  }

  revokeTab(tabId: number): void {
    this.onceTabs.delete(tabId);
    this.sessionTabs.delete(tabId);
  }

  revokeOrigin(origin: string): void {
    this.originGrants.delete(origin);
    for (const [tabId, granted] of this.sessionTabs) {
      if (granted === origin) this.sessionTabs.delete(tabId);
    }
    for (const [tabId, granted] of this.onceTabs) {
      if (granted === origin) this.onceTabs.delete(tabId);
    }
  }

  /** Browser exit / device disconnect: session and once grants die. */
  clearVolatile(): void {
    this.onceTabs.clear();
    this.sessionTabs.clear();
  }

  onTabClosed(tabId: number): void {
    this.revokeTab(tabId);
  }

  onTabNavigated(tabId: number, newOrigin: string): void {
    if (this.onceTabs.get(tabId) !== undefined && this.onceTabs.get(tabId) !== newOrigin)
      this.onceTabs.delete(tabId);
    if (this.sessionTabs.get(tabId) !== undefined && this.sessionTabs.get(tabId) !== newOrigin)
      this.sessionTabs.delete(tabId);
  }

  /**
   * Is this tab, showing this origin, authorized? Tab-scoped grants
   * require an exact origin match with the grant; origin grants match
   * any tab currently showing that origin.
   */
  isAuthorized(tabId: number, origin: string): boolean {
    if (this.onceTabs.get(tabId) === origin) return true;
    if (this.sessionTabs.get(tabId) === origin) return true;
    return this.originGrants.has(origin);
  }

  /**
   * Consume a single-use grant after the one command it covered.
   * Returns true when a once-grant was present (and is now gone).
   */
  consumeOnce(tabId: number, origin: string): boolean {
    if (this.onceTabs.get(tabId) !== origin) return false;
    this.onceTabs.delete(tabId);
    return true;
  }

  listAuthorized(): AuthorizedTab[] {
    const out: AuthorizedTab[] = [];
    for (const [tabId, origin] of this.onceTabs) out.push({ tabId, origin, scope: "once" });
    for (const [tabId, origin] of this.sessionTabs)
      out.push({ tabId, origin, scope: "session" });
    for (const origin of this.originGrants) out.push({ tabId: -1, origin, scope: "origin" });
    return out;
  }
}
