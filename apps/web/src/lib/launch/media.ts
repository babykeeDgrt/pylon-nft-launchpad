import type { MediaPublishRequest } from "@pylon-launchpad/shared";
import { strToU8, zipSync } from "fflate";
import type { GeneratedAssetPack } from "../generator/types.js";
import type {
  MediaAssetBytes,
  MediaPublishRecord,
  PublishMediaFn,
  PublishMediaResult,
  SavedReceiptRecord,
} from "./types.js";

const RETRYABLE_HTTP_STATUSES = new Set([429, 502, 503, 504]);

export function bytesToHexLower(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  const cleaned = hex.trim().replace(/^0x/i, "");
  if (cleaned.length === 0 || cleaned.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(cleaned)) {
    throw new Error("Invalid hexadecimal byte string.");
  }
  const out = new Uint8Array(cleaned.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(cleaned.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractErrorMessage(res: PublishMediaResult): string {
  if (res.error) {
    return res.error;
  }
  if (res.body && typeof res.body === "object") {
    const rec = res.body as Record<string, unknown>;
    if (typeof rec.error === "string" && rec.error.length > 0) {
      return rec.error;
    }
    if (typeof rec.message === "string" && rec.message.length > 0) {
      return rec.message;
    }
  }
  if (typeof res.body === "string" && res.body.length > 0) {
    return res.body;
  }
  return `Media publish failed (HTTP ${res.status})`;
}

function isDeduplicatedResponse(res: PublishMediaResult): boolean {
  if (res.deduplicated === true || res.status === 409) {
    return true;
  }
  if (res.body && typeof res.body === "object") {
    const rec = res.body as Record<string, unknown>;
    if (rec.deduplicated === true || rec.status === "already_published" || rec.status === "duplicate") {
      return true;
    }
  }
  return false;
}

function extractCheckedHeight(res: PublishMediaResult): number | undefined {
  if (res.body && typeof res.body === "object") {
    const rec = res.body as Record<string, unknown>;
    if (typeof rec.checked_height === "number" && rec.checked_height > 0) {
      return rec.checked_height;
    }
  }
  return undefined;
}

/**
 * Construct a strict schema 1 `parano1d-media` `POST /publish` payload.
 */
export function buildMediaPublishPayload(params: {
  metadataHash: string;
  manifestBytes: Uint8Array;
  imageBytes?: Uint8Array;
  receiptHex: string;
}): MediaPublishRequest {
  const receiptHex = params.receiptHex.trim().replace(/^0x/i, "").toLowerCase();
  const payload: MediaPublishRequest = {
    schema: 1,
    metadata_hash: params.metadataHash.trim().toLowerCase(),
    manifest_hex: bytesToHexLower(params.manifestBytes),
    receipt_hex: receiptHex,
  };
  if (params.imageBytes && params.imageBytes.byteLength > 0) {
    payload.image_hex = bytesToHexLower(params.imageBytes);
  }
  return payload;
}

export async function publishMediaItem(params: {
  record: MediaPublishRecord;
  manifestBytes: Uint8Array;
  imageBytes?: Uint8Array;
  publishFn: PublishMediaFn;
  maxRetries?: number;
  baseDelayMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
}): Promise<MediaPublishRecord> {
  const {
    manifestBytes,
    imageBytes,
    publishFn,
    maxRetries = 3,
    baseDelayMs = 250,
    sleepFn = defaultSleep,
  } = params;

  const record: MediaPublishRecord = { ...params.record };
  const payload = buildMediaPublishPayload({
    metadataHash: record.metadataHash,
    manifestBytes,
    imageBytes,
    receiptHex: record.receiptHex,
  });

  const maxAttempts = Math.max(1, maxRetries + 1);
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    record.attempts += 1;
    record.status = "publishing";
    record.lastError = undefined;

    try {
      const res = await publishFn(payload);
      if (isDeduplicatedResponse(res)) {
        const checkedHeight = extractCheckedHeight(res);
        record.status = "published";
        record.deduplicated = true;
        if (checkedHeight !== undefined) {
          record.checkedHeight = checkedHeight;
        }
        return record;
      }

      if (res.ok && res.status >= 200 && res.status < 300) {
        const checkedHeight = extractCheckedHeight(res);
        record.status = "published";
        record.deduplicated = false;
        if (checkedHeight !== undefined) {
          record.checkedHeight = checkedHeight;
        }
        return record;
      }

      const retryable =
        res.retryable === true || RETRYABLE_HTTP_STATUSES.has(res.status);
      record.lastError = extractErrorMessage(res);

      if (retryable && attempt < maxAttempts) {
        await sleepFn(baseDelayMs * 2 ** (attempt - 1));
        continue;
      }

      record.status = "failed";
      return record;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      record.lastError = message;
      const errRetryable =
        typeof err === "object" &&
        err !== null &&
        "retryable" in err &&
        (err as { retryable?: boolean }).retryable === false
          ? false
          : true;

      if (errRetryable && attempt < maxAttempts) {
        await sleepFn(baseDelayMs * 2 ** (attempt - 1));
        continue;
      }

      record.status = "failed";
      return record;
    }
  }

  record.status = "failed";
  return record;
}

export async function publishMediaBatch(params: {
  records: MediaPublishRecord[];
  assetsByHash: Record<string, MediaAssetBytes>;
  publishFn: PublishMediaFn;
  onRecordUpdate?: (records: MediaPublishRecord[]) => void | Promise<void>;
  maxRetries?: number;
  baseDelayMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
}): Promise<MediaPublishRecord[]> {
  const {
    assetsByHash,
    publishFn,
    onRecordUpdate,
    maxRetries,
    baseDelayMs,
    sleepFn,
  } = params;

  const list = params.records.map((r) => ({ ...r }));
  const emit = async (): Promise<void> => {
    await onRecordUpdate?.(list.map((r) => ({ ...r })));
  };

  for (let i = 0; i < list.length; i += 1) {
    const item = list[i]!;
    if (item.status === "published") {
      continue;
    }
    const assets = assetsByHash[item.metadataHash];
    if (!assets) {
      list[i] = {
        ...item,
        status: "failed",
        lastError: `Missing local manifest/image bytes for metadata hash ${item.metadataHash}`,
      };
      await emit();
      continue;
    }

    list[i] = { ...item, status: "publishing" };
    await emit();

    const updated = await publishMediaItem({
      record: item,
      manifestBytes: assets.manifestBytes,
      imageBytes: assets.imageBytes,
      publishFn,
      maxRetries,
      baseDelayMs,
      sleepFn,
    });
    list[i] = updated;
    await emit();
  }

  return list;
}

/**
 * Retry ONLY `"pending"` or `"failed"` publish records using saved `receiptHex`
 * and local asset bytes. Never requires wallet secrets or RPC re-broadcast.
 */
export async function retryPendingPublishes(params: {
  records: MediaPublishRecord[];
  assetsByHash: Record<string, MediaAssetBytes>;
  publishFn: PublishMediaFn;
  onRecordUpdate?: (records: MediaPublishRecord[]) => void | Promise<void>;
  maxRetries?: number;
  baseDelayMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
}): Promise<MediaPublishRecord[]> {
  return publishMediaBatch(params);
}

/**
 * Export a self-contained local recovery backup `.zip` containing images,
 * canonical manifests, collection summary, confirmed receipt hex proofs, and
 * publish-queue state. Contains ZERO wallet secrets.
 */
export function buildLocalBackupZip(params: {
  pack: GeneratedAssetPack;
  collectionId?: string;
  receipts: SavedReceiptRecord[];
  publishQueue: MediaPublishRecord[];
}): Uint8Array {
  const { pack, collectionId, receipts, publishQueue } = params;
  const files: Record<string, Uint8Array> = {};

  for (const edition of pack.editions) {
    files[edition.imagePath] = edition.imageBytes;
    files[edition.manifestPath] = edition.manifestBytes;
  }

  if (pack.collectionImageBytes) {
    files["images/collection.png"] = pack.collectionImageBytes;
  }
  if (pack.collectionManifestBytes) {
    files["collection-manifest.json"] = pack.collectionManifestBytes;
  }

  const summary = {
    ...pack.summary,
    ...(collectionId ? { collectionId } : {}),
  };
  files["collection-summary.json"] = strToU8(`${JSON.stringify(summary, null, 2)}\n`);

  for (const receipt of receipts) {
    const safeTxid = receipt.txid.replace(/[^0-9a-fA-F]/g, "").toLowerCase() || "receipt";
    files[`receipts/${safeTxid}.hex`] = strToU8(`${receipt.receiptHex}\n`);
  }

  files["publish-queue.json"] = strToU8(`${JSON.stringify(publishQueue, null, 2)}\n`);

  return zipSync(files, { level: 6 });
}
