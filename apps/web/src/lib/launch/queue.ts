import {
  NFT_BATCH_LIMIT,
  type NativeWalletRequest,
  type TxInfo,
} from "@pylon-launchpad/shared";
import type { NativeClientPlan, ProverClient } from "parano1d-prover-wasm";
import { hexToBytes, publishMediaBatch } from "./media.js";
import {
  RpcClientError,
  canonicalNativeRequest,
  chunkMetadataHashes,
  constructAndVerifyReceipt,
  toProverOperationPlan,
  type CallRpcFn,
} from "./rpc.js";
import type {
  LaunchQueueResult,
  ListingOptions,
  MediaAssetBytes,
  MediaPublishRecord,
  PublishMediaFn,
  QueueStep,
  ReceiptBuilderPort,
  SavedReceiptRecord,
  WalletCredentials,
} from "./types.js";
import { parseNoidToMicronoid } from "./wallet.js";

const NOIDNT21_HEX_PREFIX = "4e4f49444e543231";
const NOIDTO21_HEX_PREFIX = "4e4f4944544f3231";
const DEFAULT_EXPIRY_OFFSET_BLOCKS = 1_000;

function isAuthorizedIntentHex(hex: string): boolean {
  const lower = hex.trim().toLowerCase();
  return (
    lower.startsWith(NOIDNT21_HEX_PREFIX) ||
    lower.startsWith(NOIDTO21_HEX_PREFIX)
  );
}

function resolveListingSerials(
  listing: ListingOptions,
  totalSupply: number,
): number[] {
  if (listing.editions === "first") {
    return totalSupply >= 1 ? [1] : [];
  }
  if (listing.editions === "all") {
    return Array.from({ length: totalSupply }, (_, i) => i + 1);
  }
  const unique = new Set<number>();
  for (const s of listing.editions) {
    if (Number.isInteger(s) && s >= 1 && s <= totalSupply) {
      unique.add(s);
    }
  }
  return [...unique].sort((a, b) => a - b);
}

export function buildLaunchQueueSteps(params: {
  collectionName: string;
  collectionMetadataHash: string;
  editionMetadataHashes: string[];
  totalSupply: number;
  batchSize?: number;
  collectionId?: string;
  listing?: ListingOptions;
  currentHeight?: number;
}): QueueStep[] {
  const {
    collectionName,
    collectionMetadataHash,
    editionMetadataHashes,
    totalSupply,
    batchSize = NFT_BATCH_LIMIT,
    collectionId,
    listing,
    currentHeight,
  } = params;

  const steps: QueueStep[] = [];

  steps.push({
    id: "step-create-collection",
    kind: "create_collection",
    label: `Create collection "${collectionName}"`,
    status: "pending",
    retries: 0,
    metadataHashes: [collectionMetadataHash],
    maximumItems: String(totalSupply),
    ...(collectionId ? { collectionId } : {}),
  });

  if (editionMetadataHashes.length > 0) {
    const batches = chunkMetadataHashes(editionMetadataHashes, batchSize);
    let nextSerial = 1;
    batches.forEach((hashes, idx) => {
      const serials = hashes.map((_, offset) => nextSerial + offset);
      nextSerial += hashes.length;
      steps.push({
        id: `step-mint-batch-${idx + 1}`,
        kind: "mint_nfts",
        label: `Mint batch ${idx + 1} (${hashes.length} NFT${hashes.length === 1 ? "" : "s"})`,
        status: "pending",
        retries: 0,
        serials,
        metadataHashes: hashes,
        ...(collectionId ? { collectionId } : {}),
      });
    });
  }

  if (listing?.enabled) {
    const askMicronoid = parseNoidToMicronoid(listing.priceNoid);
    const offset =
      Number.isFinite(listing.expiryOffsetBlocks) &&
      listing.expiryOffsetBlocks > 0
        ? Math.floor(listing.expiryOffsetBlocks)
        : DEFAULT_EXPIRY_OFFSET_BLOCKS;
    const expiryHeight =
      typeof currentHeight === "number" && currentHeight > 0
        ? Math.floor(currentHeight) + offset
        : offset;

    const serials = resolveListingSerials(listing, totalSupply);
    for (const serial of serials) {
      steps.push({
        id: `step-list-${serial}`,
        kind: "list_nft",
        label: `List #${serial} for ${listing.priceNoid.trim()} NOID`,
        status: "pending",
        retries: 0,
        serials: [serial],
        askMicronoid,
        expiryHeight,
        ...(collectionId ? { collectionId } : {}),
      });
    }
  }

  return steps;
}

