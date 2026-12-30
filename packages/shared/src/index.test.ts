import { describe, expect, it } from "vitest";
import {
  BLOCKED_RPC_METHODS,
  DEFAULT_PARANO1D_MEDIA_URL,
  DOMAIN_NATIVE_IMAGE_HASH,
  DOMAIN_NATIVE_METADATA_HASH,
  MAX_ADDRESS_INDEX,
  MAX_CLIENT_REQUEST_BYTES,
  MAX_IMAGE_BYTES,
  MAX_MANIFEST_BYTES,
  MAX_MANIFEST_DESC_BYTES,
  MAX_MANIFEST_DESC_CHARS,
  MAX_MANIFEST_NAME_BYTES,
  MAX_MANIFEST_NAME_CHARS,
  MAX_MANIFEST_WEBSITE_BYTES,
  MAX_PAGED_SPEND_INPUTS,
  MAX_PNG_DIMENSION_COLLECTION,
  MAX_PNG_DIMENSION_NFT,
  MAX_PNG_DIMENSION_TOKEN,
  MAX_PNG_IMPORT_DIMENSION,
  MAX_RECEIPT_BYTES,
  MAX_RPC_BATCH_SIZE,
  MAX_RPC_BODY_BYTES,
  MAX_TX_INTENT_BYTES_GLOBAL,
  MAX_U64,
  MICRONOID_PER_NOID,
  NFT_BATCH_LIMIT,
  NOIDIUM_NFTS_URL,
  NOID_DECIMALS,
  OWNER_AUTHORIZATION_VERSION,
  PARANO1D_MEDIA_MAX_BODY_BYTES,
  PARANO1D_PROTOCOL_VERSION,
  PARANOID_INPUT_LIMIT_CODE,
  PARANOID_TIP_CHANGED_CODE,
  PYLON_RPC_ERROR_CODES,
  PYLON_RPC_HTTP_STATUS,
  RPC_UPSTREAM_TIMEOUT_MS,
  classifyRpcError,
  isBlockedRpcMethod,
  isLowerHex64,
  isValidAddress,
  isValidHexDigest64,
  normalizeRelativeAssetPath,
  parsePngDimensions,
  serializeCanonicalManifest,
  validateCanonicalManifestBytes,
  validateHttpsWebsite,
  validateMediaOrigin,
  validateMediaPublishPayload,
  validatePngBytes,
  validatePngImportBytes,
  validateSafeText,
  type MediaManifest,
  type ReceiptSummaryInfo,
  type ReceiptVerifyResult,
} from "./index.js";

function makeMinimalPng(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13, false);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  bytes[24] = 8;
  bytes[25] = 6;
  return bytes;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

const VALID_HASH = "0123456789abcdef".repeat(4);
const encoder = new TextEncoder();

describe("constants", () => {
  it("matches verified Parano1d v2.1.0, media service, and Pylon constants", () => {
    expect(PARANO1D_PROTOCOL_VERSION).toBe("2.1.0");
    expect(OWNER_AUTHORIZATION_VERSION).toBe(4);
    expect(DEFAULT_PARANO1D_MEDIA_URL).toBe("https://tradedata.parano1d.org/");
    expect(PARANO1D_MEDIA_MAX_BODY_BYTES).toBe(10_518_528);
    expect(MAX_RPC_BODY_BYTES).toBe(2_237_632);
    expect(MAX_RPC_BATCH_SIZE).toBe(20);
    expect(RPC_UPSTREAM_TIMEOUT_MS).toBe(30_000);
    expect(NOID_DECIMALS).toBe(6);
    expect(MICRONOID_PER_NOID).toBe(1_000_000n);
    expect(MAX_U64).toBe(18_446_744_073_709_551_615n);
    expect(MAX_IMAGE_BYTES).toBe(4_194_304);
    expect(MAX_MANIFEST_BYTES).toBe(8_192);
    expect(MAX_PNG_DIMENSION_COLLECTION).toBe(512);
    expect(MAX_PNG_DIMENSION_TOKEN).toBe(512);
    expect(MAX_PNG_DIMENSION_NFT).toBe(2_048);
    expect(MAX_PNG_IMPORT_DIMENSION).toBe(4_096);
    expect(MAX_RECEIPT_BYTES).toBe(131_072);
    expect(MAX_MANIFEST_NAME_BYTES).toBe(256);
    expect(MAX_MANIFEST_NAME_CHARS).toBe(64);
    expect(MAX_MANIFEST_DESC_BYTES).toBe(4_096);
    expect(MAX_MANIFEST_DESC_CHARS).toBe(1_000);
    expect(MAX_MANIFEST_WEBSITE_BYTES).toBe(2_048);
    expect(DOMAIN_NATIVE_METADATA_HASH).toBe("Parano1d/native-metadata/v1\0");
    expect(DOMAIN_NATIVE_IMAGE_HASH).toBe("Parano1d/native-image/v1\0");
    expect(MAX_CLIENT_REQUEST_BYTES).toBe(32_768);
    expect(MAX_TX_INTENT_BYTES_GLOBAL).toBe(303_495);
    expect(MAX_PAGED_SPEND_INPUTS).toBe(1_020);
    expect(NFT_BATCH_LIMIT).toBe(128);
    expect(MAX_ADDRESS_INDEX).toBe(99_999);
    expect(NOIDIUM_NFTS_URL).toBe("https://noidium.com/#/nfts");
    expect(PARANOID_TIP_CHANGED_CODE).toBe(-32041);
    expect(PARANOID_INPUT_LIMIT_CODE).toBe(-32011);
    expect(PYLON_RPC_HTTP_STATUS[PYLON_RPC_ERROR_CODES.ORIGIN_DENIED]).toBe(403);
    expect(PYLON_RPC_HTTP_STATUS[PYLON_RPC_ERROR_CODES.PAYLOAD_TOO_LARGE]).toBe(413);
    expect(PYLON_RPC_HTTP_STATUS[PYLON_RPC_ERROR_CODES.UPSTREAM_TIMEOUT]).toBe(504);
    expect(BLOCKED_RPC_METHODS).toContain("paranoid_submitBlock");
  });
});

