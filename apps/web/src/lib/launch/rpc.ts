import {
  NFT_BATCH_LIMIT,
  type BlockDetailsInfo,
  type ClassifiedRpcError,
  type NativeWalletRequest,
  type ReceiptVerifyResult,
  type TxInfo,
} from "@pylon-launchpad/shared";
import type {
  NativeClientPlan,
  NativeOperationPlan,
  RpcBlockHeader,
} from "parano1d-prover-wasm";
import { bytesToHexLower, hexToBytes } from "./media.js";
import type {
  ChainStatusInfo,
  QueueStepKind,
  ReceiptBuilderPort,
  SavedReceiptRecord,
} from "./types.js";

export type CallRpcFn = <T = unknown>(
  method: string,
  params?: unknown[],
) => Promise<T>;

export class RpcClientError extends Error {
  readonly classified: ClassifiedRpcError;

  constructor(classified: ClassifiedRpcError) {
    super(classified.message);
    this.name = "RpcClientError";
    this.classified = classified;
  }
}

/**
 * Re-emit a `NativeWalletRequest` in exact Rust serde field order with no extra
 * or `undefined` properties so `plan_id` hashing matches `parano1d-prover-wasm`.
 */
export function canonicalNativeRequest(
  req: NativeWalletRequest,
): NativeWalletRequest {
  switch (req.action) {
    case "create_collection":
      return {
        action: "create_collection",
        maximum_items: req.maximum_items,
        metadata_hash: req.metadata_hash,
      };
    case "mint_nft":
      return {
        action: "mint_nft",
        collection_id: req.collection_id,
        metadata_hash: req.metadata_hash,
      };
    case "mint_nfts":
      return {
        action: "mint_nfts",
        collection_id: req.collection_id,
        metadata_hashes: [...req.metadata_hashes],
      };
    case "list_nft":
      return {
        action: "list_nft",
        collection_id: req.collection_id,
        serial: req.serial,
        ask_micronoid: req.ask_micronoid,
        expiry_height: req.expiry_height,
      };
    case "transfer_nft":
      return {
        action: "transfer_nft",
        collection_id: req.collection_id,
        serial: req.serial,
        recipient: req.recipient,
      };
    case "burn_nft":
      return {
        action: "burn_nft",
        collection_id: req.collection_id,
        serial: req.serial,
      };
    case "buy_nft":
      return {
        action: "buy_nft",
        collection_id: req.collection_id,
        serial: req.serial,
        maximum_ask_micronoid: req.maximum_ask_micronoid,
      };
    case "cancel_listing":
      return {
        action: "cancel_listing",
        collection_id: req.collection_id,
        serial: req.serial,
      };
    case "create_token":
      return req.initial_buy_units !== undefined
        ? {
            action: "create_token",
            whole_tokens: req.whole_tokens,
            metadata_hash: req.metadata_hash,
            initial_buy_units: req.initial_buy_units,
          }
        : {
            action: "create_token",
            whole_tokens: req.whole_tokens,
            metadata_hash: req.metadata_hash,
          };
    case "transfer_token":
      return {
        action: "transfer_token",
        asset_id: req.asset_id,
        units: req.units,
        recipient: req.recipient,
      };
    case "burn_token":
      return {
        action: "burn_token",
        asset_id: req.asset_id,
        units: req.units,
      };
    case "trade":
      return {
        action: "trade",
        asset_id: req.asset_id,
        buy: req.buy,
        gross_input: req.gross_input,
        minimum_output: req.minimum_output ?? null,
        slippage_bps: req.slippage_bps ?? null,
        valid_until: req.valid_until ?? null,
      };
  }
}

/**
 * Convert a `NativeClientPlan` returned by `paranoid_prepareNativeIntent` into
 * the `NativeOperationPlan` expected by `parano1d-prover-wasm`.
 */
export function toProverOperationPlan(
  plan: NativeClientPlan,
): NativeOperationPlan {
  return {
    expected_chain: plan.chain_id,
    expected_parent_hash: plan.review.parent_hash,
    expected_request: canonicalNativeRequest(
      plan.review.request as NativeWalletRequest,
    ),
    maximum_fee_micronoid:
      plan.review.fee_limit_micronoid ?? plan.review.fee_micronoid,
    native_plan: plan,
  };
}

