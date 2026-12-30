import {
  BLOCKED_RPC_METHODS,
  MAX_IMAGE_BYTES,
  MAX_MANIFEST_BYTES,
  MAX_MANIFEST_DESC_BYTES,
  MAX_MANIFEST_DESC_CHARS,
  MAX_MANIFEST_NAME_BYTES,
  MAX_MANIFEST_NAME_CHARS,
  MAX_MANIFEST_WEBSITE_BYTES,
  MAX_PNG_DIMENSION_COLLECTION,
  MAX_PNG_DIMENSION_NFT,
  MAX_PNG_DIMENSION_TOKEN,
  MAX_PNG_IMPORT_DIMENSION,
  MAX_RECEIPT_BYTES,
  PARANOID_TIP_CHANGED_CODE,
  PYLON_RPC_ERROR_CODES,
  type PylonRpcErrorKey,
} from "./constants.js";
import type {
  ClassifiedRpcError,
  MediaImage,
  MediaKind,
  MediaManifest,
  MediaPublishRequest,
} from "./types.js";

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const IHDR_CHUNK_TYPE = new Uint8Array([0x49, 0x48, 0x44, 0x52]); // "IHDR"
const MIN_PNG_WITH_IHDR_BYTES = 33; // 8 sig + 4 len + 4 type + 13 data + 4 crc
const MAX_PNG_HEADER_DIM = 0x7fff_ffff;

const ADDRESS_RE = /^o1[a-z0-9]{6,126}$/;
const HEX_DIGEST_64_RE = /^[0-9a-f]{64}$/;
const LOWER_HEX_EVEN_RE = /^(?:[0-9a-f]{2})+$/;
const ANY_HEX_EVEN_RE = /^(?:[0-9a-fA-F]{2})+$/;
const TOKEN_SYMBOL_RE = /^[A-Z][A-Z0-9]{0,11}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const FORBIDDEN_SAFE_TEXT_RE =
  /[\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;

const BLOCKED_RPC_METHOD_SET = new Set(
  BLOCKED_RPC_METHODS.map((method) => method.toLowerCase()),
);

const PYLON_CODE_TO_KEY = new Map<number, PylonRpcErrorKey>(
  (Object.entries(PYLON_RPC_ERROR_CODES) as [PylonRpcErrorKey, number][]).map(
    ([key, code]) => [code, key],
  ),
);

const ALLOWED_MANIFEST_KEYS = new Set([
  "schema",
  "kind",
  "name",
  "symbol",
  "description",
  "website",
  "image",
]);

const ALLOWED_IMAGE_KEYS = new Set([
  "hash",
  "media_type",
  "width",
  "height",
  "bytes",
]);

const ALLOWED_PUBLISH_KEYS = new Set([
  "schema",
  "metadata_hash",
  "manifest_hex",
  "image_hex",
  "receipt_hex",
]);

const VALID_MEDIA_KINDS = new Set<string>(["token", "collection", "nft"]);

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const UTF8_ENCODER = new TextEncoder();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeHex(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function maxDimensionForKind(kind: MediaKind): number {
  if (kind === "nft") {
    return MAX_PNG_DIMENSION_NFT;
  }
  if (kind === "token") {
    return MAX_PNG_DIMENSION_TOKEN;
  }
  return MAX_PNG_DIMENSION_COLLECTION;
}

export function isLowerHex64(value: string): boolean {
  return typeof value === "string" && HEX_DIGEST_64_RE.test(value);
}

export function isValidHexDigest64(value: string): boolean {
  return isLowerHex64(value);
}

export function validateSafeText(
  value: string,
  maxBytes: number,
  maxChars: number,
  multiline: boolean,
): { ok: true } | { ok: false; error: string } {
  if (typeof value !== "string") {
    return { ok: false, error: "Text value must be a string" };
  }
  if (value.trim() !== value) {
    return { ok: false, error: "Text must not have leading or trailing whitespace" };
  }
  const byteLen = UTF8_ENCODER.encode(value).byteLength;
  if (byteLen > maxBytes) {
    return { ok: false, error: `Text exceeds maximum length of ${maxBytes} bytes` };
  }
  const charLen = Array.from(value).length;
  if (charLen > maxChars) {
    return { ok: false, error: `Text exceeds maximum length of ${maxChars} characters` };
  }
  if (FORBIDDEN_SAFE_TEXT_RE.test(value)) {
    return { ok: false, error: "Text contains forbidden invisible or bidi characters" };
  }
  for (const ch of value) {
    const code = ch.codePointAt(0)!;
    const isControl = code <= 0x1f || (code >= 0x7f && code <= 0x9f);
    if (isControl && !(multiline && code === 0x0a)) {
      return { ok: false, error: "Text contains forbidden control characters" };
    }
  }
  return { ok: true };
}

export function validateHttpsWebsite(
  raw: string,
): { ok: true; url: string } | { ok: false; error: string } {
  const safe = validateSafeText(
    raw,
    MAX_MANIFEST_WEBSITE_BYTES,
    MAX_MANIFEST_WEBSITE_BYTES,
    false,
  );
  if (!safe.ok) {
    return { ok: false, error: `Invalid website: ${safe.error}` };
  }
  if (/^https:\/\/[^/]*@/.test(raw)) {
    return { ok: false, error: "Website URL must not contain user credentials" };
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, error: "Website must be a valid https:// URL" };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, error: "Website must use https:// scheme" };
  }
  if (parsed.hostname.length === 0) {
    return { ok: false, error: "Website must include a non-empty host" };
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return { ok: false, error: "Website URL must not contain user credentials" };
  }
  return { ok: true, url: raw };
}

