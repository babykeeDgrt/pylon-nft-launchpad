/**
 * Wallet balance, verified native holdings/NFT discovery, collection grouping,
 * metadata resolution, and `transfer_nft` proving + submission.
 */

import { PARANOID_TIP_CHANGED_CODE } from "@pylon-launchpad/shared";
import type {
  HoldingView,
  ListingView,
  NativeClientPlan,
  NftView,
  RawDiscoveryItemInput,
  RawHoldingInput,
  ProverClient,
} from "parano1d-prover-wasm";
import {
  RpcCallError,
  callRpc,
  getMediaImageUrl,
  getMediaMetadataUrl,
} from "../api.js";
import {
  RpcClientError,
  canonicalNativeRequest,
  toProverOperationPlan,
  type CallRpcFn,
} from "../launch/rpc.js";
import { validateAddressIndexInput, wipeBytes } from "../launch/wallet.js";
import { getProverClient } from "../prover.js";
import { normalizeParanoidAddress } from "./bech32m.js";
import {
  isSpendableCoinSlot,
  submitAndPollTxIntent,
  type SubmitTransferResult,
  type WalletAuthParams,
  type WalletSlot,
} from "./tx8x2.js";

export interface ParsedMediaMetadata {
  name?: string;
  description?: string;
  image?: string;
  attributes?: Array<{ trait_type: string; value: string | number }>;
}

export interface VerifiedNftItem {
  collectionId: string;
  serial: string;
  owner: string;
  metadataHash: string;
  root: string;
  sequence: string;
  unlockHeight: string;
  reserved: boolean;
  metadataUrl: string;
  imageUrl: string;
  name: string | null;
  description: string | null;
  attributes: Array<{ trait_type: string; value: string | number }>;
  listed: boolean;
  askMicronoid: string | null;
  expiryHeight: string | null;
  seller: string | null;
}

export interface VerifiedCollectionGroup {
  collectionId: string;
  name: string | null;
  imageUrl: string | null;
  items: VerifiedNftItem[];
  listedCount: number;
}

export interface HoldingsSnapshot {
  nfts: VerifiedNftItem[];
  listings: ListingView[];
  collections: VerifiedCollectionGroup[];
  rawCount: number;
  height: number | null;
  blockHash: string | null;
}

export type TransferNftStage =
  | "preparing"
  | "proving"
  | "submitting"
  | "confirming"
  | "retrying";

export interface TransferNftResult extends SubmitTransferResult {
  attempts: number;
}

const HEX_64_RE = /^[0-9a-fA-F]{64}$/;

function resolveManifestImageUrl(image: string | undefined): string {
  if (!image) return "";
  const trimmed = image.trim();
  if (!trimmed) return "";
  if (HEX_64_RE.test(trimmed)) {
    return getMediaImageUrl(trimmed.toLowerCase());
  }
  if (trimmed.startsWith("/api/") || trimmed.startsWith("https://")) {
    return trimmed;
  }
  return "";
}

function defaultCallRpc<T = unknown>(method: string, params?: unknown[]): Promise<T> {
  return callRpc<T>(method, params);
}

function parseSlotRecord(raw: unknown): WalletSlot | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const slotIdxRaw = rec.slot_index ?? rec.slot;
  const amountRaw = rec.amount_micronoid ?? rec.amount ?? rec.value;
  const creationRaw = rec.creation_id ?? "0";
  const slotIndex = typeof slotIdxRaw === "number" ? slotIdxRaw : Number(slotIdxRaw);
  if (!Number.isInteger(slotIndex) || slotIndex < 0) return null;

  let amountStr: string;
  if (typeof amountRaw === "bigint") amountStr = amountRaw.toString(10);
  else if (typeof amountRaw === "number" && Number.isFinite(amountRaw)) {
    amountStr = Math.floor(amountRaw).toString(10);
  } else if (typeof amountRaw === "string" && /^\d+$/.test(amountRaw.trim())) {
    amountStr = amountRaw.trim();
  } else {
    return null;
  }

  let creationStr: string;
  if (typeof creationRaw === "bigint") creationStr = creationRaw.toString(10);
  else if (typeof creationRaw === "number" && Number.isFinite(creationRaw)) {
    creationStr = Math.floor(creationRaw).toString(10);
  } else if (typeof creationRaw === "string" && /^\d+$/.test(creationRaw.trim())) {
    creationStr = creationRaw.trim();
  } else {
    creationStr = "0";
  }

  const unlockRaw = rec.unlock_height;
  const unlockHeight =
    typeof unlockRaw === "number" && Number.isFinite(unlockRaw) ? unlockRaw : undefined;
  const kindRaw = rec.kind;
  const kind = typeof kindRaw === "number" && Number.isFinite(kindRaw) ? kindRaw : undefined;

  return {
    slot_index: slotIndex,
    amount_micronoid: amountStr,
    creation_id: creationStr,
    ...(typeof rec.owner === "string" ? { owner: rec.owner } : {}),
    ...(unlockHeight !== undefined ? { unlock_height: unlockHeight } : {}),
    ...(typeof rec.reserved === "boolean" ? { reserved: rec.reserved } : {}),
    ...(kind !== undefined ? { kind } : {}),
  };
}