describe("PNG validation", () => {
  it("parses dimensions and enforces collection (512), nft (2048), and import (4096) caps", () => {
    const png512 = makeMinimalPng(512, 512);
    expect(parsePngDimensions(png512)).toEqual({ width: 512, height: 512 });
    expect(validatePngBytes(png512, MAX_PNG_DIMENSION_COLLECTION)).toEqual({
      ok: true,
      width: 512,
      height: 512,
      bytes: png512.byteLength,
    });

    expect(
      validatePngBytes(makeMinimalPng(513, 512), MAX_PNG_DIMENSION_COLLECTION).ok,
    ).toBe(false);
    expect(
      validatePngBytes(makeMinimalPng(2048, 2048), MAX_PNG_DIMENSION_NFT).ok,
    ).toBe(true);
    expect(
      validatePngBytes(makeMinimalPng(2049, 2048), MAX_PNG_DIMENSION_NFT).ok,
    ).toBe(false);
    expect(validatePngImportBytes(makeMinimalPng(4096, 4096)).ok).toBe(true);
    expect(validatePngImportBytes(makeMinimalPng(4097, 4096)).ok).toBe(false);
    expect(validatePngBytes(makeMinimalPng(0, 64)).ok).toBe(false);
  });

  it("rejects bad magic, truncated IHDR, and oversized >4 MiB PNG", () => {
    expect(parsePngDimensions(new Uint8Array([1, 2, 3, 4]))).toBeNull();
    const bad = makeMinimalPng(16, 16);
    bad[0] = 0x00;
    expect(validatePngBytes(bad).ok).toBe(false);

    const badLen = makeMinimalPng(16, 16);
    new DataView(badLen.buffer).setUint32(8, 12, false);
    expect(parsePngDimensions(badLen)).toBeNull();

    const badType = makeMinimalPng(16, 16);
    badType[12] = 0x58;
    expect(parsePngDimensions(badType)).toBeNull();

    const oversized = new Uint8Array(MAX_IMAGE_BYTES + 1);
    oversized.set(makeMinimalPng(64, 64), 0);
    const result = validatePngBytes(oversized, MAX_PNG_DIMENSION_NFT);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain(String(MAX_IMAGE_BYTES));
    }
  });
});