/**
 * Validate a `parano1d-media` service origin URL:
 * - host + optional port with `/` path only
 * - rejects userinfo, query, fragment, and path prefixes
 * - allows `http:` ONLY on loopback (`127.0.0.1`, `localhost`, `[::1]`)
 * - requires `https:` for all non-loopback hosts
 */
export function validateMediaOrigin(
  raw: string,
): { ok: true; origin: string; url: string } | { ok: false; error: string } {
  if (typeof raw !== "string") {
    return { ok: false, error: "Media origin must be a string" };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: "Media origin is empty" };
  }
  if (trimmed.includes("?") || trimmed.includes("#") || trimmed.includes("\\")) {
    return {
      ok: false,
      error: "Media origin must not contain query, fragment, or backslash characters",
    };
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]*@/.test(trimmed)) {
    return { ok: false, error: "Media origin must not contain user credentials" };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "Media origin must be a valid URL" };
  }

  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return { ok: false, error: "Media origin must not contain user credentials" };
  }

  if (parsed.hostname.length === 0) {
    return { ok: false, error: "Media origin must include a host" };
  }

  const isLoopback = LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (parsed.protocol === "http:") {
    if (!isLoopback) {
      return {
        ok: false,
        error: "Non-loopback media origins must use https://",
      };
    }
  } else if (parsed.protocol !== "https:") {
    return {
      ok: false,
      error: "Media origin must use https:// (or http:// on loopback only)",
    };
  }

  if (parsed.pathname !== "/" && parsed.pathname !== "") {
    return {
      ok: false,
      error: "Media origin must not include a path prefix",
    };
  }

  if (parsed.search.length > 0 || parsed.hash.length > 0) {
    return {
      ok: false,
      error: "Media origin must not contain query or fragment components",
    };
  }

  return {
    ok: true,
    origin: parsed.origin,
    url: `${parsed.origin}/`,
  };
}

export function parsePngDimensions(
  bytes: Uint8Array,
): { width: number; height: number } | null {
  if (bytes.byteLength < MIN_PNG_WITH_IHDR_BYTES) {
    return null;
  }

  for (let i = 0; i < PNG_SIGNATURE.byteLength; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) {
      return null;
    }
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ihdrLength = view.getUint32(8, false);
  if (ihdrLength !== 13) {
    return null;
  }

  for (let i = 0; i < IHDR_CHUNK_TYPE.byteLength; i += 1) {
    if (bytes[12 + i] !== IHDR_CHUNK_TYPE[i]) {
      return null;
    }
  }

  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);

  if (
    width === 0 ||
    height === 0 ||
    width > MAX_PNG_HEADER_DIM ||
    height > MAX_PNG_HEADER_DIM
  ) {
    return null;
  }

  return { width, height };
}