/**
 * Sum total and spendable plain NOID μNOID balances from a list of slots.
 */
export function calculateBalanceFromSlots(
  slots: WalletSlot[],
  tipHeight: number | null = null,
): { balanceMicronoid: bigint; spendableBalanceMicronoid: bigint } {
  let total = 0n;
  let spendable = 0n;
  for (const slot of slots) {
    try {
      const amount = BigInt(slot.amount_micronoid);
      if (amount > 0n) {
        total += amount;
        if (isSpendableCoinSlot(slot, tipHeight)) {
          spendable += amount;
        }
      }
    } catch {
      // Skip malformed entries
    }
  }
  return { balanceMicronoid: total, spendableBalanceMicronoid: spendable };
}

/**
 * Fetch slots for `owner` via `paranoid_getSlotsByOwner([owner])`.
 */
export async function fetchSlotsByOwner(
  owner: string,
  params: { callRpcFn?: CallRpcFn; tipHeight?: number | null } = {},
): Promise<{
  slots: WalletSlot[];
  balanceMicronoid: bigint;
  spendableBalanceMicronoid: bigint;
}> {
  const callRpcFn = params.callRpcFn ?? defaultCallRpc;
  const canonical = normalizeParanoidAddress(owner);
  const raw = await callRpcFn<unknown>("paranoid_getSlotsByOwner", [canonical]);
  const arr = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as Record<string, unknown>).slots)
      ? ((raw as Record<string, unknown>).slots as unknown[])
      : [];

  const slots: WalletSlot[] = [];
  for (const entry of arr) {
    const parsed = parseSlotRecord(entry);
    if (parsed) slots.push(parsed);
  }
  const { balanceMicronoid, spendableBalanceMicronoid } = calculateBalanceFromSlots(
    slots,
    params.tipHeight ?? null,
  );
  return { slots, balanceMicronoid, spendableBalanceMicronoid };
}

function normalizeRawHoldingInput(raw: unknown): RawHoldingInput | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.opening_hex !== "string" || typeof rec.root !== "string") return null;
  const kind = typeof rec.kind === "number" ? rec.kind : Number(rec.kind);
  const slotIndex =
    typeof rec.slot_index === "number" ? rec.slot_index : Number(rec.slot_index ?? 0);
  if (!Number.isFinite(kind) || !Number.isFinite(slotIndex)) return null;

  return {
    opening_hex: rec.opening_hex,
    root: rec.root,
    kind,
    dependency_hex: typeof rec.dependency_hex === "string" ? rec.dependency_hex : null,
    slot_index: slotIndex,
    amount_micronoid:
      typeof rec.amount_micronoid === "string"
        ? rec.amount_micronoid
        : String(rec.amount_micronoid ?? "0"),
    creation_id:
      typeof rec.creation_id === "string" ? rec.creation_id : String(rec.creation_id ?? "0"),
    reserved: rec.reserved === true,
  };
}

function toDiscoveryItem(raw: unknown): RawDiscoveryItemInput | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;

  // Either `{ primary, related? }` (discovery item) OR direct `RawHoldingInput`
  if (rec.primary && typeof rec.primary === "object") {
    const primary = normalizeRawHoldingInput(rec.primary);
    if (!primary) return null;
    const relatedRaw = Array.isArray(rec.related) ? rec.related : [];
    const related: RawHoldingInput[] = [];
    for (const r of relatedRaw) {
      const normalized = normalizeRawHoldingInput(r);
      if (normalized) related.push(normalized);
    }
    return related.length > 0 ? { primary, related } : { primary };
  }

  const direct = normalizeRawHoldingInput(rec);
  return direct ? { primary: direct } : null;
}

