import type { ServerConfig } from "./config.js";
import { toDropSummary, type DropDbRow, type DropsStore } from "./drops-store.js";
import {
  LISTING_MAX_ASK_MICRONOID,
  MIN_LISTING_PRICE_MICRONOID,
  type DropSummary,
} from "@pylon-launchpad/shared";

const MAX_CATALOG_PAGES = 50;
const CATALOG_PAGE_LIMIT = 64;
const DEFAULT_RPC_READ_TIMEOUT_MS = 8_000;

interface JsonRpcResponse<T> {
  jsonrpc?: string;
  id?: string | number | null;
  result?: T;
  error?: { code?: number; message?: string };
}

interface CatalogCollectionItem {
  type?: string;
  collection_id?: string;
  creator?: string;
  maximum_items?: number | string;
  issued_items?: number | string;
  metadata_hash?: string;
}

interface CatalogListingItem {
  type?: string;
  collection_id?: string;
  serial?: number | string;
  seller?: string;
  ask_micronoid?: number | string;
  expiry_height?: number | string;
  metadata_hash?: string;
}

interface CatalogPage<T> {
  height?: number;
  items?: T[];
  next?: string | null;
}

export interface VerifiedReceiptResult {
  ok: true;
  txid: string;
  height: number | null;
}

export interface FailedReceiptResult {
  ok: false;
  error: string;
}

async function callPylonRpc<T>(
  config: ServerConfig,
  fetchImpl: typeof fetch,
  method: string,
  params: unknown[],
  timeoutMs = DEFAULT_RPC_READ_TIMEOUT_MS,
): Promise<{ ok: true; result: T } | { ok: false; error: string }> {
  if (!config.pylonRpcUrl || !config.pylonApiKey) {
    return { ok: false, error: "Pylon RPC is not configured on the server" };
  }

  let res: Response;
  try {
    res = await fetchImpl(config.pylonRpcUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.pylonApiKey}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params,
      }),
      signal: AbortSignal.timeout(Math.min(config.rpcTimeoutMs || timeoutMs, timeoutMs)),
    });
  } catch (err: unknown) {
    const isTimeout = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    return {
      ok: false,
      error: isTimeout ? "Pylon RPC request timed out" : "Failed to reach Pylon RPC upstream",
    };
  }

  if (!res.ok) {
    return { ok: false, error: `Pylon RPC returned HTTP ${res.status}` };
  }

  let parsed: JsonRpcResponse<T>;
  try {
    parsed = (await res.json()) as JsonRpcResponse<T>;
  } catch {
    return { ok: false, error: "Pylon RPC returned invalid JSON" };
  }

  if (parsed.error) {
    const msg =
      typeof parsed.error.message === "string" && parsed.error.message.trim()
        ? parsed.error.message.trim().slice(0, 200)
        : `RPC error ${parsed.error.code ?? "unknown"}`;
    return { ok: false, error: msg };
  }

  return { ok: true, result: parsed.result as T };
}