export function validatePngBytes(
  bytes: Uint8Array,
  maxDim?: number,
): { ok: true; width: number; height: number; bytes: number } | { ok: false; error: string } {
  if (bytes.byteLength === 0) {
    return { ok: false, error: "PNG file is empty" };
  }

  if (bytes.byteLength > MAX_IMAGE_BYTES) {
    return {
      ok: false,
      error: `PNG size ${bytes.byteLength} exceeds maximum ${MAX_IMAGE_BYTES} bytes`,
    };
  }

  const dims = parsePngDimensions(bytes);
  if (!dims) {
    return { ok: false, error: "Invalid PNG signature or IHDR header" };
  }

  if (maxDim !== undefined && (dims.width > maxDim || dims.height > maxDim)) {
    return {
      ok: false,
      error: `PNG dimensions ${dims.width}x${dims.height} exceed maximum ${maxDim}x${maxDim}`,
    };
  }

  return {
    ok: true,
    width: dims.width,
    height: dims.height,
    bytes: bytes.byteLength,
  };
}

export function validatePngImportBytes(
  bytes: Uint8Array,
): { ok: true; width: number; height: number; bytes: number } | { ok: false; error: string } {
  return validatePngBytes(bytes, MAX_PNG_IMPORT_DIMENSION);
}

export function serializeCanonicalManifest(manifest: MediaManifest): string {
  const ordered: {
    schema: 1;
    kind: MediaKind;
    name: string;
    symbol?: string;
    description?: string;
    website?: string;
    image?: MediaImage;
  } = {
    schema: manifest.schema,
    kind: manifest.kind,
    name: manifest.name,
  };

  if (manifest.symbol !== undefined && manifest.symbol.trim().length > 0) {
    ordered.symbol = manifest.symbol;
  }
  if (manifest.description !== undefined && manifest.description.trim().length > 0) {
    ordered.description = manifest.description;
  }
  if (manifest.website !== undefined && manifest.website.trim().length > 0) {
    ordered.website = manifest.website;
  }
  if (manifest.image !== undefined) {
    ordered.image = {
      hash: manifest.image.hash,
      media_type: manifest.image.media_type,
      width: manifest.image.width,
      height: manifest.image.height,
      bytes: manifest.image.bytes,
    };
  }

  return `${JSON.stringify(ordered)}\n`;
}