/**
 * Paginate through `paranoid_getNativeHoldings([owner, cursor, limit])`.
 * Supports both real node (`holdings`) and stub (`items`) response keys.
 */
export async function fetchAllNativeHoldings(
  owner: string,
  params: { limit?: number; maxPages?: number; callRpcFn?: CallRpcFn } = {},
): Promise<{
  rawItems: RawDiscoveryItemInput[];
  height: number | null;
  blockHash: string | null;
}> {
  const callRpcFn = params.callRpcFn ?? defaultCallRpc;
  const limit = Math.min(64, Math.max(1, Math.floor(params.limit ?? 64)));
  const maxPages = Math.max(1, Math.floor(params.maxPages ?? 20));
  const canonical = normalizeParanoidAddress(owner);

  const rawItems: RawDiscoveryItemInput[] = [];
  let cursor: Record<string, unknown> | null = null;
  let height: number | null = null;
  let blockHash: string | null = null;

  for (let page = 0; page < maxPages; page += 1) {
    const res: Record<string, unknown> = await callRpcFn<Record<string, unknown>>(
      "paranoid_getNativeHoldings",
      [canonical, cursor, limit],
    );
    if (!res || typeof res !== "object") break;

    if (typeof res.height === "number") height = res.height;
    if (typeof res.block_hash === "string") blockHash = res.block_hash;

    const list = Array.isArray(res.holdings)
      ? res.holdings
      : Array.isArray(res.items)
        ? res.items
        : [];
    for (const entry of list) {
      const item = toDiscoveryItem(entry);
      if (item) rawItems.push(item);
    }

    const next = res.next;
    if (!next || typeof next !== "object" || Array.isArray(next)) {
      break;
    }
    const nextRec = next as Record<string, unknown>;
    cursor = {
      owner: typeof nextRec.owner === "string" ? nextRec.owner : canonical,
      height: typeof nextRec.height === "number" ? nextRec.height : height ?? 0,
      block_hash:
        typeof nextRec.block_hash === "string" ? nextRec.block_hash : blockHash ?? "",
      after_root: typeof nextRec.after_root === "string" ? nextRec.after_root : null,
      from_slot: typeof nextRec.from_slot === "number" ? nextRec.from_slot : 0,
    };
  }

  return { rawItems, height, blockHash };
}

/**
 * Filter verified `HoldingView[]` entries to `nft` and `listing`, merge listing
 * metadata onto matching NFTs, and group by `collection_id`.
 */
