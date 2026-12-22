/**
 * Device key management (design §3.1, EXTENSION-AUTH-DECISION R3).
 *
 * On first use the service worker generates an Ed25519 keypair with
 * WebCrypto; the private key is non-extractable and never leaves the
 * device. The pair is persisted in IndexedDB — the only extension
 * storage that can hold CryptoKey objects (structured clone);
 * chrome.storage cannot. The public key travels in the finish URL
 * (raw 32 bytes, base64url, the server's validDevicePublicKey shape);
 * the private key only ever signs PoP canonical strings and channel
 * result envelopes through the injected-signer interface the
 * api-client already consumes.
 *
 * Retirement (design §3, revocation): a revoked device's keypair is
 * retired, never reused — `retire()` wipes the stored pair so the
 * next pairing generates a fresh one under a fresh deviceId.
 */

import type { DevicePopSigner } from "../shared/device-auth";

/** The surface the pairing manager depends on (fakeable in tests). */
export interface DeviceKeyProvider {
  publicKeyBase64url(): Promise<string>;
  sign: DevicePopSigner;
  retire(): Promise<void>;
}

export interface DeviceKeyStore {
  load(): Promise<CryptoKeyPair | null>;
  save(pair: CryptoKeyPair): Promise<void>;
  clear(): Promise<void>;
}

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export class DeviceKeyManager implements DeviceKeyProvider {
  private pair: CryptoKeyPair | null = null;
  private loading: Promise<CryptoKeyPair> | null = null;

  constructor(private readonly store: DeviceKeyStore) {}

  private ensurePair(): Promise<CryptoKeyPair> {
    if (this.pair) return Promise.resolve(this.pair);
    if (!this.loading) {
      this.loading = (async () => {
        try {
          const stored = await this.store.load();
          if (stored) {
            this.pair = stored;
            return stored;
          }
          const generated = (await crypto.subtle.generateKey("Ed25519", false, [
            "sign",
            "verify",
          ])) as CryptoKeyPair;
          await this.store.save(generated);
          this.pair = generated;
          return generated;
        } finally {
          this.loading = null;
        }
      })();
    }
    return this.loading;
  }

  async publicKeyBase64url(): Promise<string> {
    const pair = await this.ensurePair();
    const raw = await crypto.subtle.exportKey("raw", pair.publicKey);
    return base64url(new Uint8Array(raw));
  }

  readonly sign: DevicePopSigner = async (canonical: string) => {
    const pair = await this.ensurePair();
    const signature = await crypto.subtle.sign(
      "Ed25519",
      pair.privateKey,
      new TextEncoder().encode(canonical),
    );
    return base64url(new Uint8Array(signature));
  };

  async retire(): Promise<void> {
    this.pair = null;
    this.loading = null;
    await this.store.clear();
  }
}

// --- IndexedDB-backed store ---------------------------------------------

const DB_NAME = "orba-extension";
const STORE_NAME = "device-keys";
const RECORD_ID = "device-keypair";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE_NAME);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function inStore<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => Promise<T>,
): Promise<T> {
  const db = await openDb();
  try {
    const tx = db.transaction(STORE_NAME, mode);
    const result = await run(tx.objectStore(STORE_NAME));
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    return result;
  } finally {
    db.close();
  }
}

export const indexedDbDeviceKeyStore: DeviceKeyStore = {
  async load() {
    const pair = await inStore("readonly", (store) =>
      idbRequest(store.get(RECORD_ID) as IDBRequest<CryptoKeyPair | undefined>),
    );
    return pair ?? null;
  },
  async save(pair) {
    await inStore("readwrite", async (store) => {
      await idbRequest(store.put(pair, RECORD_ID));
    });
  },
  async clear() {
    await inStore("readwrite", async (store) => {
      await idbRequest(store.delete(RECORD_ID));
    });
  },
};