export function validateCanonicalManifestBytes(
  bytes: Uint8Array,
): { ok: true; manifest: MediaManifest; byteLength: number } | { ok: false; error: string } {
  if (bytes.byteLength === 0) {
    return { ok: false, error: "Manifest file is empty" };
  }

  if (bytes.byteLength > MAX_MANIFEST_BYTES) {
    return {
      ok: false,
      error: `Manifest size ${bytes.byteLength} exceeds maximum ${MAX_MANIFEST_BYTES} bytes`,
    };
  }

  let text: string;
  try {
    text = UTF8_DECODER.decode(bytes);
  } catch {
    return { ok: false, error: "Manifest is not valid UTF-8" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: "Manifest is not valid JSON" };
  }

  if (!isPlainRecord(parsed)) {
    return { ok: false, error: "Manifest must be a JSON object" };
  }

  for (const key of Object.keys(parsed)) {
    if (!ALLOWED_MANIFEST_KEYS.has(key)) {
      return { ok: false, error: `Unknown manifest field: ${key}` };
    }
  }

  if (parsed.schema !== 1) {
    return { ok: false, error: "Manifest schema must be 1" };
  }

  if (typeof parsed.kind !== "string" || !VALID_MEDIA_KINDS.has(parsed.kind)) {
    return { ok: false, error: "Manifest kind must be token, collection, or nft" };
  }

  if (typeof parsed.name !== "string" || parsed.name.length === 0) {
    return { ok: false, error: "Manifest name must be a non-empty string" };
  }
  const nameCheck = validateSafeText(
    parsed.name,
    MAX_MANIFEST_NAME_BYTES,
    MAX_MANIFEST_NAME_CHARS,
    false,
  );
  if (!nameCheck.ok) {
    return { ok: false, error: `Invalid manifest name: ${nameCheck.error}` };
  }

  const kind = parsed.kind as MediaKind;
  const manifest: MediaManifest = {
    schema: 1,
    kind,
    name: parsed.name,
  };

  if (parsed.symbol !== undefined) {
    if (typeof parsed.symbol !== "string") {
      return { ok: false, error: "Manifest symbol must be a string" };
    }
    if (parsed.symbol.trim().length > 0) {
      if (kind !== "token") {
        return { ok: false, error: "symbol is only allowed on token manifests" };
      }
      if (!TOKEN_SYMBOL_RE.test(parsed.symbol) || parsed.symbol === "NOID") {
        return {
          ok: false,
          error:
            "Token symbol must be 1-12 uppercase ASCII alphanumeric chars starting with A-Z and cannot be NOID",
        };
      }
      manifest.symbol = parsed.symbol;
    } else if (kind === "token") {
      return { ok: false, error: "Token manifest requires a valid symbol" };
    }
  } else if (kind === "token") {
    return { ok: false, error: "Token manifest requires a valid symbol" };
  }

  if (parsed.description !== undefined) {
    if (typeof parsed.description !== "string") {
      return { ok: false, error: "Manifest description must be a string" };
    }
    if (parsed.description.length > 0) {
      const descCheck = validateSafeText(
        parsed.description,
        MAX_MANIFEST_DESC_BYTES,
        MAX_MANIFEST_DESC_CHARS,
        true,
      );
      if (!descCheck.ok) {
        return { ok: false, error: `Invalid manifest description: ${descCheck.error}` };
      }
      manifest.description = parsed.description;
    }
  }

  if (parsed.website !== undefined) {
    if (typeof parsed.website !== "string") {
      return { ok: false, error: "Manifest website must be a string" };
    }
    if (parsed.website.length > 0) {
      const websiteCheck = validateHttpsWebsite(parsed.website);
      if (!websiteCheck.ok) {
        return { ok: false, error: websiteCheck.error };
      }
      manifest.website = parsed.website;
    }
  }

  if (parsed.image !== undefined) {
    if (!isPlainRecord(parsed.image)) {
      return { ok: false, error: "Manifest image must be an object" };
    }

    for (const key of Object.keys(parsed.image)) {
      if (!ALLOWED_IMAGE_KEYS.has(key)) {
        return { ok: false, error: `Unknown manifest image field: ${key}` };
      }
    }

    const { hash, media_type, width, height, bytes: imageBytes } = parsed.image;

    if (typeof hash !== "string" || !isLowerHex64(hash)) {
      return {
        ok: false,
        error: "Manifest image.hash must be 64 lowercase hexadecimal characters",
      };
    }

    if (media_type !== "image/png") {
      return { ok: false, error: 'Manifest image.media_type must be "image/png"' };
    }

    if (typeof width !== "number" || !Number.isSafeInteger(width) || width <= 0) {
      return { ok: false, error: "Manifest image.width must be a positive integer" };
    }

    if (typeof height !== "number" || !Number.isSafeInteger(height) || height <= 0) {
      return { ok: false, error: "Manifest image.height must be a positive integer" };
    }

    const maxDim = maxDimensionForKind(kind);
    if (width > maxDim || height > maxDim) {
      return {
        ok: false,
        error: `Manifest image dimensions ${width}x${height} exceed ${kind} maximum ${maxDim}x${maxDim}`,
      };
    }

    if (
      typeof imageBytes !== "number" ||
      !Number.isSafeInteger(imageBytes) ||
      imageBytes <= 0 ||
      imageBytes > MAX_IMAGE_BYTES
    ) {
      return {
        ok: false,
        error: `Manifest image.bytes must be a positive integer <= ${MAX_IMAGE_BYTES}`,
      };
    }

    manifest.image = {
      hash,
      media_type: "image/png",
      width,
      height,
      bytes: imageBytes,
    };
  } else if (kind === "nft") {
    return { ok: false, error: "NFT manifest requires an image object" };
  }

  const canonicalByteLength = UTF8_ENCODER.encode(
    serializeCanonicalManifest(manifest),
  ).byteLength;
  if (canonicalByteLength > MAX_MANIFEST_BYTES) {
    return {
      ok: false,
      error: `Canonical manifest size ${canonicalByteLength} exceeds maximum ${MAX_MANIFEST_BYTES} bytes`,
    };
  }

  return {
    ok: true,
    manifest,
    byteLength: bytes.byteLength,
  };
}

