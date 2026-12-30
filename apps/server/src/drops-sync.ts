import type { ServerConfig } from "./config.js";
import { toDropSummary, type DropDbRow, type DropsStore } from "./drops-store.js";
import {
  LISTING_MAX_ASK_MICRONOID,
  MIN_LISTING_PRICE_MICRONOID,
  isLowerHex64,
  isValidParano1dAddress,
  type DropSummary,
} from "@pylon-launchpad/shared";

const MAX_CATALOG_PAGES = 50;
const CATALOG_PAGE_LIMIT = 64;
const DEFAULT_RPC_READ_TIMEOUT_MS = 8_000;

const NOIDAS21_MAGIC = Buffer.from("NOIDAS21", "ascii");
const NOIDAS21_VERSION = 1;
const NOIDAS21_HEADER_BYTES = 12;
const NOIDAS21_8_FIELD_BYTES = NOIDAS21_HEADER_BYTES + 8 * 16; // 140 bytes

export const NOIDAS21_KIND_NFT_COLLECTION = 4;
export const NOIDAS21_KIND_NFT_LISTING_DEFINITION = 64;
export const NOIDAS21_KIND_NFT_LISTING = 65;

interface JsonRpcResponse<T> {
  jsonrpc?: string;
  id?: string | number | null;
  result?: T;
  error?: { code?: number; message?: string };
}

export interface NativeCatalogCursor {
  kind: "markets" | "collections" | "nft_listings";
  height: number;
  block_hash: string;
  after_key: string;
}

interface RawNativeHolding {
  root?: string;
  kind?: number;
  opening_hex?: string;
  dependency_hex?: string | null;
  slot_index?: number;
  creation_id?: string;
  amount_micronoid?: string;
  unlock_height?: number;
  reserved?: boolean;
}

interface RawNativeCatalogItem {
  key?: string;
  primary?: RawNativeHolding;
  related?: RawNativeHolding[];
}

interface RawNativeCatalogPage {
  kind?: string;
  height?: number;
  block_hash?: string;
  state_root?: string;
  scanned?: number;
  items?: RawNativeCatalogItem[];
  next?: NativeCatalogCursor | null;
}

export interface DecodedNftCollection {
  collectionId: string;
  maximumItems: bigint;
  issuedItems: bigint;
  metadataHash: string;
}

export interface DecodedNftListingDefinition {
  collectionId: string;
  metadataHash: string;
  serial: bigint;
  sourceCreationId: bigint;
  askMicronoid: bigint;
  expiryHeight: bigint;
}

export interface DecodedNftListingState {
  listingId: string;
  collectionId: string;
  serial: bigint;
  generation: bigint;
  registeredHeight: bigint;
  requestCount: number;
  phase: number;
}

export interface DecodedLiveListing {
  collectionId: string;
  serial: number;
  askMicronoid: string;
  expiryHeight: number;
  metadataHash: string;
  generation: bigint;
  phase: number;
}

export interface ReceiptNftInfo {
  collection_id: string;
  serial: number;
  owner: string;
  metadata_hash: string;
  unlock_height: number;
  listed: boolean;
  ask_micronoid: string | null;
  expiry_height: number | null;
}

export interface ReceiptNoidInfo {
  owner: string;
  amount_micronoid: string;
}

export interface ReceiptCreatedInfo {
  kind: string;
  id: string;
  metadata_hash: string;
  supply_or_maximum: string;
}

export interface ReceiptNativeInfo {
  operation: string;
  authority: string;
  nft_inputs: ReceiptNftInfo[];
  nft_outputs: ReceiptNftInfo[];
  noid_inputs: ReceiptNoidInfo[];
  noid_outputs: ReceiptNoidInfo[];
  created: ReceiptCreatedInfo[];
}

export interface VerifiedReceiptResult {
  ok: true;
  txid: string;
  height: number | null;
  native: ReceiptNativeInfo | null;
}

export interface FailedReceiptResult {
  ok: false;
  error: string;
}

function decodeOpeningBytes(openingHex: string | null | undefined, expectedKind: number, expectedLen: number): Buffer | null {
  if (typeof openingHex !== "string") {
    return null;
  }
  const clean = openingHex.trim().replace(/^0x/i, "").toLowerCase();
  if (clean.length !== expectedLen * 2 || !/^[0-9a-f]+$/.test(clean)) {
    return null;
  }
  const buf = Buffer.from(clean, "hex");
  if (buf.byteLength !== expectedLen) {
    return null;
  }
  if (!buf.subarray(0, 8).equals(NOIDAS21_MAGIC)) {
    return null;
  }
  if (buf.readUInt16LE(8) !== NOIDAS21_VERSION) {
    return null;
  }
  if (buf.readUInt16LE(10) !== expectedKind) {
    return null;
  }
  return buf;
}