export async function fetchCurrentChainHeight(
  config: ServerConfig,
  fetchImpl: typeof fetch,
): Promise<number | null> {
  if (!config.pylonRpcUrl || !config.pylonApiKey) {
    return null;
  }
  const res = await callPylonRpc<{ height?: number | string } | number | null>(
    config,
    fetchImpl,
    "paranoid_getChainInfo",
    [],
    4_000,
  );
  if (!res.ok || res.result === null || res.result === undefined) {
    return null;
  }
  if (typeof res.result === "number" && Number.isSafeInteger(res.result) && res.result >= 0) {
    return res.result;
  }
  if (typeof res.result === "object" && "height" in res.result) {
    const parsed = Number(res.result.height);
    if (Number.isSafeInteger(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  return null;
}

export async function verifyConfirmedReceipt(
  config: ServerConfig,
  fetchImpl: typeof fetch,
  receiptHex: string,
): Promise<VerifiedReceiptResult | FailedReceiptResult> {
  const clean = receiptHex.trim().replace(/^0x/i, "").toLowerCase();
  if (!/^[0-9a-f]{2,}$/.test(clean) || clean.length % 2 !== 0) {
    return { ok: false, error: "receiptHex must be valid even-length hexadecimal" };
  }

  const rpc = await callPylonRpc<Record<string, unknown> | null>(
    config,
    fetchImpl,
    "paranoid_verifyReceipt",
    [clean],
    10_000,
  );
  if (!rpc.ok) {
    return { ok: false, error: rpc.error };
  }
  const res = rpc.result;
  if (!res || typeof res !== "object") {
    return { ok: false, error: "Receipt verification returned no result" };
  }

  const merkleValid = res.merkle_valid !== false;
  const canonical = res.canonical === true;
  const confirmed = res.confirmed === true;
  if (!merkleValid || !canonical || !confirmed) {
    const detail =
      typeof res.error === "string" && res.error.trim()
        ? res.error.trim().slice(0, 200)
        : "Receipt is not canonically confirmed on-chain";
    return { ok: false, error: detail };
  }

  const summary =
    res.authenticated_summary && typeof res.authenticated_summary === "object"
      ? (res.authenticated_summary as Record<string, unknown>)
      : null;

  const rawTxid =
    typeof summary?.txid === "string"
      ? summary.txid
      : typeof summary?.tx_hash === "string"
        ? summary.tx_hash
        : typeof res.txid === "string"
          ? res.txid
          : "";
  const txid = rawTxid.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(txid)) {
    return { ok: false, error: "Verified receipt did not include a valid 64-hex txid" };
  }

  const rawHeight = summary?.height ?? summary?.claimed_height ?? res.height;
  const heightNum = rawHeight !== undefined && rawHeight !== null ? Number(rawHeight) : NaN;
  const height = Number.isSafeInteger(heightNum) && heightNum >= 0 ? heightNum : null;

  return { ok: true, txid, height };
}

export interface SyncDropResult {
  drop: DropSummary;
  syncedCount: number;
  currentHeight: number | null;
  serverNow: string;
}

/**
 * Syncs ONLY the specified Launchpad-registered collection against Pylon's
 * `paranoid_getNativeCatalog("collections")` and `paranoid_getNativeCatalog("nft_listings")`.
 */
export async function syncDropFromChain(params: {
  store: DropsStore;
  config: ServerConfig;
  fetchImpl: typeof fetch;
  collectionId: string;
}): Promise<{ ok: true; data: SyncDropResult } | { ok: false; status: number; error: string }> {
  const { store, config, fetchImpl, collectionId } = params;
  const row = await store.getDropRow(collectionId);
  if (!row) {
    return { ok: false, status: 404, error: "Drop not found" };
  }

  if (!config.pylonRpcUrl || !config.pylonApiKey) {
    return { ok: false, status: 503, error: "Pylon RPC is not configured on the server" };
  }

  const currentHeight = await fetchCurrentChainHeight(config, fetchImpl);

  // 1. Scan collections catalog specifically for this registered collectionId.
  let matchedCollection: CatalogCollectionItem | null = null;
  let colCursor: string | null = null;
  for (let page = 0; page < MAX_CATALOG_PAGES; page += 1) {
    const rpc: { ok: true; result: CatalogPage<CatalogCollectionItem> } | { ok: false; error: string } =
      await callPylonRpc<CatalogPage<CatalogCollectionItem>>(
        config,
        fetchImpl,
        "paranoid_getNativeCatalog",
        ["collections", colCursor, CATALOG_PAGE_LIMIT],
      );
    if (!rpc.ok) {
      return { ok: false, status: 502, error: `Failed to query collections catalog: ${rpc.error}` };
    }
    const items = Array.isArray(rpc.result?.items) ? rpc.result.items : [];
    for (const item of items) {
      if (item.collection_id?.toLowerCase() === collectionId.toLowerCase()) {
        matchedCollection = item;
        break;
      }
    }
    if (matchedCollection || !rpc.result?.next) {
      break;
    }
    colCursor = rpc.result.next;
  }

  // 2. Scan active listings catalog, filtering ONLY for this collectionId.
  const activeListings = new Map<number, CatalogListingItem>();
  let listCursor: string | null = null;
  for (let page = 0; page < MAX_CATALOG_PAGES; page += 1) {
    const rpc: { ok: true; result: CatalogPage<CatalogListingItem> } | { ok: false; error: string } =
      await callPylonRpc<CatalogPage<CatalogListingItem>>(
        config,
        fetchImpl,
        "paranoid_getNativeCatalog",
        ["nft_listings", listCursor, CATALOG_PAGE_LIMIT],
      );
    if (!rpc.ok) {
      return { ok: false, status: 502, error: `Failed to query listings catalog: ${rpc.error}` };
    }
    const items = Array.isArray(rpc.result?.items) ? rpc.result.items : [];
    for (const item of items) {
      if (item.collection_id?.toLowerCase() !== collectionId.toLowerCase()) {
        continue;
      }
      const serial = Number(item.serial);
      if (Number.isSafeInteger(serial) && serial >= 1) {
        activeListings.set(serial, item);
      }
    }
    if (!rpc.result?.next) {
      break;
    }
    listCursor = rpc.result.next;
  }

  const editions = await store.getEditions(collectionId);
  let syncedCount = 0;

  for (const ed of editions) {
    const listing = activeListings.get(ed.serial);
    if (listing && ed.status !== "sold") {
      let nextAsk: string | null = ed.askMicronoid ?? null;
      if (listing.ask_micronoid !== undefined && listing.ask_micronoid !== null) {
        const rawAsk = String(listing.ask_micronoid).trim();
        if (/^[1-9][0-9]{0,18}$/.test(rawAsk)) {
          const parsedAsk = BigInt(rawAsk);
          if (parsedAsk >= MIN_LISTING_PRICE_MICRONOID && parsedAsk <= LISTING_MAX_ASK_MICRONOID) {
            nextAsk = parsedAsk.toString();
          }
        }
      }
      const nextExpiry =
        listing.expiry_height !== undefined && listing.expiry_height !== null
          ? Number(listing.expiry_height)
          : ed.listingExpiryHeight ?? null;
      if (
        ed.status !== "listed" ||
        ed.askMicronoid !== nextAsk ||
        ed.listingExpiryHeight !== nextExpiry
      ) {
        await store.updateEdition(collectionId, ed.serial, {
          status: "listed",
          askMicronoid: nextAsk,
          listingExpiryHeight: Number.isSafeInteger(nextExpiry) ? nextExpiry : null,
        });
        syncedCount += 1;
      }
    } else if (!listing && ed.status === "listed") {
      // No longer active on-chain: if not previously confirmed sold via Launchpad, mark unlisted.
      await store.updateEdition(collectionId, ed.serial, {
        status: "unlisted",
        listingExpiryHeight: null,
      });
      await store.releaseReservationBySerial(collectionId, ed.serial);
      syncedCount += 1;
    }
  }

  const refreshedEditions = await store.getEditions(collectionId);
  const listedCount = refreshedEditions.filter((e) => e.status === "listed").length;
  const soldCount = refreshedEditions.filter((e) => e.status === "sold").length;
  let mintedCount = row.mintedCount;
  if (matchedCollection?.issued_items !== undefined) {
    const issued = Number(matchedCollection.issued_items);
    if (Number.isSafeInteger(issued) && issued >= 0) {
      mintedCount = Math.min(row.totalSupply, Math.max(mintedCount, issued));
      syncedCount += issued !== row.mintedCount ? 1 : 0;
    }
  }

  const serverNow = new Date().toISOString();
  const updatedRow: DropDbRow | null = await store.updateDrop(collectionId, {
    mintedCount,
    listedCount,
    soldCount,
    syncedAt: serverNow,
  });

  return {
    ok: true,
    data: {
      drop: toDropSummary(updatedRow ?? row, Date.parse(serverNow), currentHeight),
      syncedCount,
      currentHeight,
      serverNow,
    },
  };
}