/**
 * Strictly validate a schema 1 `parano1d-media` `POST /publish` request payload.
 * Returns decoded `manifestBytes`, optional `imageBytes`, and `receiptBytes` so
 * callers (such as `apps/server`) can run cryptographic BLAKE3 parity checks.
 */
export function validateMediaPublishPayload(
  raw: unknown,
):
  | {
      ok: true;
      payload: MediaPublishRequest;
      manifest: MediaManifest;
      manifestBytes: Uint8Array;
      imageBytes?: Uint8Array;
      receiptBytes: Uint8Array;
    }
  | { ok: false; error: string } {
  if (!isPlainRecord(raw)) {
    return { ok: false, error: "Publish payload must be a JSON object" };
  }

  for (const key of Object.keys(raw)) {
    if (!ALLOWED_PUBLISH_KEYS.has(key)) {
      return { ok: false, error: `Unknown publish payload field: ${key}` };
    }
  }

  if (raw.schema !== 1) {
    return { ok: false, error: "Publish payload schema must be 1" };
  }

  if (typeof raw.metadata_hash !== "string" || !isLowerHex64(raw.metadata_hash)) {
    return {
      ok: false,
      error: "metadata_hash must be 64 lowercase hexadecimal characters",
    };
  }

  if (
    typeof raw.manifest_hex !== "string" ||
    !LOWER_HEX_EVEN_RE.test(raw.manifest_hex)
  ) {
    return {
      ok: false,
      error: "manifest_hex must be non-empty even-length lowercase hexadecimal",
    };
  }

  const manifestBytes = decodeHex(raw.manifest_hex);
  if (manifestBytes.byteLength === 0 || manifestBytes.byteLength > MAX_MANIFEST_BYTES) {
    return {
      ok: false,
      error: `Decoded manifest size ${manifestBytes.byteLength} must be 1..=${MAX_MANIFEST_BYTES} bytes`,
    };
  }

  const manCheck = validateCanonicalManifestBytes(manifestBytes);
  if (!manCheck.ok) {
    return { ok: false, error: `Invalid manifest_hex: ${manCheck.error}` };
  }

  const manifest = manCheck.manifest;
  let imageBytes: Uint8Array | undefined;

  if (raw.image_hex !== undefined) {
    if (typeof raw.image_hex !== "string" || !LOWER_HEX_EVEN_RE.test(raw.image_hex)) {
      return {
        ok: false,
        error: "image_hex must be non-empty even-length lowercase hexadecimal",
      };
    }
    if (!manifest.image) {
      return {
        ok: false,
        error: "image_hex cannot be provided when manifest has no image object",
      };
    }
    imageBytes = decodeHex(raw.image_hex);
    if (imageBytes.byteLength === 0 || imageBytes.byteLength > MAX_IMAGE_BYTES) {
      return {
        ok: false,
        error: `Decoded image size ${imageBytes.byteLength} must be 1..=${MAX_IMAGE_BYTES} bytes`,
      };
    }
    const maxDim = maxDimensionForKind(manifest.kind);
    const pngCheck = validatePngBytes(imageBytes, maxDim);
    if (!pngCheck.ok) {
      return { ok: false, error: `Invalid image_hex: ${pngCheck.error}` };
    }
    if (
      pngCheck.width !== manifest.image.width ||
      pngCheck.height !== manifest.image.height ||
      pngCheck.bytes !== manifest.image.bytes
    ) {
      return {
        ok: false,
        error: "Decoded image PNG dimensions/bytes do not match manifest.image",
      };
    }
  }

  if (
    typeof raw.receipt_hex !== "string" ||
    !ANY_HEX_EVEN_RE.test(raw.receipt_hex)
  ) {
    return {
      ok: false,
      error: "receipt_hex must be non-empty even-length hexadecimal",
    };
  }

  const receiptBytes = decodeHex(raw.receipt_hex);
  if (receiptBytes.byteLength === 0 || receiptBytes.byteLength > MAX_RECEIPT_BYTES) {
    return {
      ok: false,
      error: `Decoded receipt size ${receiptBytes.byteLength} must be 1..=${MAX_RECEIPT_BYTES} bytes`,
    };
  }

  const payload: MediaPublishRequest = {
    schema: 1,
    metadata_hash: raw.metadata_hash,
    manifest_hex: raw.manifest_hex,
    ...(raw.image_hex !== undefined ? { image_hex: raw.image_hex } : {}),
    receipt_hex: raw.receipt_hex,
  };

  return {
    ok: true,
    payload,
    manifest,
    manifestBytes,
    ...(imageBytes ? { imageBytes } : {}),
    receiptBytes,
  };
}