describe("media origin, safe text, and https website validation", () => {
  it("validates media origin (https required except loopback, no userinfo/query/fragment/path)", () => {
    expect(validateMediaOrigin("https://tradedata.parano1d.org/")).toEqual({
      ok: true,
      origin: "https://tradedata.parano1d.org",
      url: "https://tradedata.parano1d.org/",
    });
    expect(validateMediaOrigin("https://tradedata.parano1d.org").ok).toBe(true);
    expect(validateMediaOrigin("http://127.0.0.1:8080/").ok).toBe(true);
    expect(validateMediaOrigin("http://localhost:3000").ok).toBe(true);
    expect(validateMediaOrigin("http://[::1]:8080/").ok).toBe(true);

    expect(validateMediaOrigin("http://tradedata.parano1d.org/").ok).toBe(false);
    expect(validateMediaOrigin("https://user:pass@tradedata.parano1d.org/").ok).toBe(false);
    expect(validateMediaOrigin("https://@tradedata.parano1d.org/").ok).toBe(false);
    expect(validateMediaOrigin("https://tradedata.parano1d.org/api").ok).toBe(false);
    expect(validateMediaOrigin("https://tradedata.parano1d.org/?x=1").ok).toBe(false);
    expect(validateMediaOrigin("https://tradedata.parano1d.org/?").ok).toBe(false);
    expect(validateMediaOrigin("https://tradedata.parano1d.org/#frag").ok).toBe(false);
    expect(validateMediaOrigin("ftp://tradedata.parano1d.org/").ok).toBe(false);
  });

  it("enforces Rust media::safe_text rules including bidi, zero-width, BOM, and control chars", () => {
    expect(validateSafeText("Pylon Bots", 256, 64, false).ok).toBe(true);
    expect(validateSafeText("line1\nline2", 4096, 1000, true).ok).toBe(true);
    expect(validateSafeText("line1\nline2", 256, 64, false).ok).toBe(false);
    expect(validateSafeText(" leading", 256, 64, false).ok).toBe(false);
    expect(validateSafeText("trailing ", 256, 64, false).ok).toBe(false);
    expect(validateSafeText("a\u200bb", 256, 64, false).ok).toBe(false);
    expect(validateSafeText("a\u202eb", 256, 64, false).ok).toBe(false);
    expect(validateSafeText("a\u2066b", 256, 64, false).ok).toBe(false);
    expect(validateSafeText("\ufeffhello", 256, 64, false).ok).toBe(false);
    expect(validateSafeText("a\u061cb", 256, 64, false).ok).toBe(false);
    expect(validateSafeText("a\x07b", 256, 64, true).ok).toBe(false);
    expect(validateSafeText("a".repeat(65), 256, 64, false).ok).toBe(false);
  });

  it("validates HTTPS websites without credentials", () => {
    expect(validateHttpsWebsite("https://example.com/drop").ok).toBe(true);
    expect(validateHttpsWebsite("http://example.com").ok).toBe(false);
    expect(validateHttpsWebsite("https://user:pass@example.com").ok).toBe(false);
    expect(validateHttpsWebsite("https://@example.com").ok).toBe(false);
    expect(validateHttpsWebsite(" https://example.com").ok).toBe(false);
  });
});

