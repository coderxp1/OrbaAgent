/**
 * MV3 service worker — entry point (design §1).
 *
 * Thin by design: it adapts chrome.* surfaces to the interfaces
 * WorkerCore consumes and registers the listeners. All logic —
 * pairing, token custody, panel protocol, the command channel —
 * lives in worker-core.ts, pairing.ts and channel-client.ts where
 * it is testable.
 *
 * The worker is the extension's only network egress point and the
 * only holder of the device token (chrome.storage.session). The
 * panel talks to this worker by message and never sees the token.
 */

import { OrbaApiClient } from "./api-client";
import { runtime, scriptingApi, storageLocal, storageSession, tabsApi } from "./browser-api";
import { DeviceKeyManager, indexedDbDeviceKeyStore } from "./device-key";
import type { KeyValueStorage } from "./pairing";
import type { TabInfo, TabsPort } from "./tabs-port";
import { WorkerCore } from "./worker-core";

const ORIGIN = "https://orbaagent.dev";

function storageAdapter(area: chrome.storage.StorageArea): KeyValueStorage {
  return {
    async get(key) {
      const stored = await area.get(key);
      return stored[key];
    },
    async set(key, value) {
      await area.set({ [key]: value });
    },
    async remove(key) {
      await area.remove(key);
    },
  };
}

function tabInfo(tab: chrome.tabs.Tab): TabInfo | null {
  if (typeof tab.id !== "number" || !tab.url) return null;
  try {
    return { tabId: tab.id, origin: new URL(tab.url).origin, title: tab.title };
  } catch {
    return null;
  }
}

/**
 * The real tabs port. Content-script delivery injects the script
 * on demand (design §2: never registered for automatic injection,
 * and only ever sent to tabs the registry has authorized — the
 * executor checks before any sendToTab call).
 */
const chromeTabsPort: TabsPort = {
  async listOpenTabs() {
    const tabs = await tabsApi.query({});
    return tabs.map(tabInfo).filter((tab): tab is TabInfo => tab !== null);
  },
  async getTab(tabId) {
    const tab = await tabsApi.get(tabId).catch(() => null);
    return tab ? tabInfo(tab) : null;
  },
  async sendToTab(tabId, message) {
    try {
      return await tabsApi.sendMessage(tabId, message);
    } catch {
      await scriptingApi.executeScript({
        target: { tabId },
        files: ["dist/content/content-script.js"],
      });
      return await tabsApi.sendMessage(tabId, message);
    }
  },
};

const keys = new DeviceKeyManager(indexedDbDeviceKeyStore);

/**
 * Inbound command delivery is the poll transport (slice 6):
 * WorkerCore builds it from the pairing session's channel API —
 * the long-poll route the slice-5 server added — so no transport
 * is injected here. The upgrade handshake, receiver wiring and
 * signed result submission all run through the same api-client.
 */
const core = new WorkerCore(
  {
    createApi: (getTokens, sign) =>
      new OrbaApiClient(ORIGIN, { getTokens, signPop: sign }),
    keys,
    sessionStore: storageAdapter(storageSession),
    localStore: storageAdapter(storageLocal),
    openTab: async (url) => {
      await chrome.tabs.create({ url });
    },
    extensionId: chrome.runtime.id,
    origin: ORIGIN,
    extensionVersion: chrome.runtime.getManifest().version,
  },
  { tabsPort: chromeTabsPort },
);

// Tab lifecycle feeds the default-deny registry (design §5).
tabsApi.onRemoved.addListener((tabId) => {
  core.registry.onTabClosed(tabId);
});
tabsApi.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url) {
    try {
      core.registry.onTabNavigated(tabId, new URL(changeInfo.url).origin);
    } catch {
      core.registry.onTabNavigated(tabId, "null");
    }
  }
});

// Panel <-> worker messages. The panel never talks to the server
// directly; every request is mediated here, and responses are views
// from which the device token is absent by construction.
runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
  void core.handlePanelMessage(message).then((response) => {
    if (response !== undefined) sendResponse(response);
  });
  return true;
});

// Pairing hand-off (design §3.4a): the callback page on the Orba
// origin — the only origin in externally_connectable — delivers the
// one-time grant code. The code is useless without the verifier,
// which never leaves this worker.
runtime.onMessageExternal.addListener((message: unknown, _sender, sendResponse) => {
  void core.handleExternalMessage(message).then((response) => {
    if (response !== undefined) sendResponse(response);
  });
  return true;
});

export { core };
