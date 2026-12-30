import type { LaunchSessionSnapshot } from "./types.js";

const DB_NAME = "pylon-launchpad-native";
const DB_VERSION = 1;
const STORE_NAME = "sessions";
const LATEST_KEY = "latest";

const FORBIDDEN_SECRET_KEYS = new Set([
  "spendsecret",
  "mastersecret",
  "walletcredentials",
  "secret",
  "privatekey",
  "mnemonic",
]);

const memoryStore = new Map<string, LaunchSessionSnapshot>();

/**
 * Recursively inspect a value before persistence and throw immediately if any
 * forbidden secret key is detected. Skips binary typed arrays safely.
 */
export function assertNoSecretFields(value: unknown, path: string = "$"): void {
  if (value === null || typeof value !== "object") {
    return;
  }
  if (
    value instanceof Uint8Array ||
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value) ||
    value instanceof Date
  ) {
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoSecretFields(value[i], `${path}[${i}]`);
    }
    return;
  }
  const rec = value as Record<string, unknown>;
  for (const [key, entry] of Object.entries(rec)) {
    if (FORBIDDEN_SECRET_KEYS.has(key.toLowerCase())) {
      throw new Error(
        `Refusing to persist forbidden secret field "${key}" at ${path}.${key}`,
      );
    }
    assertNoSecretFields(entry, `${path}.${key}`);
  }
}

function cloneSnapshot(snapshot: LaunchSessionSnapshot): LaunchSessionSnapshot {
  return {
    ...snapshot,
    ...(snapshot.collectionManifestBytes
      ? { collectionManifestBytes: new Uint8Array(snapshot.collectionManifestBytes) }
      : {}),
    ...(snapshot.collectionImageBytes
      ? { collectionImageBytes: new Uint8Array(snapshot.collectionImageBytes) }
      : {}),
    editions: snapshot.editions.map((e) => ({
      ...e,
      manifestBytes: new Uint8Array(e.manifestBytes),
      imageBytes: new Uint8Array(e.imageBytes),
    })),
    steps: snapshot.steps.map((s) => ({
      ...s,
      ...(s.serials ? { serials: [...s.serials] } : {}),
      ...(s.metadataHashes ? { metadataHashes: [...s.metadataHashes] } : {}),
    })),
    receipts: snapshot.receipts.map((r) => ({
      ...r,
      metadataHashes: [...r.metadataHashes],
    })),
    publishQueue: snapshot.publishQueue.map((p) => ({ ...p })),
  };
}

function hasIndexedDb(): boolean {
  return typeof globalThis.indexedDB !== "undefined" && globalThis.indexedDB !== null;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = globalThis.indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("Failed to open IndexedDB"));
  });
}

export async function saveLaunchSession(
  snapshot: LaunchSessionSnapshot,
): Promise<void> {
  assertNoSecretFields(snapshot);
  const now = new Date().toISOString();
  const normalized: LaunchSessionSnapshot = {
    ...cloneSnapshot(snapshot),
    updatedAt: snapshot.updatedAt || now,
    savedAt: snapshot.savedAt || now,
  };
  const latestRecord: LaunchSessionSnapshot = {
    ...cloneSnapshot(normalized),
    id: LATEST_KEY,
  };

  if (!hasIndexedDb()) {
    memoryStore.set(normalized.id, normalized);
    memoryStore.set(LATEST_KEY, latestRecord);
    return;
  }

  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      store.put(normalized);
      store.put(latestRecord);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("Failed to save session"));
      tx.onabort = () => reject(tx.error ?? new Error("Session save aborted"));
    });
  } finally {
    db.close();
  }
}

export async function loadLatestLaunchSession(): Promise<LaunchSessionSnapshot | null> {
  if (!hasIndexedDb()) {
    const found = memoryStore.get(LATEST_KEY);
    return found ? cloneSnapshot(found) : null;
  }

  const db = await openDb();
  try {
    return await new Promise<LaunchSessionSnapshot | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(LATEST_KEY);
      req.onsuccess = () => {
        const result = req.result as LaunchSessionSnapshot | undefined;
        resolve(result ? cloneSnapshot(result) : null);
      };
      req.onerror = () => reject(req.error ?? new Error("Failed to load session"));
    });
  } finally {
    db.close();
  }
}

export async function clearLaunchSession(): Promise<void> {
  if (!hasIndexedDb()) {
    memoryStore.clear();
    return;
  }

  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("Failed to clear sessions"));
    });
  } finally {
    db.close();
  }
}

export async function listSavedSessions(): Promise<LaunchSessionSnapshot[]> {
  if (!hasIndexedDb()) {
    return [...memoryStore.entries()]
      .filter(([key]) => key !== LATEST_KEY)
      .map(([, value]) => cloneSnapshot(value));
  }

  const db = await openDb();
  try {
    return await new Promise<LaunchSessionSnapshot[]>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => {
        const all = (req.result as LaunchSessionSnapshot[] | undefined) ?? [];
        resolve(all.filter((item) => item.id !== LATEST_KEY).map(cloneSnapshot));
      };
      req.onerror = () => reject(req.error ?? new Error("Failed to list sessions"));
    });
  } finally {
    db.close();
  }
}

export function resetInMemorySessionStoreForTests(): void {
  memoryStore.clear();
}