/**
 * Decodes an upstream `NOIDAS21` `NftCollection` opening (`kind = 4`, 140 bytes).
 * Field offsets (12B header + 8 × 16B Block128 LE fields):
 * - f[0..2] (12..44): collection_id (32B)
 * - f[2..4] (44..76): creator (32B)
 * - f[4]    (76..92): lo u64 maximum_items, hi u64 issued_items
 * - f[5..7] (92..124): metadata_hash (32B)
 */
export function decodeNoidas21Collection(openingHex: string | null | undefined): DecodedNftCollection | null {
  const buf = decodeOpeningBytes(openingHex, NOIDAS21_KIND_NFT_COLLECTION, NOIDAS21_8_FIELD_BYTES);
  if (!buf) {
    return null;
  }
  return {
    collectionId: buf.subarray(12, 44).toString("hex"),
    maximumItems: buf.readBigUInt64LE(76),
    issuedItems: buf.readBigUInt64LE(84),
    metadataHash: buf.subarray(92, 124).toString("hex"),
  };
}

/**
 * Decodes an upstream `NOIDAS21` `NftListingDefinition` opening (`kind = 64`, 140 bytes).
 * Stored in `primary.dependency_hex` for `nft_listings` catalog items.
 */
export function decodeNoidas21ListingDefinition(
  dependencyHex: string | null | undefined,
): DecodedNftListingDefinition | null {
  const buf = decodeOpeningBytes(
    dependencyHex,
    NOIDAS21_KIND_NFT_LISTING_DEFINITION,
    NOIDAS21_8_FIELD_BYTES,
  );
  if (!buf) {
    return null;
  }
  return {
    collectionId: buf.subarray(12, 44).toString("hex"),
    metadataHash: buf.subarray(76, 108).toString("hex"),
    serial: buf.readBigUInt64LE(108),
    sourceCreationId: buf.readBigUInt64LE(116),
    askMicronoid: buf.readBigUInt64LE(124),
    expiryHeight: buf.readBigUInt64LE(132),
  };
}

/**
 * Decodes an upstream `NOIDAS21` `NftListing` state opening (`kind = 65`, 140 bytes).
 * Stored in `primary.opening_hex` for `nft_listings` catalog items.
 */
export function decodeNoidas21ListingState(
  openingHex: string | null | undefined,
): DecodedNftListingState | null {
  const buf = decodeOpeningBytes(openingHex, NOIDAS21_KIND_NFT_LISTING, NOIDAS21_8_FIELD_BYTES);
  if (!buf) {
    return null;
  }
  return {
    listingId: buf.subarray(12, 44).toString("hex"),
    collectionId: buf.subarray(44, 76).toString("hex"),
    serial: buf.readBigUInt64LE(76),
    generation: buf.readBigUInt64LE(84),
    registeredHeight: buf.readBigUInt64LE(124),
    requestCount: buf.readUInt16LE(132),
    phase: buf.readUInt8(134),
  };
}

function decodeCatalogListingItem(item: RawNativeCatalogItem): DecodedLiveListing | null {
  const primary = item.primary;
  if (!primary || typeof primary !== "object") {
    return null;
  }
  const state = decodeNoidas21ListingState(primary.opening_hex);
  const def = decodeNoidas21ListingDefinition(primary.dependency_hex);
  if (!state || !def) {
    return null;
  }
  if (state.collectionId !== def.collectionId || state.serial !== def.serial) {
    return null;
  }
  const serialNum = Number(def.serial);
  if (!Number.isSafeInteger(serialNum) || serialNum < 1) {
    return null;
  }
  const expiryNum = Number(def.expiryHeight);
  if (!Number.isSafeInteger(expiryNum) || expiryNum < 1) {
    return null;
  }
  if (def.askMicronoid < MIN_LISTING_PRICE_MICRONOID || def.askMicronoid > LISTING_MAX_ASK_MICRONOID) {
    return null;
  }
  return {
    collectionId: def.collectionId,
    serial: serialNum,
    askMicronoid: def.askMicronoid.toString(),
    expiryHeight: expiryNum,
    metadataHash: def.metadataHash,
    generation: state.generation,
    phase: state.phase,
  };
}