describe("canonical manifest serialization and validation", () => {
  it("serializes in strict Parano1d field order with omitted empty optionals and trailing newline", () => {
    const manifest: MediaManifest = {
      image: {
        bytes: 1024,
        height: 512,
        width: 512,
        media_type: "image/png",
        hash: VALID_HASH,
      },
      description: "",
      website: "   ",
      symbol: "PYL",
      name: "Pylon Token",
      kind: "token",
      schema: 1,
    };

    const serialized = serializeCanonicalManifest(manifest);
    expect(serialized.endsWith("\n")).toBe(true);
    expect(serialized).toBe(
      `{"schema":1,"kind":"token","name":"Pylon Token","symbol":"PYL","image":{"hash":"${VALID_HASH}","media_type":"image/png","width":512,"height":512,"bytes":1024}}\n`,
    );

    const validated = validateCanonicalManifestBytes(encoder.encode(serialized));
    expect(validated.ok).toBe(true);
    if (validated.ok) {
      expect(validated.manifest.symbol).toBe("PYL");
      expect(validated.manifest.description).toBeUndefined();
      expect(validated.manifest.website).toBeUndefined();
    }
  });

  it("rejects symbol on non-token manifests and validates token symbol rules", () => {
    expect(
      validateCanonicalManifestBytes(
        encoder.encode(JSON.stringify({ schema: 1, kind: "token", name: "Pylon", symbol: "PYL" })),
      ).ok,
    ).toBe(true);
    expect(
      validateCanonicalManifestBytes(
        encoder.encode(JSON.stringify({ schema: 1, kind: "token", name: "Noid", symbol: "NOID" })),
      ).ok,
    ).toBe(false);
    expect(
      validateCanonicalManifestBytes(
        encoder.encode(JSON.stringify({ schema: 1, kind: "token", name: "Lower", symbol: "pyl" })),
      ).ok,
    ).toBe(false);

    const colRes = validateCanonicalManifestBytes(
      encoder.encode(JSON.stringify({ schema: 1, kind: "collection", name: "Col", symbol: "COL" })),
    );
    expect(colRes.ok).toBe(false);
    if (!colRes.ok) {
      expect(colRes.error).toContain("symbol is only allowed on token manifests");
    }

    const nftRes = validateCanonicalManifestBytes(
      encoder.encode(
        JSON.stringify({
          schema: 1,
          kind: "nft",
          name: "Item #1",
          symbol: "NFT",
          image: {
            hash: VALID_HASH,
            media_type: "image/png",
            width: 64,
            height: 64,
            bytes: 120,
          },
        }),
      ),
    );
    expect(nftRes.ok).toBe(false);
    if (!nftRes.ok) {
      expect(nftRes.error).toContain("symbol is only allowed on token manifests");
    }
  });

  it("rejects oversized manifests, unknown fields, bad hash, and missing NFT image", () => {
    const base = `{"schema":1,"kind":"collection","name":"Test","description":"`;
    const suffix = `"}\n`;
    const fillerLen = MAX_MANIFEST_BYTES - encoder.encode(base + suffix).byteLength + 1;
    expect(
      validateCanonicalManifestBytes(
        encoder.encode(`${base}${"a".repeat(fillerLen)}${suffix}`),
      ).ok,
    ).toBe(false);

    expect(
      validateCanonicalManifestBytes(
        encoder.encode(JSON.stringify({ schema: 1, kind: "collection", name: "Col", extra: true })),
      ).ok,
    ).toBe(false);

    expect(
      validateCanonicalManifestBytes(
        encoder.encode(
          JSON.stringify({
            schema: 1,
            kind: "nft",
            name: "Item",
            image: {
              hash: VALID_HASH.toUpperCase(),
              media_type: "image/png",
              width: 64,
              height: 64,
              bytes: 120,
            },
          }),
        ),
      ).ok,
    ).toBe(false);

    expect(
      validateCanonicalManifestBytes(
        encoder.encode(JSON.stringify({ schema: 1, kind: "nft", name: "Item" })),
      ).ok,
    ).toBe(false);

    expect(
      validateCanonicalManifestBytes(
        encoder.encode(JSON.stringify({ schema: 1, kind: "collection", name: "Col" })),
      ).ok,
    ).toBe(true);
  });
});

describe("validateMediaPublishPayload", () => {
  it("accepts a strict schema 1 publish payload and rejects unknown fields, bad dims, or oversized receipt", () => {
    const png = makeMinimalPng(64, 64);
    const manifest: MediaManifest = {
      schema: 1,
      kind: "nft",
      name: "Pylon #1",
      image: {
        hash: VALID_HASH,
        media_type: "image/png",
        width: 64,
        height: 64,
        bytes: png.byteLength,
      },
    };
    const manifestBytes = encoder.encode(serializeCanonicalManifest(manifest));
    const receiptHex = "aa".repeat(32);

    const ok = validateMediaPublishPayload({
      schema: 1,
      metadata_hash: VALID_HASH,
      manifest_hex: toHex(manifestBytes),
      image_hex: toHex(png),
      receipt_hex: receiptHex,
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.manifest.name).toBe("Pylon #1");
      expect(ok.imageBytes).toEqual(png);
      expect(ok.receiptBytes.byteLength).toBe(32);
    }

    // Reject unknown field
    expect(
      validateMediaPublishPayload({
        schema: 1,
        metadata_hash: VALID_HASH,
        manifest_hex: toHex(manifestBytes),
        receipt_hex: receiptHex,
        extra: "nope",
      }).ok,
    ).toBe(false);

    // Reject receipt > MAX_RECEIPT_BYTES (131,072 bytes)
    expect(
      validateMediaPublishPayload({
        schema: 1,
        metadata_hash: VALID_HASH,
        manifest_hex: toHex(manifestBytes),
        receipt_hex: "aa".repeat(MAX_RECEIPT_BYTES + 1),
      }).ok,
    ).toBe(false);

    // Reject image_hex dimension mismatch
    const wrongPng = makeMinimalPng(128, 128);
    expect(
      validateMediaPublishPayload({
        schema: 1,
        metadata_hash: VALID_HASH,
        manifest_hex: toHex(manifestBytes),
        image_hex: toHex(wrongPng),
        receipt_hex: receiptHex,
      }).ok,
    ).toBe(false);

    // Reject image_hex when manifest omits image
    const colManifest = encoder.encode(
      serializeCanonicalManifest({ schema: 1, kind: "collection", name: "Col" }),
    );
    expect(
      validateMediaPublishPayload({
        schema: 1,
        metadata_hash: VALID_HASH,
        manifest_hex: toHex(colManifest),
        image_hex: toHex(png),
        receipt_hex: receiptHex,
      }).ok,
    ).toBe(false);

    // Reject uppercase manifest_hex
    expect(
      validateMediaPublishPayload({
        schema: 1,
        metadata_hash: VALID_HASH,
        manifest_hex: toHex(colManifest).toUpperCase(),
        receipt_hex: receiptHex,
      }).ok,
    ).toBe(false);
  });
});

