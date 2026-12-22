/**
 * Tabs port — the executor's and panel's only view of the browser's
 * tabs (design §5).
 *
 * Everything chrome.tabs / chrome.tabs.sendMessage can do is hidden
 * behind this interface so the executor and the worker core are
 * testable against fake tabs, and so the dialect isolation of
 * browser-api.ts extends to tab access: the real implementation
 * lives in service-worker.ts, the fakes live in tests.
 *
 * Metadata only: a TabInfo carries identity and origin, never page
 * content. Page interaction happens exclusively through sendToTab
 * messages to the content script, and only for tabs the registry
 * has authorized.
 */

export interface TabInfo {
  tabId: number;
  origin: string;
  title?: string;
}

export interface TabsPort {
  /** All open tabs, metadata only (the panel's grant candidates). */
  listOpenTabs(): Promise<TabInfo[]>;
  /** One tab's current metadata, or null when it no longer exists. */
  getTab(tabId: number): Promise<TabInfo | null>;
  /**
   * Deliver a message to the tab's content script and return its
   * response. Rejects when the tab or its content script is
   * unreachable.
   */
  sendToTab(tabId: number, message: Record<string, unknown>): Promise<unknown>;
}