function isValidCatalogCursor(
  cursor: unknown,
  expectedKind: "markets" | "collections" | "nft_listings",
): cursor is NativeCatalogCursor {
  if (!cursor || typeof cursor !== "object") {
    return false;
  }
  const c = cursor as Record<string, unknown>;
  return (
    c.kind === expectedKind &&
    typeof c.height === "number" &&
    Number.isSafeInteger(c.height) &&
    c.height >= 0 &&
    typeof c.block_hash === "string" &&
    isLowerHex64(c.block_hash.trim().toLowerCase()) &&
    typeof c.after_key === "string" &&
    /^[0-9a-f]+$/i.test(c.after_key.trim())
  );
}

function parseUnsignedDecimalString(raw: unknown): string | null {
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 0) {
      return null;
    }
    return String(raw);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^(?:0|[1-9][0-9]*)$/.test(trimmed)) {
      return null;
    }
    return trimmed;
  }
  return null;
}

function parseReceiptNftInfo(raw: unknown): ReceiptNftInfo | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const collectionId = typeof obj.collection_id === "string" ? obj.collection_id.trim().toLowerCase() : "";
  const owner = typeof obj.owner === "string" ? obj.owner.trim().toLowerCase() : "";
  const metadataHash = typeof obj.metadata_hash === "string" ? obj.metadata_hash.trim().toLowerCase() : "";
  const serial = Number(obj.serial);
  const unlockHeight = obj.unlock_height !== undefined ? Number(obj.unlock_height) : 0;

  if (!isLowerHex64(collectionId) || !isValidParano1dAddress(owner) || !isLowerHex64(metadataHash)) {
    return null;
  }
  if (!Number.isSafeInteger(serial) || serial < 1) {
    return null;
  }
  if (!Number.isSafeInteger(unlockHeight) || unlockHeight < 0) {
    return null;
  }
  if (typeof obj.listed !== "boolean") {
    return null;
  }

  let askMicronoid: string | null = null;
  if (obj.ask_micronoid !== null && obj.ask_micronoid !== undefined) {
    askMicronoid = parseUnsignedDecimalString(obj.ask_micronoid);
    if (askMicronoid === null) {
      return null;
    }
  }

  let expiryHeight: number | null = null;
  if (obj.expiry_height !== null && obj.expiry_height !== undefined) {
    const parsedExpiry = Number(obj.expiry_height);
    if (!Number.isSafeInteger(parsedExpiry) || parsedExpiry < 0) {
      return null;
    }
    expiryHeight = parsedExpiry;
  }

  return {
    collection_id: collectionId,
    serial,
    owner,
    metadata_hash: metadataHash,
    unlock_height: unlockHeight,
    listed: obj.listed,
    ask_micronoid: askMicronoid,
    expiry_height: expiryHeight,
  };
}

function parseReceiptNoidInfo(raw: unknown): ReceiptNoidInfo | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const owner = typeof obj.owner === "string" ? obj.owner.trim().toLowerCase() : "";
  const amount = parseUnsignedDecimalString(obj.amount_micronoid);
  if (!isValidParano1dAddress(owner) || amount === null) {
    return null;
  }
  return { owner, amount_micronoid: amount };
}

function parseReceiptCreatedInfo(raw: unknown): ReceiptCreatedInfo | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const kind = typeof obj.kind === "string" ? obj.kind.trim().toLowerCase() : "";
  const id = typeof obj.id === "string" ? obj.id.trim().toLowerCase() : "";
  const metadataHash = typeof obj.metadata_hash === "string" ? obj.metadata_hash.trim().toLowerCase() : "";
  const supply = parseUnsignedDecimalString(obj.supply_or_maximum);
  if (!kind || !isLowerHex64(id) || !isLowerHex64(metadataHash) || supply === null) {
    return null;
  }
  return { kind, id, metadata_hash: metadataHash, supply_or_maximum: supply };
}