/**
 * Split metadata hashes into batches clamped strictly to `1..=NFT_BATCH_LIMIT` (128).
 */
export function chunkMetadataHashes(
  hashes: string[],
  requestedBatchSize: number = NFT_BATCH_LIMIT,
): string[][] {
  if (hashes.length === 0) {
    throw new Error("At least one metadata hash is required to build mint batches.");
  }

  const clamped = Math.min(
    NFT_BATCH_LIMIT,
    Math.max(1, Math.floor(requestedBatchSize)),
  );
  const batches: string[][] = [];
  for (let i = 0; i < hashes.length; i += clamped) {
    batches.push(hashes.slice(i, i + clamped));
  }
  return batches;
}

export async function fetchChainStatus(
  callRpcFn: CallRpcFn,
): Promise<ChainStatusInfo> {
  const [chainInfoRaw, protocolRaw] = await Promise.all([
    callRpcFn<Record<string, unknown>>("paranoid_getChainInfo", []),
    callRpcFn<Record<string, unknown>>("paranoid_getNativeProtocol", []),
  ]);

  let peerCount: number | undefined;
  try {
    const peerRaw = await callRpcFn<unknown>("paranoid_getPeerCount", []);
    if (typeof peerRaw === "number" && Number.isFinite(peerRaw)) {
      peerCount = peerRaw;
    } else if (
      typeof peerRaw === "object" &&
      peerRaw !== null &&
      "peer_count" in peerRaw &&
      typeof (peerRaw as Record<string, unknown>).peer_count === "number"
    ) {
      peerCount = (peerRaw as Record<string, unknown>).peer_count as number;
    }
  } catch {
    // Peer count is optional diagnostic metadata.
  }

  const chainInfo = chainInfoRaw ?? {};
  const protocol = protocolRaw ?? {};

  const heightRaw =
    chainInfo.height ?? chainInfo.block_height ?? chainInfo.blocks ?? 0;
  const bestHashRaw =
    chainInfo.best_hash ??
    chainInfo.best_block_hash ??
    chainInfo.hash ??
    chainInfo.tip_hash ??
    "";
  const batchLimitRaw = protocol.nft_batch_limit;

  return {
    height: typeof heightRaw === "number" ? heightRaw : Number(heightRaw) || 0,
    bestHash: typeof bestHashRaw === "string" ? bestHashRaw : "",
    ...(peerCount !== undefined ? { peerCount } : {}),
    activeAtNextBlock: Boolean(protocol.active_at_next_block),
    runtimeAvailable: Boolean(protocol.runtime_available),
    nftBatchLimit:
      typeof batchLimitRaw === "number" && batchLimitRaw > 0
        ? batchLimitRaw
        : NFT_BATCH_LIMIT,
  };
}

export async function fetchTxInfo(
  callRpcFn: CallRpcFn,
  txid: string,
): Promise<(TxInfo & { receipt_hex?: string; confirmed?: boolean; confirmations?: number }) | null> {
  const result = await callRpcFn<unknown>("paranoid_getTx", [txid]);
  if (!result || typeof result !== "object") {
    return null;
  }
  return result as TxInfo & {
    receipt_hex?: string;
    confirmed?: boolean;
    confirmations?: number;
  };
}

function isMethodNotFoundError(err: unknown): boolean {
  return err instanceof RpcClientError && err.classified.code === -32601;
}

function parseHeaderResult(raw: unknown): string | RpcBlockHeader | null {
  if (typeof raw === "string" && raw.length >= 424) {
    return raw;
  }
  if (raw && typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    if (typeof rec.header_hex === "string" && rec.header_hex.length >= 424) {
      return rec.header_hex;
    }
    if (typeof rec.hash === "string" && typeof rec.prev_hash === "string") {
      return raw as RpcBlockHeader;
    }
  }
  return null;
}