function buildStepRequest(
  step: QueueStep,
  collectionId: string | undefined,
): NativeWalletRequest {
  switch (step.kind) {
    case "create_collection": {
      const metadataHash = step.metadataHashes?.[0];
      if (!metadataHash) {
        throw new Error(`Step "${step.id}" is missing collection metadata hash.`);
      }
      return canonicalNativeRequest({
        action: "create_collection",
        maximum_items: step.maximumItems ?? "1",
        metadata_hash: metadataHash,
      });
    }
    case "mint_nfts": {
      if (!collectionId) {
        throw new Error(`Step "${step.id}" requires a confirmed collection ID.`);
      }
      const hashes = step.metadataHashes ?? [];
      if (hashes.length === 0) {
        throw new Error(`Step "${step.id}" has no metadata hashes to mint.`);
      }
      return canonicalNativeRequest({
        action: "mint_nfts",
        collection_id: collectionId,
        metadata_hashes: hashes,
      });
    }
    case "list_nft": {
      if (!collectionId) {
        throw new Error(`Step "${step.id}" requires a confirmed collection ID.`);
      }
      const serial = step.serials?.[0];
      if (!serial) {
        throw new Error(`Step "${step.id}" is missing NFT serial number.`);
      }
      if (!step.askMicronoid) {
        throw new Error(`Step "${step.id}" is missing listing price in micronoid.`);
      }
      return canonicalNativeRequest({
        action: "list_nft",
        collection_id: collectionId,
        serial: String(serial),
        ask_micronoid: step.askMicronoid,
        expiry_height: step.expiryHeight ?? DEFAULT_EXPIRY_OFFSET_BLOCKS,
      });
    }
  }
}

function isTxConfirmed(tx: unknown): boolean {
  if (!tx || typeof tx !== "object") {
    return false;
  }
  const rec = tx as Record<string, unknown>;
  if (rec.confirmed === true) {
    return true;
  }
  if (typeof rec.confirmations === "number" && rec.confirmations >= 1) {
    return true;
  }
  if (typeof rec.height === "number" && rec.height > 0) {
    return true;
  }
  if (typeof rec.block_height === "number" && rec.block_height > 0) {
    return true;
  }
  return false;
}

function extractCollectionIdFromTx(tx: unknown): string | undefined {
  if (!tx || typeof tx !== "object") {
    return undefined;
  }
  const rec = tx as Record<string, unknown>;
  return typeof rec.collection_id === "string" && rec.collection_id.length > 0
    ? rec.collection_id
    : undefined;
}

function cloneSteps(steps: QueueStep[]): QueueStep[] {
  return steps.map((step) => ({
    ...step,
    ...(step.serials ? { serials: [...step.serials] } : {}),
    ...(step.metadataHashes ? { metadataHashes: [...step.metadataHashes] } : {}),
  }));
}

function cloneReceipts(receipts: SavedReceiptRecord[]): SavedReceiptRecord[] {
  return receipts.map((r) => ({ ...r, metadataHashes: [...r.metadataHashes] }));
}

function clonePublishQueue(records: MediaPublishRecord[]): MediaPublishRecord[] {
  return records.map((r) => ({ ...r }));
}

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function makePublishRecordsForStep(params: {
  step: QueueStep;
  receipt: SavedReceiptRecord;
  mediaAssetsByHash: Record<string, MediaAssetBytes>;
}): MediaPublishRecord[] {
  const { step, receipt, mediaAssetsByHash } = params;
  const hashes = step.metadataHashes ?? [];
  const records: MediaPublishRecord[] = [];

  for (let i = 0; i < hashes.length; i += 1) {
    const metadataHash = hashes[i]!;
    const asset = mediaAssetsByHash[metadataHash];
    const kind = step.kind === "create_collection" ? "collection" : "nft";
    const editionId = asset?.editionId ?? step.serials?.[i];
    const imageHash = asset?.imageHash;
    records.push({
      id: kind === "collection" ? `pub-collection-${metadataHash.slice(0, 12)}` : `pub-nft-${editionId ?? i + 1}-${metadataHash.slice(0, 8)}`,
      kind,
      ...(editionId !== undefined ? { editionId } : {}),
      metadataHash,
      ...(imageHash ? { imageHash } : {}),
      txid: receipt.txid,
      receiptHex: receipt.receiptHex,
      checkedHeight: receipt.checkedHeight,
      status: "pending",
      attempts: 0,
      metadataUrl: `/api/media/metadata/${metadataHash}.json`,
      ...(imageHash ? { imageUrl: `/api/media/images/${imageHash}.png` } : {}),
    });
  }

  return records;
}

