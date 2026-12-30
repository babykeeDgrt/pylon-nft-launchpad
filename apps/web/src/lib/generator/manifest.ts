import {
  MAX_MANIFEST_BYTES,
  MAX_MANIFEST_DESC_BYTES,
  MAX_MANIFEST_DESC_CHARS,
  MAX_MANIFEST_NAME_BYTES,
  MAX_MANIFEST_NAME_CHARS,
  MAX_PNG_DIMENSION_COLLECTION,
  MAX_PNG_DIMENSION_NFT,
  serializeCanonicalManifest,
  validateCanonicalManifestBytes,
  validateHttpsWebsite,
  validatePngBytes,
  validateSafeText,
  type MediaImage,
  type MediaManifest,
} from "@pylon-launchpad/shared";
import {
  checkedMetadataManifest,
  hashImageBytes,
  type ProverClient,
} from "parano1d-prover-wasm";

const UTF8_ENCODER = new TextEncoder();
// eslint-disable-next-line no-control-regex
const FORBIDDEN_DESC_CHARS_RE = /[\x00-\x09\x0b-\x1f\x7f-\x9f\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

function maxDimForMediaKind(kind: "nft" | "collection"): number {
  return kind === "collection"
    ? MAX_PNG_DIMENSION_COLLECTION
    : MAX_PNG_DIMENSION_NFT;
}

/**
 * Compute aspect-ratio-preserving dimensions scaled to fit inside `maxDim x maxDim`.
 */
export function computeFitDimensions(
  width: number,
  height: number,
  maxDim: number,
): { width: number; height: number } {
  const safeW = Math.max(1, Math.floor(width));
  const safeH = Math.max(1, Math.floor(height));
  const cap = Math.max(1, Math.floor(maxDim));
  if (safeW <= cap && safeH <= cap) {
    return { width: safeW, height: safeH };
  }
  const scale = Math.min(cap / safeW, cap / safeH);
  return {
    width: Math.max(1, Math.min(cap, Math.round(safeW * scale))),
    height: Math.max(1, Math.min(cap, Math.round(safeH * scale))),
  };
}

function truncateToLimits(
  input: string,
  maxChars: number,
  maxBytes: number,
): string {
  const cleaned = input.replace(FORBIDDEN_DESC_CHARS_RE, "").trim();
  const chars = Array.from(cleaned);
  let out = chars.length > maxChars ? chars.slice(0, maxChars).join("") : cleaned;

  // Trim by Unicode scalar code points until UTF-8 byte length fits.
  while (UTF8_ENCODER.encode(out).byteLength > maxBytes) {
    const cur = Array.from(out);
    if (cur.length <= 1) {
      return "";
    }
    const step = Math.max(1, Math.floor(cur.length * 0.05));
    out = cur.slice(0, cur.length - step).join("").trimEnd();
  }
  return out.trim();
}

/**
 * Build an optional plain-text manifest description, optionally appending a
 * concise trait summary while strictly respecting Parano1d `safe_text` limits
 * (`<= 1,000` Unicode chars, `<= 4,096` UTF-8 bytes, no bidi/control chars).
 */
export function formatEditionDescriptionWithTraits(
  baseDescription: string | undefined,
  traitSelection: Record<string, string> | undefined,
  includeTraitsInDescription: boolean = false,
): string | undefined {
  const base =
    baseDescription !== undefined && baseDescription.trim().length > 0
      ? baseDescription.trim()
      : "";

  if (!includeTraitsInDescription || !traitSelection) {
    return base.length > 0
      ? truncateToLimits(base, MAX_MANIFEST_DESC_CHARS, MAX_MANIFEST_DESC_BYTES)
      : undefined;
  }

  const pairs = Object.entries(traitSelection)
    .map(([k, v]) => [k.replace(FORBIDDEN_DESC_CHARS_RE, "").trim(), v.replace(FORBIDDEN_DESC_CHARS_RE, "").trim()] as const)
    .filter(([k, v]) => k.length > 0 && v.length > 0)
    .map(([k, v]) => `${k}: ${v}`);

  if (pairs.length === 0) {
    return base.length > 0
      ? truncateToLimits(base, MAX_MANIFEST_DESC_CHARS, MAX_MANIFEST_DESC_BYTES)
      : undefined;
  }

  const traitLine = `Traits: ${pairs.join("; ")}`;
  const combined = base.length > 0 ? `${base}\n${traitLine}` : traitLine;
  const clamped = truncateToLimits(
    combined,
    MAX_MANIFEST_DESC_CHARS,
    MAX_MANIFEST_DESC_BYTES,
  );
  if (clamped.length === 0) {
    return undefined;
  }
  const check = validateSafeText(
    clamped,
    MAX_MANIFEST_DESC_BYTES,
    MAX_MANIFEST_DESC_CHARS,
    true,
  );
  if (!check.ok) {
    throw new Error(`Invalid manifest description: ${check.error}`);
  }
  return clamped;
}

function validateAndCleanOptionalFields(params: {
  name: string;
  description?: string;
  website?: string;
}): { name: string; description?: string; website?: string } {
  const trimmedName = params.name.trim();
  const nameCheck = validateSafeText(
    trimmedName,
    MAX_MANIFEST_NAME_BYTES,
    MAX_MANIFEST_NAME_CHARS,
    false,
  );
  if (!nameCheck.ok) {
    throw new Error(`Invalid manifest name: ${nameCheck.error}`);
  }

  let description: string | undefined;
  if (params.description !== undefined && params.description.trim().length > 0) {
    const descTrimmed = params.description.trim();
    const descCheck = validateSafeText(
      descTrimmed,
      MAX_MANIFEST_DESC_BYTES,
      MAX_MANIFEST_DESC_CHARS,
      true,
    );
    if (!descCheck.ok) {
      throw new Error(`Invalid manifest description: ${descCheck.error}`);
    }
    description = descTrimmed;
  }

  let website: string | undefined;
  if (params.website !== undefined && params.website.trim().length > 0) {
    const siteTrimmed = params.website.trim();
    const websiteCheck = validateHttpsWebsite(siteTrimmed);
    if (!websiteCheck.ok) {
      throw new Error(websiteCheck.error);
    }
    website = websiteCheck.url;
  }

  return {
    name: trimmedName,
    ...(description ? { description } : {}),
    ...(website ? { website } : {}),
  };
}

export function buildCanonicalNftManifest(params: {
  name: string;
  description?: string;
  website?: string;
  image: MediaImage;
  traitSelection?: Record<string, string>;
  includeTraitsInDescription?: boolean;
}): MediaManifest {
  const resolvedDescription = formatEditionDescriptionWithTraits(
    params.description,
    params.traitSelection,
    params.includeTraitsInDescription,
  );
  const fields = validateAndCleanOptionalFields({
    name: params.name,
    description: resolvedDescription,
    website: params.website,
  });

  const manifest: MediaManifest = {
    schema: 1,
    kind: "nft",
    name: fields.name,
  };
  if (fields.description !== undefined) {
    manifest.description = fields.description;
  }
  if (fields.website !== undefined) {
    manifest.website = fields.website;
  }
  manifest.image = {
    hash: params.image.hash,
    media_type: "image/png",
    width: params.image.width,
    height: params.image.height,
    bytes: params.image.bytes,
  };

  // Clamp description further if canonical JSON + trailing `\n` would exceed 8,192 B.
  if (manifest.description !== undefined) {
    let encodedLen = UTF8_ENCODER.encode(serializeCanonicalManifest(manifest)).byteLength;
    while (encodedLen > MAX_MANIFEST_BYTES && manifest.description !== undefined && manifest.description.length > 0) {
      const overflow = encodedLen - MAX_MANIFEST_BYTES;
      const chars: string[] = Array.from(manifest.description);
      const drop = Math.max(1, overflow);
      if (drop >= chars.length) {
        delete manifest.description;
        break;
      }
      const nextDesc = chars.slice(0, chars.length - drop).join("").trimEnd();
      if (nextDesc.length === 0) {
        delete manifest.description;
        break;
      }
      manifest.description = nextDesc;
      encodedLen = UTF8_ENCODER.encode(serializeCanonicalManifest(manifest)).byteLength;
    }
  }

  return manifest;
}

export function buildCanonicalCollectionManifest(params: {
  name: string;
  symbol?: string;
  description?: string;
  website?: string;
  image?: MediaImage;
}): MediaManifest {
  // Note: Parano1d v2.1.0 `media::Manifest::validate` rejects `symbol` on non-token
  // manifests ("Only fungible tokens have a ticker."), so collection manifests omit it.
  const fields = validateAndCleanOptionalFields({
    name: params.name,
    description: params.description,
    website: params.website,
  });

  const manifest: MediaManifest = {
    schema: 1,
    kind: "collection",
    name: fields.name,
  };
  if (fields.description !== undefined) {
    manifest.description = fields.description;
  }
  if (fields.website !== undefined) {
    manifest.website = fields.website;
  }
  if (params.image !== undefined) {
    manifest.image = {
      hash: params.image.hash,
      media_type: "image/png",
      width: params.image.width,
      height: params.image.height,
      bytes: params.image.bytes,
    };
  }
  return manifest;
}

function finalizeManifestResult(
  manifest: MediaManifest,
  image: MediaImage,
  metadataHash: string,
): {
  image: MediaImage;
  manifest: MediaManifest;
  manifestBytes: Uint8Array;
  metadataHash: string;
} {
  const manifestBytes = UTF8_ENCODER.encode(serializeCanonicalManifest(manifest));
  const check = validateCanonicalManifestBytes(manifestBytes);
  if (!check.ok) {
    throw new Error(`Invalid canonical manifest: ${check.error}`);
  }
  return {
    image,
    manifest,
    manifestBytes,
    metadataHash,
  };
}

export async function computeMediaAssetsFromBytes(params: {
  pngBytes: Uint8Array;
  width: number;
  height: number;
  kind: "nft" | "collection";
  name: string;
  symbol?: string;
  description?: string;
  website?: string;
  traitSelection?: Record<string, string>;
  includeTraitsInDescription?: boolean;
  prover: Pick<ProverClient, "hashImageBytes" | "checkedMetadataManifest">;
}): Promise<{
  image: MediaImage;
  manifest: MediaManifest;
  manifestBytes: Uint8Array;
  metadataHash: string;
}> {
  const pngCheck = validatePngBytes(params.pngBytes, maxDimForMediaKind(params.kind));
  if (!pngCheck.ok) {
    throw new Error(`Invalid PNG bytes for ${params.kind}: ${pngCheck.error}`);
  }

  const imageHash = await params.prover.hashImageBytes(params.pngBytes);
  const image: MediaImage = {
    hash: imageHash,
    media_type: "image/png",
    width: pngCheck.width,
    height: pngCheck.height,
    bytes: params.pngBytes.byteLength,
  };

  const manifest =
    params.kind === "nft"
      ? buildCanonicalNftManifest({
          name: params.name,
          description: params.description,
          website: params.website,
          image,
          traitSelection: params.traitSelection,
          includeTraitsInDescription: params.includeTraitsInDescription,
        })
      : buildCanonicalCollectionManifest({
          name: params.name,
          symbol: params.symbol,
          description: params.description,
          website: params.website,
          image,
        });

  const checked = await params.prover.checkedMetadataManifest(manifest);
  return finalizeManifestResult(manifest, image, checked.metadata_hash);
}

/**
 * Direct WASM helper for Node tests or callers that already ran `init()`.
 */
export function computeMediaAssetsDirect(params: {
  pngBytes: Uint8Array;
  width: number;
  height: number;
  kind: "nft" | "collection";
  name: string;
  symbol?: string;
  description?: string;
  website?: string;
  traitSelection?: Record<string, string>;
  includeTraitsInDescription?: boolean;
}): {
  image: MediaImage;
  manifest: MediaManifest;
  manifestBytes: Uint8Array;
  metadataHash: string;
} {
  const pngCheck = validatePngBytes(params.pngBytes, maxDimForMediaKind(params.kind));
  if (!pngCheck.ok) {
    throw new Error(`Invalid PNG bytes for ${params.kind}: ${pngCheck.error}`);
  }

  const imageHash = hashImageBytes(params.pngBytes);
  const image: MediaImage = {
    hash: imageHash,
    media_type: "image/png",
    width: pngCheck.width,
    height: pngCheck.height,
    bytes: params.pngBytes.byteLength,
  };

  const manifest =
    params.kind === "nft"
      ? buildCanonicalNftManifest({
          name: params.name,
          description: params.description,
          website: params.website,
          image,
          traitSelection: params.traitSelection,
          includeTraitsInDescription: params.includeTraitsInDescription,
        })
      : buildCanonicalCollectionManifest({
          name: params.name,
          symbol: params.symbol,
          description: params.description,
          website: params.website,
          image,
        });

  const checked = checkedMetadataManifest(manifest);
  return finalizeManifestResult(manifest, image, checked.metadata_hash);
}
