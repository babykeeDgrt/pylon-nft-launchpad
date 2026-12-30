import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { blake3 } from "../../apps/server/node_modules/@noble/hashes/blake3.js";
import { bytesToHex } from "../../apps/server/node_modules/@noble/hashes/utils.js";
import {
  DOMAIN_NATIVE_IMAGE_HASH,
  DOMAIN_NATIVE_METADATA_HASH,
  PARANO1D_MEDIA_MAX_BODY_BYTES,
  isLowerHex64,
  validateMediaPublishPayload,
} from "../../packages/shared/dist/index.js";
import type { StubReceiptVerifyResponse } from "./rpc-stub.js";

const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";
const UTF8_ENCODER = new TextEncoder();

export interface RecordedPublishAttempt {
  metadataHash: string | null;
  imageHash: string | null;
  kind: "collection" | "nft" | "token" | null;
  status: number;
  deduplicated: boolean;
  simulatedTransient503: boolean;
  contentLength: number;
  receiptVerified: boolean;
}

export interface E2eMediaStub {
  readonly baseUrl: string;
  readonly origin: string;
  readonly port: number;
  readonly attempts: RecordedPublishAttempt[];
  readonly publishedHashes: string[];
  readonly simulated503Count: number;
  hasMetadata: (hash: string) => boolean;
  hasImage: (hash: string) => boolean;
  close: () => Promise<void>;
}

function domainBlake3Hex(domain: string, bytes: Uint8Array): string {
  const domainBytes = UTF8_ENCODER.encode(domain);
  const input = new Uint8Array(domainBytes.byteLength + bytes.byteLength);
  input.set(domainBytes, 0);
  input.set(bytes, domainBytes.byteLength);
  return bytesToHex(blake3(input));
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Security-Policy", "default-src 'none'");
  res.end(JSON.stringify(payload));
}

async function readFixedBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<
  | { ok: true; buffer: Buffer; contentLength: number }
  | { ok: false; status: number; error: string }
> {
  const transferEncoding = req.headers["transfer-encoding"];
  if (
    typeof transferEncoding === "string" &&
    transferEncoding.toLowerCase().includes("chunked")
  ) {
    return { ok: false, status: 411, error: "Chunked transfer encoding is not allowed" };
  }

  const contentLengthRaw = req.headers["content-length"];
  if (typeof contentLengthRaw !== "string" || !/^\d+$/.test(contentLengthRaw.trim())) {
    return { ok: false, status: 411, error: "Fixed Content-Length header is required" };
  }

  const declaredLength = Number.parseInt(contentLengthRaw.trim(), 10);
  if (!Number.isFinite(declaredLength) || declaredLength > maxBytes) {
    return {
      ok: false,
      status: 413,
      error: `Request body exceeds maximum ${maxBytes} bytes`,
    };
  }

  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      return {
        ok: false,
        status: 413,
        error: `Request body exceeds maximum ${maxBytes} bytes`,
      };
    }
    chunks.push(buf);
  }

  if (total !== declaredLength) {
    return { ok: false, status: 400, error: "Body length does not match Content-Length" };
  }

  return { ok: true, buffer: Buffer.concat(chunks), contentLength: declaredLength };
}