function parseReceiptNativeInfo(raw: unknown): ReceiptNativeInfo | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const operation = typeof obj.operation === "string" ? obj.operation.trim().toLowerCase() : "";
  const authority = typeof obj.authority === "string" ? obj.authority.trim().toLowerCase() : "";
  if (!operation || !isValidParano1dAddress(authority)) {
    return null;
  }

  const parseArray = <T>(val: unknown, fn: (item: unknown) => T | null): T[] | null => {
    if (val === undefined || val === null) return [];
    if (!Array.isArray(val)) return null;
    const out: T[] = [];
    for (const item of val) {
      const parsed = fn(item);
      if (parsed === null) return null;
      out.push(parsed);
    }
    return out;
  };

  const nftInputs = parseArray(obj.nft_inputs, parseReceiptNftInfo);
  const nftOutputs = parseArray(obj.nft_outputs, parseReceiptNftInfo);
  const noidInputs = parseArray(obj.noid_inputs, parseReceiptNoidInfo);
  const noidOutputs = parseArray(obj.noid_outputs, parseReceiptNoidInfo);
  const created = parseArray(obj.created, parseReceiptCreatedInfo);

  if (!nftInputs || !nftOutputs || !noidInputs || !noidOutputs || !created) {
    return null;
  }

  return {
    operation,
    authority,
    nft_inputs: nftInputs,
    nft_outputs: nftOutputs,
    noid_inputs: noidInputs,
    noid_outputs: noidOutputs,
    created,
  };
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

  const merkleValid = res.merkle_valid === true;
  const canonical = res.canonical === true;
  const confirmed = res.confirmed === true;
  const hasError = res.error !== null && res.error !== undefined;
  if (!merkleValid || !canonical || !confirmed || hasError) {
    const detail =
      typeof res.error === "string" && res.error.trim()
        ? res.error.trim().slice(0, 200)
        : "Receipt is not canonically confirmed on-chain";
    return { ok: false, error: detail };
  }

  const summary =
    res.authenticated_summary && typeof res.authenticated_summary === "object" && !Array.isArray(res.authenticated_summary)
      ? (res.authenticated_summary as Record<string, unknown>)
      : null;
  if (!summary) {
    return { ok: false, error: "Verified receipt did not include authenticated_summary" };
  }

  const rawTxid = typeof summary.txid === "string" ? summary.txid : "";
  const txid = rawTxid.trim().toLowerCase();
  if (!isLowerHex64(txid)) {
    return { ok: false, error: "Verified receipt did not include a valid 64-hex txid" };
  }

  const rawHeight = summary.claimed_height;
  const heightNum = rawHeight !== undefined && rawHeight !== null ? Number(rawHeight) : NaN;
  const height = Number.isSafeInteger(heightNum) && heightNum >= 0 ? heightNum : null;

  const native =
    summary.native !== undefined && summary.native !== null
      ? parseReceiptNativeInfo(summary.native)
      : null;
  if (summary.native !== undefined && summary.native !== null && !native) {
    return { ok: false, error: "Verified receipt contained malformed native summary data" };
  }

  return { ok: true, txid, height, native };
}

/**
 * Scans `paranoid_getNativeCatalog("nft_listings")` (decoding `NOIDAS21` binary openings)
 * to check whether a listing for `(collectionId, serial)` is currently live on-chain.
 */
export async function fetchLiveListingOnChain(
  config: ServerConfig,
  fetchImpl: typeof fetch,
  collectionId: string,
  serial: number,
): Promise<{ ok: true; listing: DecodedLiveListing | null; height: number | null } | { ok: false; error: string }> {
  if (!config.pylonRpcUrl || !config.pylonApiKey) {
    return { ok: false, error: "Pylon RPC is not configured on the server" };
  }

  const targetCol = collectionId.toLowerCase();
  let cursor: NativeCatalogCursor | null = null;
  const seenKeys = new Set<string>();
  let height: number | null = null;

  for (let page = 0; page < MAX_CATALOG_PAGES; page += 1) {
    const rpc: { ok: true; result: RawNativeCatalogPage } | { ok: false; error: string } =
      await callPylonRpc<RawNativeCatalogPage>(
        config,
        fetchImpl,
        "paranoid_getNativeCatalog",
        ["nft_listings", cursor, CATALOG_PAGE_LIMIT],
      );
    if (!rpc.ok) {
      return { ok: false, error: rpc.error };
    }
    if (typeof rpc.result?.height === "number" && Number.isSafeInteger(rpc.result.height) && rpc.result.height >= 0) {
      height = rpc.result.height;
    }
    const items = Array.isArray(rpc.result?.items) ? rpc.result.items : [];
    for (const item of items) {
      const decoded = decodeCatalogListingItem(item);
      if (decoded && decoded.collectionId === targetCol && decoded.serial === serial) {
        return { ok: true, listing: decoded, height };
      }
    }
    const nextCursor: NativeCatalogCursor | null | undefined = rpc.result?.next;
    if (!isValidCatalogCursor(nextCursor, "nft_listings")) {
      break;
    }
    const nextKey: string = nextCursor.after_key.toLowerCase();
    if (seenKeys.has(nextKey)) {
      break;
    }
    seenKeys.add(nextKey);
    cursor = {
      kind: nextCursor.kind,
      height: nextCursor.height,
      block_hash: nextCursor.block_hash.trim().toLowerCase(),
      after_key: nextKey,
    };
  }

  return { ok: true, listing: null, height };
}