describe("path normalization, address, hex digest, blocked methods, and classifyRpcError", () => {
  it("normalizes safe relative paths and rejects traversal/invalid paths", () => {
    expect(normalizeRelativeAssetPath("images/1.png")).toBe("images/1.png");
    expect(normalizeRelativeAssetPath("./manifests/1.json")).toBe("manifests/1.json");
    expect(normalizeRelativeAssetPath("../evil.png")).toBeNull();
    expect(normalizeRelativeAssetPath("/images/1.png")).toBeNull();
    expect(normalizeRelativeAssetPath("images\\1.png")).toBeNull();
    expect(normalizeRelativeAssetPath("images/1.png\0.txt")).toBeNull();
  });

  it("validates addresses, lowercase 64-hex digests, and blocked RPC methods", () => {
    expect(isValidAddress("o1qqqqqqqqqqqq")).toBe(true);
    expect(isValidAddress("0x1234")).toBe(false);
    expect(isLowerHex64(VALID_HASH)).toBe(true);
    expect(isLowerHex64(VALID_HASH.toUpperCase())).toBe(false);
    expect(isValidHexDigest64(VALID_HASH)).toBe(true);
    expect(isBlockedRpcMethod("PARANOID_SUBMITBLOCK")).toBe(true);
    expect(isBlockedRpcMethod("paranoid_prepareNativeIntent")).toBe(false);
  });

  it("gates Pylon gateway codes (-32091..-32099) strictly on httpStatus >= 400", () => {
    const res403 = classifyRpcError(403, {
      jsonrpc: "2.0",
      error: { code: -32094, message: "Origin not allowed for this API key" },
      id: 1,
    });
    expect(res403.kind).toBe("pylon_gateway");
    expect(res403.pylonErrorKey).toBe("ORIGIN_DENIED");

    const res200 = classifyRpcError(200, {
      jsonrpc: "2.0",
      error: { code: -32094, message: "Upstream echoed code" },
      id: 1,
    });
    expect(res200.kind).toBe("upstream_rpc");
    expect(res200.pylonErrorKey).toBeUndefined();

    const tipChanged = classifyRpcError(200, {
      jsonrpc: "2.0",
      error: { code: -32041, message: "State changed" },
      id: 2,
    });
    expect(tipChanged.kind).toBe("tip_changed");

    expect(classifyRpcError(502, { message: "Bad gateway" }).kind).toBe("http_error");
    expect(classifyRpcError(200, { unexpected: true }).kind).toBe("invalid_response");
  });

  it("types ReceiptSummaryInfo strictly to upstream parano1d fields", () => {
    const summary: ReceiptSummaryInfo = {
      txid: VALID_HASH,
      claimed_height: 100,
      confirmed_unix: 1_700_000_000,
      tx_index: 0,
      tx_count: 1,
      fee_micronoid: 100_000,
      inputs: [{ slot_index: 0, owner: "o1qqqqqqqqqqqq" }],
      outputs: [{ slot_index: 1, owner: "o1qqqqqqqqqqqq", amount_micronoid: 500_000 }],
    };
    const result: ReceiptVerifyResult = {
      merkle_valid: true,
      canonical: true,
      confirmed: true,
      error: null,
      authenticated_summary: summary,
    };

    // @ts-expect-error legacy tx_hash is not on ReceiptSummaryInfo
    void result.authenticated_summary?.tx_hash;
    // @ts-expect-error legacy height is not on ReceiptSummaryInfo
    void result.authenticated_summary?.height;
    // @ts-expect-error legacy block_hash is not on ReceiptSummaryInfo
    void result.authenticated_summary?.block_hash;
    // @ts-expect-error legacy tx_position is not on ReceiptSummaryInfo
    void result.authenticated_summary?.tx_position;

    expect(result.authenticated_summary?.claimed_height).toBe(100);
    expect(result.authenticated_summary?.txid).toBe(VALID_HASH);
  });
});
