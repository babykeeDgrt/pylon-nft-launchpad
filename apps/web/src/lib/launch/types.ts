import type {
  MediaPublishRequest,
  MediaPublishResponse,
} from "@pylon-launchpad/shared";
import type { RpcBlockHeader } from "parano1d-prover-wasm";

export type WalletMode = "master" | "spend";

/**
 * In-memory ONLY wallet credentials.
 * NEVER persist to storage, log, or transmit to `apps/server`.
 */
export interface WalletCredentials {
  mode: WalletMode;
  secret: Uint8Array;
  addressIndex: number;
  address: string;
}

export interface ChainStatusInfo {
  height: number;
  bestHash: string;
  peerCount?: number;
  activeAtNextBlock: boolean;
  runtimeAvailable: boolean;
  nftBatchLimit: number;
  tipChanged?: boolean;
}

export type MediaPublishItemStatus =
  | "pending"
  | "publishing"
  | "published"
  | "failed";

export interface MediaPublishRecord {
  id: string;
  kind: "collection" | "nft";
  editionId?: number;
  metadataHash: string;
  imageHash?: string;
  txid: string;
  receiptHex: string;
  checkedHeight?: number;
  status: MediaPublishItemStatus;
  deduplicated?: boolean;
  attempts: number;
  lastError?: string;
  metadataUrl: string;
  imageUrl?: string;
}

export interface SavedReceiptRecord {
  txid: string;
  stepKind: QueueStepKind;
  receiptHex: string;
  checkedHeight: number;
  txIndex: number;
  txCount: number;
  verified: boolean;
  metadataHashes: string[];
}

export interface ReceiptBuilderPort {
  buildReceipt(
    headerBytes: Uint8Array,
    parentBytes: Uint8Array,
    intentBytes: Uint8Array,
    index: number,
    hashes: string[],
  ): Promise<Uint8Array>;
  headerFromRpc(rpcHeader: RpcBlockHeader | string): Promise<Uint8Array>;
}

export interface MediaAssetBytes {
  manifestBytes: Uint8Array;
  imageBytes?: Uint8Array;
  imageHash?: string;
  editionId?: number;
}

export interface PublishMediaResult {
  status: number;
  ok: boolean;
  body?: MediaPublishResponse | Record<string, unknown> | string;
  deduplicated?: boolean;
  retryable?: boolean;
  error?: string;
}

export type PublishMediaFn = (
  payload: MediaPublishRequest,
) => Promise<PublishMediaResult>;

/**
 * Save-first launch session persisted in IndexedDB.
 * Strictly contains NO wallet secrets or private keys.
 */
export interface LaunchSessionSnapshot {
  id: string;
  collectionName: string;
  collectionMetadataHash?: string;
  collectionManifestBytes?: Uint8Array;
  collectionImageBytes?: Uint8Array;
  collectionId?: string;
  editions: Array<{
    edition: number;
    name: string;
    metadataHash: string;
    imageHash: string;
    manifestBytes: Uint8Array;
    imageBytes: Uint8Array;
  }>;
  steps: QueueStep[];
  receipts: SavedReceiptRecord[];
  publishQueue: MediaPublishRecord[];
  savedAt: string;
  updatedAt: string;
}

export type QueueStepKind = "create_collection" | "mint_nfts" | "list_nft";

export type QueueStepStatus =
  | "pending"
  | "preparing"
  | "proving"
  | "submitting"
  | "confirming"
  | "confirmed"
  | "retrying"
  | "failed";

export interface ListingOptions {
  enabled: boolean;
  priceNoid: string;
  expiryOffsetBlocks: number;
  editions: "all" | "first" | number[];
}

export interface QueueStep {
  id: string;
  kind: QueueStepKind;
  label: string;
  status: QueueStepStatus;
  retries: number;
  txid?: string;
  collectionId?: string;
  serials?: number[];
  metadataHashes?: string[];
  /** Public `NOIDNT21`/`NOIDTO21` wire intent hex saved before broadcast (never wallet secrets). */
  authorizedIntentHex?: string;
  /** Optional launch parameters carried on the step for clean resume. */
  maximumItems?: string;
  askMicronoid?: string;
  expiryHeight?: number;
  provingMs?: number;
  error?: string;
  errorKind?: string;
  lastErrorCode?: number | null;
}

export interface LaunchQueueResult {
  ok: boolean;
  steps: QueueStep[];
  collectionId?: string;
  completedCount: number;
  failedStepId?: string;
  receipts: SavedReceiptRecord[];
  publishQueue: MediaPublishRecord[];
}
