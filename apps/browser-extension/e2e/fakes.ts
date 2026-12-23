/**
 * Device-side fakes for the e2e harness (workstream 05).
 *
 * These replace ONLY the browser surfaces that cannot exist in
 * Node — chrome.storage, the IndexedDB key store, and chrome.tabs
 * with its content scripts — at the exact interfaces production
 * wiring (service-worker.ts) injects:
 *
 *  - MemoryStorage   ↔ chrome.storage.session / .local, behind the
 *                      same KeyValueStorage shape the production
 *                      storageAdapter builds;
 *  - MemoryKeyStore  ↔ indexedDbDeviceKeyStore, behind the same
 *                      DeviceKeyStore interface; the DeviceKeyManager
 *                      above it (real WebCrypto Ed25519 generation,
 *                      signing, retirement) is the production class;
 *  - FakeTabsPort    ↔ chromeTabsPort, behind the same TabsPort
 *                      interface. Its sendToTab reproduces the REAL
 *                      content script's message protocol and response
 *                      shapes (src/content/content-script.ts):
 *                      orba.extractPage → {title, text, fields},
 *                      orba.describeField → {descriptor} | {error},
 *                      orba.fillField → {ok} | {ok:false, error} —
 *                      driven by a scripted page model (field
 *                      descriptors per selector), so the executor's
 *                      describe → classify → fill sequence runs
 *                      against the same contract it runs in Chrome.
 *
 * Everything above these seams — PairingManager, OrbaApiClient,
 * DeviceKeyManager, WorkerCore, ChannelClient, PollCommandTransport,
 * CommandReceiver, TabCommandExecutor, TabRegistry, page-safety —
 * is production code, unmodified.
 */

import type { DeviceKeyStore } from "../src/background/device-key";
import type { KeyValueStorage } from "../src/background/pairing";
import type { TabInfo, TabsPort } from "../src/background/tabs-port";
import type { FieldDescriptor } from "../src/content/page-safety";

export class MemoryStorage implements KeyValueStorage {
  private readonly values = new Map<string, unknown>();

  async get(key: string): Promise<unknown> {
    return this.values.get(key);
  }

  async set(key: string, value: unknown): Promise<void> {
    this.values.set(key, value);
  }

  async remove(key: string): Promise<void> {
    this.values.delete(key);
  }

  /** Test-side inspection (mirrors the storage-map reads in pairing.test.ts). */
  has(key: string): boolean {
    return this.values.has(key);
  }
}

export class MemoryKeyStore implements DeviceKeyStore {
  private pair: CryptoKeyPair | null = null;

  async load(): Promise<CryptoKeyPair | null> {
    return this.pair;
  }

  async save(pair: CryptoKeyPair): Promise<void> {
    this.pair = pair;
  }

  async clear(): Promise<void> {
    this.pair = null;
  }
}

export interface FakeTab {
  tabId: number;
  origin: string;
  title: string;
  /** selector → descriptor the content script would report. */
  fields: Map<string, FieldDescriptor>;
  /** Value the content script's extractPage would return. */
  extract: { title: string; text: string; fields: unknown[] };
  /** Optional gate: extractPage waits for it before answering. */
  extractGate?: () => Promise<void>;
  /** Called when an extract starts (lets a test observe in-flight work). */
  onExtractStart?: () => void;
  /** Every message sendToTab delivered to this tab, in order. */
  messages: Array<Record<string, unknown>>;
  /** Every fill the content script performed, in order. */
  fills: Array<{ selector: string; value: string }>;
}

export class FakeTabsPort implements TabsPort {
  private readonly tabs = new Map<number, FakeTab>();

  addTab(tab: FakeTab): void {
    this.tabs.set(tab.tabId, tab);
  }

  tab(tabId: number): FakeTab {
    const tab = this.tabs.get(tabId);
    if (!tab) throw new Error(`no fake tab ${tabId}`);
    return tab;
  }

  async listOpenTabs(): Promise<TabInfo[]> {
    return [...this.tabs.values()].map((tab) => ({
      tabId: tab.tabId,
      origin: tab.origin,
      title: tab.title,
    }));
  }

  async getTab(tabId: number): Promise<TabInfo | null> {
    const tab = this.tabs.get(tabId);
    return tab ? { tabId: tab.tabId, origin: tab.origin, title: tab.title } : null;
  }

  async sendToTab(tabId: number, message: Record<string, unknown>): Promise<unknown> {
    const tab = this.tabs.get(tabId);
    if (!tab) throw new Error("tab-unreachable");
    tab.messages.push(message);
    switch (message.type) {
      case "orba.extractPage": {
        tab.onExtractStart?.();
        if (tab.extractGate) await tab.extractGate();
        return tab.extract;
      }
      case "orba.describeField": {
        const descriptor = tab.fields.get(message.selector as string);
        return descriptor ? { descriptor } : { error: "element-not-found" };
      }
      case "orba.fillField": {
        tab.fills.push({
          selector: message.selector as string,
          value: message.value as string,
        });
        return { ok: true };
      }
      default:
        throw new Error(`unknown content-script message: ${String(message.type)}`);
    }
  }
}