export async function startE2eMediaStub(options: {
  verifyReceipt: (receiptHex: string) => StubReceiptVerifyResponse;
  getReceiptMetadataHashes: (receiptHex: string) => string[] | null;
  simulateTransient503Count?: number;
}): Promise<E2eMediaStub> {
  const metadataStore = new Map<
    string,
    { manifestBytes: Uint8Array; imageHash: string | null; checkedHeight: number }
  >();
  const imageStore = new Map<string, Uint8Array>();
  const attempts: RecordedPublishAttempt[] = [];
  const maxTransient503 = options.simulateTransient503Count ?? 1;
  let simulated503Count = 0;

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");

    if (req.method === "POST" && reqUrl.pathname === "/publish") {
      const bodyResult = await readFixedBody(req, PARANO1D_MEDIA_MAX_BODY_BYTES);
      if (!bodyResult.ok) {
        sendJson(res, bodyResult.status, { error: bodyResult.error });
        return;
      }

      let rawJson: unknown;
      try {
        rawJson = JSON.parse(bodyResult.buffer.toString("utf8"));
      } catch {
        sendJson(res, 400, { error: "Invalid JSON body" });
        return;
      }

      const validation = validateMediaPublishPayload(rawJson);
      if (!validation.ok) {
        attempts.push({
          metadataHash: null,
          imageHash: null,
          kind: null,
          status: 400,
          deduplicated: false,
          simulatedTransient503: false,
          contentLength: bodyResult.contentLength,
          receiptVerified: false,
        });
        sendJson(res, 400, { error: validation.error });
        return;
      }

      const { payload, manifest, manifestBytes, imageBytes } = validation;
      const computedMetaHash = domainBlake3Hex(DOMAIN_NATIVE_METADATA_HASH, manifestBytes);
      if (computedMetaHash !== payload.metadata_hash) {
        sendJson(res, 400, {
          error: "metadata_hash does not match BLAKE3 hash of canonical manifest_hex",
        });
        return;
      }

      let computedImageHash: string | null = null;
      if (imageBytes && manifest.image) {
        computedImageHash = domainBlake3Hex(DOMAIN_NATIVE_IMAGE_HASH, imageBytes);
        if (computedImageHash !== manifest.image.hash) {
          sendJson(res, 400, {
            error: "manifest.image.hash does not match BLAKE3 hash of image_hex",
          });
          return;
        }
      }

      // Verify receipt authorization via RPC stub callback + metadata_hash coverage.
      const verify = options.verifyReceipt(payload.receipt_hex);
      if (!verify.merkle_valid || !verify.canonical || !verify.confirmed || verify.error != null) {
        attempts.push({
          metadataHash: payload.metadata_hash,
          imageHash: computedImageHash,
          kind: manifest.kind,
          status: 400,
          deduplicated: false,
          simulatedTransient503: false,
          contentLength: bodyResult.contentLength,
          receiptVerified: false,
        });
        sendJson(res, 400, { error: verify.error || "Receipt failed verification" });
        return;
      }

      const summary = verify.authenticated_summary;
      if (
        !summary ||
        !isLowerHex64(summary.txid) ||
        !Number.isSafeInteger(summary.claimed_height) ||
        summary.claimed_height < 0 ||
        !Number.isSafeInteger(summary.tx_index) ||
        summary.tx_index < 0
      ) {
        attempts.push({
          metadataHash: payload.metadata_hash,
          imageHash: computedImageHash,
          kind: manifest.kind,
          status: 400,
          deduplicated: false,
          simulatedTransient503: false,
          contentLength: bodyResult.contentLength,
          receiptVerified: false,
        });
        sendJson(res, 400, { error: "Verified receipt missing valid authenticated_summary" });
        return;
      }

      const coveredHashes = options.getReceiptMetadataHashes(payload.receipt_hex) ?? [];
      if (!coveredHashes.includes(payload.metadata_hash)) {
        attempts.push({
          metadataHash: payload.metadata_hash,
          imageHash: computedImageHash,
          kind: manifest.kind,
          status: 400,
          deduplicated: false,
          simulatedTransient503: false,
          contentLength: bodyResult.contentLength,
          receiptVerified: false,
        });
        sendJson(res, 400, {
          error: "Receipt does not authorize the submitted metadata_hash",
        });
        return;
      }

      // Simulate transient 503 on the first NFT item publish attempt to exercise retry.
      if (manifest.kind === "nft" && simulated503Count < maxTransient503) {
        simulated503Count += 1;
        attempts.push({
          metadataHash: payload.metadata_hash,
          imageHash: computedImageHash,
          kind: manifest.kind,
          status: 503,
          deduplicated: false,
          simulatedTransient503: true,
          contentLength: bodyResult.contentLength,
          receiptVerified: true,
        });
        sendJson(res, 503, { error: "temporary media store busy" });
        return;
      }

      const checkedHeight = summary.claimed_height;
      const existing = metadataStore.get(payload.metadata_hash);
      if (existing) {
        const sameManifest = Buffer.compare(existing.manifestBytes, manifestBytes) === 0;
        const sameImage = existing.imageHash === computedImageHash;
        if (!sameManifest || !sameImage) {
          attempts.push({
            metadataHash: payload.metadata_hash,
            imageHash: computedImageHash,
            kind: manifest.kind,
            status: 409,
            deduplicated: false,
            simulatedTransient503: false,
            contentLength: bodyResult.contentLength,
            receiptVerified: true,
          });
          sendJson(res, 409, { error: "Conflicting image or manifest under existing hash" });
          return;
        }
        attempts.push({
          metadataHash: payload.metadata_hash,
          imageHash: computedImageHash,
          kind: manifest.kind,
          status: 200,
          deduplicated: true,
          simulatedTransient503: false,
          contentLength: bodyResult.contentLength,
          receiptVerified: true,
        });
        sendJson(res, 200, {
          status: "already_published",
          metadata_hash: payload.metadata_hash,
          ...(computedImageHash ? { image_hash: computedImageHash } : {}),
          deduplicated: true,
          checked_height: existing.checkedHeight,
        });
        return;
      }

      metadataStore.set(payload.metadata_hash, {
        manifestBytes: new Uint8Array(manifestBytes),
        imageHash: computedImageHash,
        checkedHeight,
      });
      if (computedImageHash && imageBytes) {
        imageStore.set(computedImageHash, new Uint8Array(imageBytes));
      }

      attempts.push({
        metadataHash: payload.metadata_hash,
        imageHash: computedImageHash,
        kind: manifest.kind,
        status: 201,
        deduplicated: false,
        simulatedTransient503: false,
        contentLength: bodyResult.contentLength,
        receiptVerified: true,
      });
      sendJson(res, 201, {
        status: "published",
        metadata_hash: payload.metadata_hash,
        ...(computedImageHash ? { image_hash: computedImageHash } : {}),
        deduplicated: false,
        checked_height: checkedHeight,
      });
      return;
    }

    if (req.method === "GET" && reqUrl.pathname.startsWith("/metadata/")) {
      const filename = reqUrl.pathname.slice("/metadata/".length);
      if (filename.endsWith(".json")) {
        const hash = filename.slice(0, -5);
        if (isLowerHex64(hash)) {
          const entry = metadataStore.get(hash);
          if (entry) {
            res.statusCode = 200;
            res.setHeader("Content-Type", "application/json; charset=utf-8");
            res.setHeader("X-Content-Type-Options", "nosniff");
            res.setHeader("Content-Security-Policy", "default-src 'none'");
            res.setHeader("Cache-Control", IMMUTABLE_CACHE_CONTROL);
            res.end(Buffer.from(entry.manifestBytes));
            return;
          }
          sendJson(res, 404, { error: "Metadata not found" });
          return;
        }
      }
      sendJson(res, 400, { error: "Invalid metadata hash path" });
      return;
    }

    if (req.method === "GET" && reqUrl.pathname.startsWith("/images/")) {
      const filename = reqUrl.pathname.slice("/images/".length);
      if (filename.endsWith(".png")) {
        const hash = filename.slice(0, -4);
        if (isLowerHex64(hash)) {
          const bytes = imageStore.get(hash);
          if (bytes) {
            res.statusCode = 200;
            res.setHeader("Content-Type", "image/png");
            res.setHeader("X-Content-Type-Options", "nosniff");
            res.setHeader("Content-Security-Policy", "default-src 'none'");
            res.setHeader("Cache-Control", IMMUTABLE_CACHE_CONTROL);
            res.end(Buffer.from(bytes));
            return;
          }
          sendJson(res, 404, { error: "Image not found" });
          return;
        }
      }
      sendJson(res, 400, { error: "Invalid image hash path" });
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl: `${origin}/`,
    origin,
    port: addr.port,
    attempts,
    get publishedHashes() {
      return [...metadataStore.keys()];
    },
    get simulated503Count() {
      return simulated503Count;
    },
    hasMetadata: (hash: string) => metadataStore.has(hash),
    hasImage: (hash: string) => imageStore.has(hash),
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