export interface SyncDropResult {
  drop: DropSummary;
  syncedCount: number;
  currentHeight: number | null;
  serverNow: string;
}

/**
 * Syncs ONLY the specified Launchpad-registered collection against Pylon's
 * `paranoid_getNativeCatalog("collections")` and `paranoid_getNativeCatalog("nft_listings")`,
 * decoding upstream `NOIDAS21` binary openings with object-cursor pagination.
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

  const targetCol = collectionId.toLowerCase();
  const currentHeight = await fetchCurrentChainHeight(config, fetchImpl);

  // 1. Scan collections catalog specifically for this registered collectionId.
  let matchedCollection: DecodedNftCollection | null = null;
  let colCursor: NativeCatalogCursor | null = null;
  const seenColCursors = new Set<string>();
  for (let page = 0; page < MAX_CATALOG_PAGES; page += 1) {
    const rpc: { ok: true; result: RawNativeCatalogPage } | { ok: false; error: string } =
      await callPylonRpc<RawNativeCatalogPage>(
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
      const decoded = decodeNoidas21Collection(item?.primary?.opening_hex);
      if (decoded && decoded.collectionId === targetCol) {
        matchedCollection = decoded;
        break;
      }
    }
    if (matchedCollection) {
      break;
    }
    const nextCursor: NativeCatalogCursor | null | undefined = rpc.result?.next;
    if (!isValidCatalogCursor(nextCursor, "collections")) {
      break;
    }
    const nextKey: string = nextCursor.after_key.toLowerCase();
    if (seenColCursors.has(nextKey)) {
      break;
    }
    seenColCursors.add(nextKey);
    colCursor = {
      kind: nextCursor.kind,
      height: nextCursor.height,
      block_hash: nextCursor.block_hash.trim().toLowerCase(),
      after_key: nextKey,
    };
  }

  // 2. Scan active listings catalog, filtering ONLY for this collectionId.
  const activeListings = new Map<number, DecodedLiveListing>();
  let listCursor: NativeCatalogCursor | null = null;
  const seenListCursors = new Set<string>();
  for (let page = 0; page < MAX_CATALOG_PAGES; page += 1) {
    const rpc: { ok: true; result: RawNativeCatalogPage } | { ok: false; error: string } =
      await callPylonRpc<RawNativeCatalogPage>(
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
      const decoded = decodeCatalogListingItem(item);
      if (decoded && decoded.collectionId === targetCol) {
        activeListings.set(decoded.serial, decoded);
      }
    }
    const nextCursor: NativeCatalogCursor | null | undefined = rpc.result?.next;
    if (!isValidCatalogCursor(nextCursor, "nft_listings")) {
      break;
    }
    const nextKey: string = nextCursor.after_key.toLowerCase();
    if (seenListCursors.has(nextKey)) {
      break;
    }
    seenListCursors.add(nextKey);
    listCursor = {
      kind: nextCursor.kind,
      height: nextCursor.height,
      block_hash: nextCursor.block_hash.trim().toLowerCase(),
      after_key: nextKey,
    };
  }

  const editions = await store.getEditions(collectionId);
  let syncedCount = 0;

  for (const ed of editions) {
    const listing = activeListings.get(ed.serial);
    if (listing && ed.status !== "sold") {
      const nextAsk = listing.askMicronoid;
      const nextExpiry = listing.expiryHeight;
      if (
        ed.status !== "listed" ||
        ed.askMicronoid !== nextAsk ||
        ed.listingExpiryHeight !== nextExpiry
      ) {
        await store.updateEdition(collectionId, ed.serial, {
          status: "listed",
          askMicronoid: nextAsk,
          listingExpiryHeight: nextExpiry,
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
  if (matchedCollection !== null) {
    const issued = Number(matchedCollection.issuedItems);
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