export function groupAndFilterVerifiedHoldings(
  views: HoldingView[],
  metadataByHash: ReadonlyMap<string, ParsedMediaMetadata> = new Map(),
): {
  nfts: VerifiedNftItem[];
  listings: ListingView[];
  collections: VerifiedCollectionGroup[];
} {
  const listings: ListingView[] = [];
  const listingByKey = new Map<string, ListingView>();
  const nftViews: NftView[] = [];

  for (const view of views) {
    if (view.type === "listing") {
      listings.push(view);
      listingByKey.set(`${view.collection_id.toLowerCase()}:${view.serial}`, view);
    } else if (view.type === "nft") {
      nftViews.push(view);
    }
  }

  const seenKeys = new Set<string>();
  const nfts: VerifiedNftItem[] = [];

  const pushItem = (
    collectionId: string,
    serial: string,
    owner: string,
    metadataHash: string,
    root: string,
    sequence: string,
    unlockHeight: string,
    reserved: boolean,
    listing?: ListingView,
  ): void => {
    const key = `${collectionId.toLowerCase()}:${serial}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);

    const hashLower = metadataHash.toLowerCase();
    const meta = metadataByHash.get(hashLower);
    nfts.push({
      collectionId: collectionId.toLowerCase(),
      serial,
      owner,
      metadataHash: hashLower,
      root,
      sequence,
      unlockHeight,
      reserved,
      metadataUrl: getMediaMetadataUrl(hashLower),
      imageUrl: resolveManifestImageUrl(meta?.image),
      name: meta?.name ?? null,
      description: meta?.description ?? null,
      attributes: meta?.attributes ?? [],
      listed: Boolean(listing),
      askMicronoid: listing?.ask_micronoid ?? null,
      expiryHeight: listing?.expiry_height ?? null,
      seller: listing?.seller ?? null,
    });
  };

  for (const nft of nftViews) {
    const key = `${nft.collection_id.toLowerCase()}:${nft.serial}`;
    pushItem(
      nft.collection_id,
      nft.serial,
      nft.owner,
      nft.metadata_hash,
      nft.root,
      nft.sequence,
      nft.unlock_height,
      nft.reserved,
      listingByKey.get(key),
    );
  }

  // Include active listings even if the node returned only the listing holding without a separate NFT row.
  for (const listing of listings) {
    pushItem(
      listing.collection_id,
      listing.serial,
      listing.seller,
      listing.metadata_hash,
      listing.root,
      listing.sequence,
      listing.unlock_height,
      listing.reserved,
      listing,
    );
  }

  // Sort NFTs deterministically by collection_id then numeric serial.
  nfts.sort((a, b) => {
    const colCmp = a.collectionId.localeCompare(b.collectionId);
    if (colCmp !== 0) return colCmp;
    try {
      const diff = BigInt(a.serial) - BigInt(b.serial);
      return diff < 0n ? -1 : diff > 0n ? 1 : 0;
    } catch {
      return a.serial.localeCompare(b.serial);
    }
  });

  const groupMap = new Map<string, VerifiedCollectionGroup>();
  for (const item of nfts) {
    let group = groupMap.get(item.collectionId);
    if (!group) {
      group = {
        collectionId: item.collectionId,
        name: null,
        imageUrl: item.imageUrl,
        items: [],
        listedCount: 0,
      };
      groupMap.set(item.collectionId, group);
    }
    group.items.push(item);
    if (item.listed) group.listedCount += 1;
    if (!group.imageUrl && item.imageUrl) {
      group.imageUrl = item.imageUrl;
    }
    if (!group.name && item.name) {
      // Derive clean collection display hint when available (strip trailing " #N")
      group.name = item.name.replace(/\s+#\d+$/, "").trim() || item.name;
    }
  }

  const collections = [...groupMap.values()].sort((a, b) =>
    a.collectionId.localeCompare(b.collectionId),
  );

  return { nfts, listings, collections };
}

async function fetchMetadataSafe(
  metadataHash: string,
  fetchImpl: typeof fetch,
): Promise<ParsedMediaMetadata | null> {
  try {
    const response = await fetchImpl(getMediaMetadataUrl(metadataHash), {
      method: "GET",
      headers: { Accept: "application/json" },
    });
    if (!response.ok) return null;
    const raw = (await response.json()) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const rec = raw as Record<string, unknown>;
    const attributes: Array<{ trait_type: string; value: string | number }> = [];
    if (Array.isArray(rec.attributes)) {
      for (const attr of rec.attributes) {
        if (attr && typeof attr === "object") {
          const a = attr as Record<string, unknown>;
          if (
            typeof a.trait_type === "string" &&
            (typeof a.value === "string" || typeof a.value === "number")
          ) {
            attributes.push({ trait_type: a.trait_type, value: a.value });
          }
        }
      }
    }
    let imageHashOrUrl: string | undefined;
    if (typeof rec.image === "string") {
      imageHashOrUrl = rec.image.trim() || undefined;
    } else if (rec.image && typeof rec.image === "object" && !Array.isArray(rec.image)) {
      const imgRec = rec.image as Record<string, unknown>;
      if (typeof imgRec.hash === "string" && imgRec.hash.trim()) {
        imageHashOrUrl = imgRec.hash.trim().toLowerCase();
      }
    }
    return {
      ...(typeof rec.name === "string" ? { name: rec.name } : {}),
      ...(typeof rec.description === "string" ? { description: rec.description } : {}),
      ...(imageHashOrUrl ? { image: imageHashOrUrl } : {}),
      ...(attributes.length > 0 ? { attributes } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Fetch, client-side verify with `prover.inspectItems`, enrich with metadata,
 * and group all NFT & listing holdings for `owner`.
 */
export async function fetchVerifiedHoldings(
  owner: string,
  params: {
    prover?: ProverClient;
    callRpcFn?: CallRpcFn;
    fetchImpl?: typeof fetch;
    loadMetadata?: boolean;
  } = {},
): Promise<HoldingsSnapshot> {
  const callRpcFn = params.callRpcFn ?? defaultCallRpc;
  const fetchImpl = params.fetchImpl ?? fetch;
  const loadMetadata = params.loadMetadata ?? true;

  const { rawItems, height, blockHash } = await fetchAllNativeHoldings(owner, { callRpcFn });
  if (rawItems.length === 0) {
    return {
      nfts: [],
      listings: [],
      collections: [],
      rawCount: 0,
      height,
      blockHash,
    };
  }

  const prover = params.prover ?? (await getProverClient());
  let verifiedViews: HoldingView[] = [];
  try {
    verifiedViews = await prover.inspectItems({ items: rawItems });
  } catch {
    // Fallback to per-item inspection so one malformed entry doesn't hide all verified holdings.
    const results: HoldingView[] = [];
    for (const item of rawItems) {
      try {
        const one = await prover.inspectHolding(item.primary);
        results.push(one);
      } catch {
        // Ignore unverified item
      }
    }
    verifiedViews = results;
  }

  const metadataByHash = new Map<string, ParsedMediaMetadata>();
  if (loadMetadata) {
    const hashes = new Set<string>();
    for (const view of verifiedViews) {
      if (view.type === "nft" || view.type === "listing") {
        if (view.metadata_hash) hashes.add(view.metadata_hash.toLowerCase());
      }
    }
    await Promise.all(
      [...hashes].map(async (hash) => {
        const meta = await fetchMetadataSafe(hash, fetchImpl);
        if (meta) metadataByHash.set(hash, meta);
      }),
    );
  }

  const grouped = groupAndFilterVerifiedHoldings(verifiedViews, metadataByHash);
  return {
    ...grouped,
    rawCount: rawItems.length,
    height,
    blockHash,
  };
}

function isTipChangedError(err: unknown): boolean {
  if (err instanceof RpcCallError) {
    return err.classified.code === PARANOID_TIP_CHANGED_CODE;
  }
  if (err instanceof RpcClientError) {
    return err.classified.code === PARANOID_TIP_CHANGED_CODE;
  }
  if (err && typeof err === "object" && "code" in err) {
    return (err as { code?: unknown }).code === PARANOID_TIP_CHANGED_CODE;
  }
  return false;
}

/**
 * Prepare, prove, submit, and poll a `transfer_nft` native intent with up to
 * 3 automatic retries on `-32041` (`tip_changed`).
 */
export async function submitTransferNft(params: {
  collectionId: string;
  serial: string;
  recipient: string;
  auth: WalletAuthParams;
  prover?: ProverClient;
  callRpcFn?: CallRpcFn;
  maxTipRetries?: number;
  pollAttempts?: number;
  pollIntervalMs?: number;
  onProgress?: (stage: TransferNftStage) => void;
}): Promise<TransferNftResult> {
  const callRpcFn = params.callRpcFn ?? defaultCallRpc;
  const prover = params.prover ?? (await getProverClient());
  const maxTipRetries = Math.max(0, Math.floor(params.maxTipRetries ?? 3));
  const recipient = normalizeParanoidAddress(params.recipient);
  const sender = normalizeParanoidAddress(params.auth.address);
  const secretCopy = new Uint8Array(params.auth.secret);

  const req = canonicalNativeRequest({
    action: "transfer_nft",
    collection_id: params.collectionId.trim().toLowerCase(),
    serial: params.serial.trim(),
    recipient,
  });

  try {
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxTipRetries + 1; attempt += 1) {
      try {
        params.onProgress?.(attempt === 1 ? "preparing" : "retrying");
        const plan = await callRpcFn<NativeClientPlan>("paranoid_prepareNativeIntent", [
          sender,
          req,
        ]);
        const operationPlan = toProverOperationPlan(plan);

        params.onProgress?.("proving");
        const proved =
          params.auth.mode === "master"
            ? await prover.proveNativeIntentFromMaster(
                secretCopy,
                validateAddressIndexInput(params.auth.addressIndex),
                operationPlan,
              )
            : await prover.proveNativeIntent(secretCopy, operationPlan);

        params.onProgress?.("submitting");
        const submitted = await submitAndPollTxIntent({
          authorizedIntentHex: proved.authorized_intent_hex,
          expectedTxid: proved.intent_id,
          provingMs: proved.proving_ms,
          callRpcFn,
          maxAttempts: params.pollAttempts ?? 15,
          pollIntervalMs: params.pollIntervalMs ?? 2_000,
          onStatus: (status) => {
            if (status === "polling") params.onProgress?.("confirming");
          },
        });

        return {
          ...submitted,
          attempts: attempt,
        };
      } catch (err: unknown) {
        lastError = err;
        if (isTipChangedError(err) && attempt <= maxTipRetries) {
          continue;
        }
        throw err;
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error("Failed to transfer NFT after retries.");
  } finally {
    wipeBytes(secretCopy);
  }
}