export async function runLaunchQueue(params: {
  steps: QueueStep[];
  prover: Pick<ProverClient, "proveNativeIntent" | "proveNativeIntentFromMaster"> &
    Partial<ReceiptBuilderPort>;
  wallet: WalletCredentials;
  callRpcFn: CallRpcFn;
  onUpdate?: (steps: QueueStep[]) => void;
  onPersistSession?: (state: {
    collectionId?: string;
    steps: QueueStep[];
    receipts: SavedReceiptRecord[];
    publishQueue: MediaPublishRecord[];
  }) => Promise<void> | void;
  publishFn?: PublishMediaFn;
  mediaAssetsByHash?: Record<string, MediaAssetBytes>;
  onPublishUpdate?: (records: MediaPublishRecord[]) => void;
  onReceiptSaved?: (receipts: SavedReceiptRecord[]) => void;
  initialReceipts?: SavedReceiptRecord[];
  initialPublishQueue?: MediaPublishRecord[];
  maxTipRetries?: number;
  pollIntervalMs?: number;
  maxPollAttempts?: number;
  publishMaxRetries?: number;
  publishBaseDelayMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
  initialCollectionId?: string;
}): Promise<LaunchQueueResult> {
  const {
    prover,
    wallet,
    callRpcFn,
    onUpdate,
    onPersistSession,
    publishFn,
    mediaAssetsByHash,
    onPublishUpdate,
    onReceiptSaved,
    initialReceipts = [],
    initialPublishQueue = [],
    maxTipRetries = 3,
    pollIntervalMs = 5_000,
    maxPollAttempts = 12,
    publishMaxRetries = 3,
    publishBaseDelayMs = 250,
    sleepFn = defaultSleep,
    initialCollectionId,
  } = params;

  const steps = cloneSteps(params.steps);
  const receipts = cloneReceipts(initialReceipts);
  let publishQueue = clonePublishQueue(initialPublishQueue);
  let collectionId = initialCollectionId;

  const emitSteps = (): void => {
    onUpdate?.(cloneSteps(steps));
  };

  const persist = async (): Promise<void> => {
    await onPersistSession?.({
      ...(collectionId ? { collectionId } : {}),
      steps: cloneSteps(steps),
      receipts: cloneReceipts(receipts),
      publishQueue: clonePublishQueue(publishQueue),
    });
  };

  for (const step of steps) {
    if (step.status === "confirmed") {
      if (step.kind === "create_collection" && step.collectionId) {
        collectionId = step.collectionId;
      }
      continue;
    }

    let stepConfirmed = false;
    let tipRetriesUsed = 0;

    while (!stepConfirmed) {
      try {
        step.status = "preparing";
        step.error = undefined;
        step.errorKind = undefined;
        emitSteps();

        const proto = await callRpcFn<Record<string, unknown>>(
          "paranoid_getNativeProtocol",
          [],
        );
        if (!proto?.active_at_next_block || !proto?.runtime_available) {
          throw new Error(
            "Parano1d native protocol is not active on this node yet.",
          );
        }

        const request = buildStepRequest(step, collectionId);
        const plan = await callRpcFn<NativeClientPlan>(
          "paranoid_prepareNativeIntent",
          [wallet.address, request, null],
        );

        step.status = "proving";
        emitSteps();

        const operationPlan = toProverOperationPlan(plan);
        const proveResult =
          wallet.mode === "master"
            ? await prover.proveNativeIntentFromMaster(
                wallet.secret,
                wallet.addressIndex,
                operationPlan,
              )
            : await prover.proveNativeIntent(wallet.secret, operationPlan);

        if (!isAuthorizedIntentHex(proveResult.authorized_intent_hex)) {
          throw new Error(
            "Prover returned an invalid intent magic (expected NOIDNT21 or NOIDTO21).",
          );
        }

        const authorizedIntentHex = proveResult.authorized_intent_hex;
        const authorizedIntentBytes = hexToBytes(authorizedIntentHex);
        step.provingMs = proveResult.proving_ms;
        step.authorizedIntentHex = authorizedIntentHex;
        step.status = "submitting";
        emitSteps();

        // Save-first persistence STRICTLY BEFORE broadcasting create_collection or mint_nfts!
        if (step.kind === "create_collection" || step.kind === "mint_nfts") {
          await persist();
        }

        const txid = await callRpcFn<string>("paranoid_submitTxIntent", [
          authorizedIntentHex,
        ]);
        step.txid = txid;

        if (plan.review.collection_id) {
          collectionId = plan.review.collection_id;
          step.collectionId = collectionId;
        } else if (collectionId) {
          step.collectionId = collectionId;
        }

        step.status = "confirming";
        emitSteps();
        await persist();

        let confirmed = false;
        let confirmedTx: (TxInfo & { receipt_hex?: string }) | null = null;
        const attempts = Math.max(1, maxPollAttempts);
        for (let poll = 0; poll < attempts; poll += 1) {
          if (poll > 0) {
            await sleepFn(pollIntervalMs);
          }
          const tx = await callRpcFn<unknown>("paranoid_getTx", [txid]);
          if (isTxConfirmed(tx)) {
            confirmedTx = tx as TxInfo & { receipt_hex?: string };
            const fromTx = extractCollectionIdFromTx(tx);
            if (fromTx) {
              collectionId = fromTx;
              step.collectionId = fromTx;
            }
            confirmed = true;
            break;
          }
        }

        if (!confirmed) {
          throw new Error(
            `Transaction ${txid} submitted but not confirmed after ${attempts} polls.`,
          );
        }

        step.status = "confirmed";
        step.lastErrorCode = null;
        stepConfirmed = true;
        emitSteps();
        await persist();

        // Post-confirmation receipt building & parano1d-media publishing.
        // CRITICAL: Never mark the confirmed on-chain tx failed or re-broadcast it
        // if receipt construction or media publishing fails!
        if (
          (step.kind === "create_collection" || step.kind === "mint_nfts") &&
          typeof prover.buildReceipt === "function" &&
          typeof prover.headerFromRpc === "function"
        ) {
          const hashes = step.metadataHashes ?? [];
          try {
            const receipt = await constructAndVerifyReceipt({
              txid,
              stepKind: step.kind,
              metadataHashes: hashes,
              authorizedIntentBytes,
              prover: {
                buildReceipt: prover.buildReceipt.bind(prover),
                headerFromRpc: prover.headerFromRpc.bind(prover),
              },
              callRpcFn,
              prefetchedTx: confirmedTx,
            });
            receipts.push(receipt);
            onReceiptSaved?.(cloneReceipts(receipts));
            await persist();

            if (publishFn && mediaAssetsByHash) {
              const newRecords = makePublishRecordsForStep({
                step,
                receipt,
                mediaAssetsByHash,
              });
              const startIndex = publishQueue.length;
              publishQueue = [...publishQueue, ...newRecords];
              onPublishUpdate?.(clonePublishQueue(publishQueue));
              await persist();

              const updatedBatch = await publishMediaBatch({
                records: newRecords,
                assetsByHash: mediaAssetsByHash,
                publishFn,
                maxRetries: publishMaxRetries,
                baseDelayMs: publishBaseDelayMs,
                sleepFn,
                onRecordUpdate: async (batchSnapshot) => {
                  for (let k = 0; k < batchSnapshot.length; k += 1) {
                    publishQueue[startIndex + k] = batchSnapshot[k]!;
                  }
                  onPublishUpdate?.(clonePublishQueue(publishQueue));
                  await persist();
                },
              });

              for (let k = 0; k < updatedBatch.length; k += 1) {
                publishQueue[startIndex + k] = updatedBatch[k]!;
              }
              onPublishUpdate?.(clonePublishQueue(publishQueue));
              await persist();
            }
          } catch (postErr) {
            const message =
              postErr instanceof Error ? postErr.message : String(postErr);
            // Record pending/failed entries cleanly without failing the confirmed tx.
            if (publishFn && mediaAssetsByHash) {
              for (const hash of hashes) {
                if (!publishQueue.some((p) => p.metadataHash === hash && p.txid === txid)) {
                  publishQueue.push({
                    id: `${step.kind === "create_collection" ? "pub-collection" : "pub-nft"}-${hash.slice(0, 12)}`,
                    kind: step.kind === "create_collection" ? "collection" : "nft",
                    metadataHash: hash,
                    txid,
                    receiptHex: "",
                    status: "failed",
                    attempts: 0,
                    lastError: message,
                    metadataUrl: `/api/media/metadata/${hash}.json`,
                  });
                }
              }
              onPublishUpdate?.(clonePublishQueue(publishQueue));
            }
            await persist();
          }
        }
      } catch (err) {
        const isTipChanged =
          err instanceof RpcClientError &&
          err.classified.kind === "tip_changed";

        if (isTipChanged && tipRetriesUsed < maxTipRetries) {
          tipRetriesUsed += 1;
          step.retries += 1;
          step.status = "retrying";
          step.lastErrorCode = err.classified.code;
          step.errorKind = err.classified.kind;
          step.error = err.classified.message;
          emitSteps();
          continue;
        }

        step.status = "failed";
        if (err instanceof RpcClientError) {
          step.error = err.classified.message;
          step.errorKind = err.classified.kind;
          step.lastErrorCode = err.classified.code;
        } else {
          step.error = err instanceof Error ? err.message : String(err);
          step.errorKind = "local";
          step.lastErrorCode = null;
        }
        emitSteps();
        await persist();

        return {
          ok: false,
          steps,
          ...(collectionId ? { collectionId } : {}),
          completedCount: steps.filter((s) => s.status === "confirmed").length,
          failedStepId: step.id,
          receipts,
          publishQueue,
        };
      }
    }
  }

  return {
    ok: true,
    steps,
    ...(collectionId ? { collectionId } : {}),
    completedCount: steps.filter((s) => s.status === "confirmed").length,
    receipts,
    publishQueue,
  };
}