export async function fetchRawHeaderByHash(
  callRpcFn: CallRpcFn,
  hash: string,
): Promise<string | RpcBlockHeader> {
  const cleanHash = hash.trim().replace(/^0x/i, "").toLowerCase();
  try {
    const raw = await callRpcFn<unknown>("paranoid_getHeaderByHash", [cleanHash]);
    const parsed = parseHeaderResult(raw);
    if (parsed) {
      return parsed;
    }
  } catch (err) {
    if (!isMethodNotFoundError(err)) {
      throw err;
    }
  }

  const fallback = await callRpcFn<unknown>("paranoid_getBlockHeaderByHash", [cleanHash]);
  const parsedFallback = parseHeaderResult(fallback);
  if (parsedFallback) {
    return parsedFallback;
  }
  throw new Error(`Unable to fetch block header for hash ${cleanHash}.`);
}

export async function fetchRawHeaderHexByHeight(
  callRpcFn: CallRpcFn,
  height: number,
): Promise<string | RpcBlockHeader> {
  try {
    const raw = await callRpcFn<unknown>("paranoid_getHeaderByHeight", [height]);
    const parsed = parseHeaderResult(raw);
    if (parsed) {
      return parsed;
    }
  } catch (err) {
    if (!isMethodNotFoundError(err)) {
      throw err;
    }
  }

  const fallback = await callRpcFn<unknown>("paranoid_getBlockHeader", [height]);
  const parsedFallback = parseHeaderResult(fallback);
  if (parsedFallback) {
    return parsedFallback;
  }
  throw new Error(`Unable to fetch block header at height ${height}.`);
}

export async function fetchBlockDetails(
  callRpcFn: CallRpcFn,
  height: number,
): Promise<
  BlockDetailsInfo & {
    header?: { hash?: string; prev_hash?: string; height?: number };
    retained?: { transactions?: Array<Record<string, unknown>> };
  }
> {
  return callRpcFn("paranoid_getBlockDetails", [height]);
}

export async function verifyReceiptRpc(
  callRpcFn: CallRpcFn,
  receiptHex: string,
): Promise<ReceiptVerifyResult> {
  const clean = receiptHex.trim().replace(/^0x/i, "");
  return callRpcFn<ReceiptVerifyResult>("paranoid_verifyReceipt", [clean]);
}

function assertReceiptVerified(verify: ReceiptVerifyResult, txid: string): void {
  if (
    !verify ||
    verify.merkle_valid !== true ||
    verify.canonical !== true ||
    verify.confirmed !== true ||
    verify.error != null
  ) {
    const detail = verify?.error != null ? `: ${verify.error}` : "";
    throw new Error(
      `Receipt verification failed for ${txid} (merkle_valid=${Boolean(verify?.merkle_valid)}, canonical=${Boolean(verify?.canonical)}, confirmed=${Boolean(verify?.confirmed)})${detail}`,
    );
  }
  const summaryTxid = verify.authenticated_summary?.txid;
  if (
    typeof summaryTxid === "string" &&
    summaryTxid.trim().length > 0 &&
    summaryTxid.trim().toLowerCase() !== txid.trim().toLowerCase()
  ) {
    throw new Error(
      `Receipt verification txid mismatch for ${txid}: summary returned ${summaryTxid}`,
    );
  }
}

async function resolveHeaderBytes(
  headerOrHex: string | RpcBlockHeader,
  prover: ReceiptBuilderPort,
): Promise<Uint8Array> {
  if (typeof headerOrHex === "string") {
    return hexToBytes(headerOrHex);
  }
  return prover.headerFromRpc(headerOrHex);
}

/**
 * Construct and cryptographically verify a canonical `parano1d` inclusion receipt
 * with reorg-safe header-by-hash linkage. Always prefers full client-side assembly
 * when `authorizedIntentBytes` is provided, falling back to `txInfo.receipt_hex`
 * only if the block body is unavailable/pruned.
 */