export function normalizeRelativeAssetPath(raw: string): string | null {
  if (typeof raw !== "string" || raw.length === 0) {
    return null;
  }

  if (raw.includes("\0") || raw.includes("\\") || CONTROL_CHAR_RE.test(raw)) {
    return null;
  }

  let normalized = raw;
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }

  if (normalized.length === 0 || normalized.startsWith("/") || normalized.endsWith("/")) {
    return null;
  }

  const segments = normalized.split("/");
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      return null;
    }
  }

  return segments.join("/");
}

export function isValidAddress(address: string): boolean {
  return typeof address === "string" && ADDRESS_RE.test(address);
}

export function isBlockedRpcMethod(method: string): boolean {
  if (typeof method !== "string") {
    return false;
  }
  return BLOCKED_RPC_METHOD_SET.has(method.trim().toLowerCase());
}

export function classifyRpcError(
  httpStatus: number,
  payload: unknown,
): ClassifiedRpcError {
  if (isPlainRecord(payload) && isPlainRecord(payload.error)) {
    const errObj = payload.error;
    if (typeof errObj.code === "number" && typeof errObj.message === "string") {
      const code = errObj.code;
      const message = errObj.message;
      const data = errObj.data;

      if (httpStatus >= 400) {
        const pylonErrorKey = PYLON_CODE_TO_KEY.get(code);
        if (pylonErrorKey) {
          return {
            kind: "pylon_gateway",
            httpStatus,
            code,
            message,
            ...(data !== undefined ? { data } : {}),
            pylonErrorKey,
          };
        }

        return {
          kind: "http_error",
          httpStatus,
          code,
          message,
          ...(data !== undefined ? { data } : {}),
        };
      }

      // HTTP < 400 (e.g. HTTP 200): NEVER treat Pylon gateway codes (-32091..-32099)
      // as gateway errors — pass upstream noid_rpc errors through verbatim.
      if (code === PARANOID_TIP_CHANGED_CODE) {
        return {
          kind: "tip_changed",
          httpStatus,
          code,
          message,
          ...(data !== undefined ? { data } : {}),
        };
      }

      return {
        kind: "upstream_rpc",
        httpStatus,
        code,
        message,
        ...(data !== undefined ? { data } : {}),
      };
    }
  }

  if (httpStatus >= 400) {
    let message = `HTTP ${httpStatus}`;
    if (isPlainRecord(payload)) {
      if (typeof payload.message === "string" && payload.message.length > 0) {
        message = payload.message;
      } else if (typeof payload.error === "string" && payload.error.length > 0) {
        message = payload.error;
      }
    }
    return {
      kind: "http_error",
      httpStatus,
      code: null,
      message,
    };
  }

  return {
    kind: "invalid_response",
    httpStatus,
    code: null,
    message: "Invalid JSON-RPC response payload",
  };
}