export async function constructAndVerifyReceipt(params: {
  txid: string;
  stepKind: QueueStepKind;
  metadataHashes: string[];
  authorizedIntentBytes: Uint8Array;
  prover: ReceiptBuilderPort;
  callRpcFn: CallRpcFn;
  prefetchedTx?: (TxInfo & { receipt_hex?: string }) | null;
}): Promise<SavedReceiptRecord> {
  const {
    txid,
    stepKind,
    metadataHashes,
    authorizedIntentBytes,
    prover,
    callRpcFn,
    prefetchedTx,
  } = params;

  const txInfo = prefetchedTx ?? (await fetchTxInfo(callRpcFn, txid));
  if (!txInfo) {
    throw new Error(`Transaction ${txid} not found while building receipt.`);
  }

  const height =
    typeof txInfo.height === "number"
      ? txInfo.height
      : typeof (txInfo as unknown as Record<string, unknown>).block_height === "number"
        ? ((txInfo as unknown as Record<string, unknown>).block_height as number)
        : 0;
  if (!Number.isInteger(height) || height < 1) {
    throw new Error(`Transaction ${txid} does not have a valid confirmed height.`);
  }

  const fallbackVerifyTxReceipt = async (): Promise<SavedReceiptRecord> => {
    const cleanHex = txInfo.receipt_hex!.trim().replace(/^0x/i, "").toLowerCase();
    const verify = await verifyReceiptRpc(callRpcFn, cleanHex);
    assertReceiptVerified(verify, txid);
    const summary = verify.authenticated_summary;
    return {
      txid,
      stepKind,
      receiptHex: cleanHex,
      checkedHeight: summary?.claimed_height ?? height,
      txIndex: summary?.tx_index ?? txInfo.tx_position ?? 0,
      txCount: summary?.tx_count ?? 1,
      verified: true,
      metadataHashes: [...metadataHashes],
    };
  };

  if (
    authorizedIntentBytes.byteLength === 0 &&
    typeof txInfo.receipt_hex === "string" &&
    txInfo.receipt_hex.length > 0
  ) {
    return fallbackVerifyTxReceipt();
  }

  const txBlockHash =
    typeof txInfo.block_hash === "string" && txInfo.block_hash.trim().length > 0
      ? txInfo.block_hash.trim().replace(/^0x/i, "").toLowerCase()
      : undefined;

  // Step 1: Fetch block header by block_hash (fallback to height only if missing or -32601).
  let headerRaw: string | RpcBlockHeader;
  if (txBlockHash) {
    try {
      headerRaw = await fetchRawHeaderByHash(callRpcFn, txBlockHash);
    } catch (err) {
      if (!isMethodNotFoundError(err)) {
        throw err;
      }
      headerRaw = await fetchRawHeaderHexByHeight(callRpcFn, height);
    }
  } else {
    headerRaw = await fetchRawHeaderHexByHeight(callRpcFn, height);
  }

  if (
    typeof headerRaw !== "string" &&
    typeof headerRaw.hash === "string" &&
    txBlockHash &&
    headerRaw.hash.toLowerCase() !== txBlockHash
  ) {
    throw new Error(
      `Reorg mismatch: block header hash ${headerRaw.hash} does not match tx block_hash ${txBlockHash}.`,
    );
  }

  const headerBytes = await resolveHeaderBytes(headerRaw, prover);

  // Step 2: Resolve expectedPrevHash and fetch parent header by hash (fallback to height - 1 only if missing or -32601).
  const expectedPrevHash =
    typeof headerRaw !== "string" &&
    typeof headerRaw.prev_hash === "string" &&
    headerRaw.prev_hash.length > 0
      ? headerRaw.prev_hash.trim().replace(/^0x/i, "").toLowerCase()
      : headerBytes.byteLength >= 32
        ? bytesToHexLower(headerBytes.slice(0, 32))
        : undefined;

  let parentRaw: string | RpcBlockHeader;
  if (expectedPrevHash) {
    try {
      parentRaw = await fetchRawHeaderByHash(callRpcFn, expectedPrevHash);
    } catch (err) {
      if (!isMethodNotFoundError(err)) {
        throw err;
      }
      parentRaw = await fetchRawHeaderHexByHeight(callRpcFn, height - 1);
    }
  } else {
    parentRaw = await fetchRawHeaderHexByHeight(callRpcFn, height - 1);
  }

  if (typeof parentRaw !== "string") {
    if (
      typeof parentRaw.hash === "string" &&
      expectedPrevHash &&
      parentRaw.hash.toLowerCase() !== expectedPrevHash
    ) {
      throw new Error(
        `Parent hash mismatch: fetched ${parentRaw.hash}, expected ${expectedPrevHash}.`,
      );
    }
    if (
      typeof headerRaw !== "string" &&
      typeof parentRaw.height === "number" &&
      typeof headerRaw.height === "number" &&
      parentRaw.height + 1 !== headerRaw.height
    ) {
      throw new Error(
        `Parent height mismatch: parent height ${parentRaw.height} + 1 !== header height ${headerRaw.height}.`,
      );
    }
  }

  const parentBytes = await resolveHeaderBytes(parentRaw, prover);

  // Step 3: Fetch block details with reorg guard & exact tx_position check.
  let blockDetails: Awaited<ReturnType<typeof fetchBlockDetails>> | null = null;
  try {
    blockDetails = await fetchBlockDetails(callRpcFn, height);
  } catch (err) {
    if (typeof txInfo.receipt_hex === "string" && txInfo.receipt_hex.length > 0) {
      return fallbackVerifyTxReceipt();
    }
    throw err;
  }

  const detailsHash =
    typeof blockDetails?.header?.hash === "string" && blockDetails.header.hash.length > 0
      ? blockDetails.header.hash
      : typeof blockDetails?.hash === "string" && blockDetails.hash.length > 0
        ? blockDetails.hash
        : undefined;

  if (detailsHash && txBlockHash && detailsHash.toLowerCase() !== txBlockHash) {
    throw new Error(
      `Reorg mismatch: block details hash ${detailsHash} does not match tx block_hash ${txBlockHash}.`,
    );
  }

  const rawTxs =
    (Array.isArray(blockDetails?.retained?.transactions)
      ? blockDetails.retained!.transactions
      : Array.isArray(blockDetails?.transactions)
        ? (blockDetails.transactions as unknown as Array<Record<string, unknown>>)
        : []) ?? [];

  if (rawTxs.length === 0) {
    if (typeof txInfo.receipt_hex === "string" && txInfo.receipt_hex.length > 0) {
      return fallbackVerifyTxReceipt();
    }
    throw new Error(`Block details at height ${height} contained no transactions.`);
  }

  const sortedTxs = [...rawTxs].sort((a, b) => {
    const pa =
      typeof a.position === "number"
        ? a.position
        : typeof a.tx_position === "number"
          ? a.tx_position
          : 0;
    const pb =
      typeof b.position === "number"
        ? b.position
        : typeof b.tx_position === "number"
          ? b.tx_position
          : 0;
    return pa - pb;
  });

  const txHashes = sortedTxs
    .map((tx) =>
      typeof tx.txid === "string"
        ? tx.txid
        : typeof tx.tx_hash === "string"
          ? tx.tx_hash
          : "",
    )
    .filter((h) => h.length > 0);

  if (txHashes.length === 0) {
    throw new Error(`Block details at height ${height} had no valid tx hashes.`);
  }

  const lowerTxid = txid.toLowerCase();
  let txIndex: number;
  if (typeof txInfo.tx_position === "number") {
    const atPos = txHashes[txInfo.tx_position];
    if (!atPos || atPos.toLowerCase() !== lowerTxid) {
      throw new Error(
        `Transaction mismatch at tx_position ${txInfo.tx_position}: expected ${txid}, found ${atPos ?? "missing"}.`,
      );
    }
    txIndex = txInfo.tx_position;
  } else {
    txIndex = txHashes.findIndex((h) => h.toLowerCase() === lowerTxid);
    if (txIndex < 0) {
      throw new Error(`Transaction ${txid} not found in block ${height} tx list.`);
    }
  }

  const receiptBytes = await prover.buildReceipt(
    headerBytes,
    parentBytes,
    authorizedIntentBytes,
    txIndex,
    txHashes,
  );
  const receiptHex = bytesToHexLower(receiptBytes);

  const verify = await verifyReceiptRpc(callRpcFn, receiptHex);
  assertReceiptVerified(verify, txid);

  return {
    txid,
    stepKind,
    receiptHex,
    checkedHeight: verify.authenticated_summary?.claimed_height ?? height,
    txIndex,
    txCount: txHashes.length,
    verified: true,
    metadataHashes: [...metadataHashes],
  };
}
