import {
  MAX_PNG_DIMENSION_COLLECTION,
  MAX_PNG_DIMENSION_NFT,
  PARANO1D_PROTOCOL_VERSION,
  normalizeRelativeAssetPath,
  validateCanonicalManifestBytes,
  validatePngBytes,
  type MediaManifest,
} from "@pylon-launchpad/shared";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { bytesToBase64 } from "../studio/zip-bundle.js";
import type {
  CollectionSummary,
  EditionAsset,
  GeneratedAssetPack,
  ImportedAssetPackResult,
} from "./types.js";

const COLLECTION_SUMMARY_PATH = "collection-summary.json";
const COLLECTION_MANIFEST_PATH = "collection-manifest.json";
const COLLECTION_IMAGE_PATH = "images/collection.png";
const MANIFEST_EDITION_RE = /^manifests\/(\d+)\.json$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stripSharedTopFolder(
  entries: Map<string, Uint8Array>,
): Map<string, Uint8Array> {
  if (entries.size === 0) {
    return entries;
  }

  let commonPrefix: string | null = null;
  for (const key of entries.keys()) {
    const slashIdx = key.indexOf("/");
    if (slashIdx <= 0) {
      return entries;
    }
    const prefix = key.slice(0, slashIdx + 1);
    if (commonPrefix === null) {
      commonPrefix = prefix;
    } else if (commonPrefix !== prefix) {
      return entries;
    }
  }

  if (!commonPrefix) {
    return entries;
  }

  // Only strip if the inner paths look like a valid asset pack root.
  const stripped = new Map<string, Uint8Array>();
  let looksLikePack = false;
  for (const [key, value] of entries) {
    const inner = key.slice(commonPrefix.length);
    if (
      inner === COLLECTION_SUMMARY_PATH ||
      inner === COLLECTION_MANIFEST_PATH ||
      inner.startsWith("images/") ||
      inner.startsWith("manifests/")
    ) {
      looksLikePack = true;
    }
    stripped.set(inner, value);
  }

  return looksLikePack ? stripped : entries;
}

export function exportAssetPackZip(pack: GeneratedAssetPack): Uint8Array {
  const files: Record<string, Uint8Array> = {};

  for (const edition of pack.editions) {
    const imgPath = normalizeRelativeAssetPath(edition.imagePath);
    const manPath = normalizeRelativeAssetPath(edition.manifestPath);
    if (!imgPath || !manPath) {
      throw new Error(`Invalid asset path for edition #${edition.edition}`);
    }
    const imgCheck = validatePngBytes(edition.imageBytes, MAX_PNG_DIMENSION_NFT);
    if (!imgCheck.ok) {
      throw new Error(`Invalid PNG for edition #${edition.edition}: ${imgCheck.error}`);
    }
    const manCheck = validateCanonicalManifestBytes(edition.manifestBytes);
    if (!manCheck.ok) {
      throw new Error(
        `Invalid manifest for edition #${edition.edition}: ${manCheck.error}`,
      );
    }
    files[imgPath] = edition.imageBytes;
    files[manPath] = edition.manifestBytes;
  }

  if (pack.collectionManifestBytes) {
    const check = validateCanonicalManifestBytes(pack.collectionManifestBytes);
    if (!check.ok) {
      throw new Error(`Invalid collection manifest: ${check.error}`);
    }
    files[COLLECTION_MANIFEST_PATH] = pack.collectionManifestBytes;
  }

  if (pack.collectionImageBytes) {
    const check = validatePngBytes(
      pack.collectionImageBytes,
      MAX_PNG_DIMENSION_COLLECTION,
    );
    if (!check.ok) {
      throw new Error(`Invalid collection PNG: ${check.error}`);
    }
    files[COLLECTION_IMAGE_PATH] = pack.collectionImageBytes;
  }

  files[COLLECTION_SUMMARY_PATH] = strToU8(
    `${JSON.stringify(pack.summary, null, 2)}\n`,
  );

  return zipSync(files, { level: 6 });
}

function parseAssetPackEntries(
  rawEntries: Array<{ relativePath: string; bytes: Uint8Array }>,
): ImportedAssetPackResult {
  if (rawEntries.length === 0) {
    return { ok: false, error: "Asset pack is empty." };
  }

  const normalizedMap = new Map<string, Uint8Array>();
  for (const entry of rawEntries) {
    const normalized = normalizeRelativeAssetPath(entry.relativePath);
    if (!normalized) {
      return {
        ok: false,
        error: `Unsafe asset path in pack: ${entry.relativePath}`,
      };
    }
    if (normalizedMap.has(normalized)) {
      return {
        ok: false,
        error: `Duplicate asset path in pack: ${normalized}`,
      };
    }
    normalizedMap.set(normalized, entry.bytes);
  }

  const entries = stripSharedTopFolder(normalizedMap);

  // Optional collection-summary.json
  let parsedSummary: CollectionSummary | null = null;
  const summaryBytes = entries.get(COLLECTION_SUMMARY_PATH);
  if (summaryBytes) {
    try {
      const candidate: unknown = JSON.parse(strFromU8(summaryBytes));
      if (
        isPlainRecord(candidate) &&
        candidate.format === "pylon-asset-pack" &&
        candidate.version === 1 &&
        isPlainRecord(candidate.collection) &&
        Array.isArray(candidate.editions)
      ) {
        parsedSummary = candidate as unknown as CollectionSummary;
      } else {
        return { ok: false, error: "Invalid collection-summary.json schema." };
      }
    } catch {
      return { ok: false, error: "collection-summary.json is not valid JSON." };
    }
  }

  // Optional collection manifest + collection image
  let collectionManifest: MediaManifest | undefined;
  let collectionManifestBytes: Uint8Array | undefined;
  const colManBytes = entries.get(COLLECTION_MANIFEST_PATH);
  if (colManBytes) {
    const check = validateCanonicalManifestBytes(colManBytes);
    if (!check.ok) {
      return {
        ok: false,
        error: `Invalid ${COLLECTION_MANIFEST_PATH}: ${check.error}`,
      };
    }
    collectionManifest = check.manifest;
    collectionManifestBytes = colManBytes;
  }

  let collectionImageBytes: Uint8Array | undefined;
  const colImgBytes = entries.get(COLLECTION_IMAGE_PATH);
  if (colImgBytes) {
    const check = validatePngBytes(colImgBytes, MAX_PNG_DIMENSION_COLLECTION);
    if (!check.ok) {
      return {
        ok: false,
        error: `Invalid ${COLLECTION_IMAGE_PATH}: ${check.error}`,
      };
    }
    collectionImageBytes = colImgBytes;
  }

  // Discover all edition manifests sorted numerically
  const editionNumbers: number[] = [];
  for (const key of entries.keys()) {
    const match = MANIFEST_EDITION_RE.exec(key);
    if (match) {
      editionNumbers.push(Number.parseInt(match[1]!, 10));
    }
  }
  editionNumbers.sort((a, b) => a - b);

  if (editionNumbers.length === 0) {
    return {
      ok: false,
      error: "Asset pack must contain at least one manifests/<id>.json file.",
    };
  }

  const summaryEditionByNum = new Map<
    number,
    CollectionSummary["editions"][number]
  >();
  if (parsedSummary) {
    for (const se of parsedSummary.editions) {
      summaryEditionByNum.set(se.edition, se);
    }
  }

  const editions: EditionAsset[] = [];

  for (const editionNum of editionNumbers) {
    const manifestPath = `manifests/${editionNum}.json`;
    const imagePath = `images/${editionNum}.png`;
    const manifestBytes = entries.get(manifestPath)!;
    const imageBytes = entries.get(imagePath);

    if (!imageBytes) {
      return {
        ok: false,
        error: `Missing matching PNG asset ${imagePath} for ${manifestPath}.`,
      };
    }

    const imgCheck = validatePngBytes(imageBytes, MAX_PNG_DIMENSION_NFT);
    if (!imgCheck.ok) {
      return { ok: false, error: `Invalid ${imagePath}: ${imgCheck.error}` };
    }

    const manCheck = validateCanonicalManifestBytes(manifestBytes);
    if (!manCheck.ok) {
      return {
        ok: false,
        error: `Invalid ${manifestPath}: ${manCheck.error}`,
      };
    }

    const manifest = manCheck.manifest;
    if (manifest.image) {
      if (manifest.image.bytes !== imageBytes.byteLength) {
        return {
          ok: false,
          error: `Byte size mismatch between ${manifestPath} (${manifest.image.bytes}) and ${imagePath} (${imageBytes.byteLength}).`,
        };
      }
      if (
        manifest.image.width !== imgCheck.width ||
        manifest.image.height !== imgCheck.height
      ) {
        return {
          ok: false,
          error: `Dimension mismatch between ${manifestPath} (${manifest.image.width}x${manifest.image.height}) and ${imagePath} (${imgCheck.width}x${imgCheck.height}).`,
        };
      }
    }

    const se = summaryEditionByNum.get(editionNum);
    editions.push({
      edition: editionNum,
      name: se?.name ?? manifest.name,
      imagePath,
      manifestPath,
      imageBytes,
      imageWidth: imgCheck.width,
      imageHeight: imgCheck.height,
      imageHash: se?.imageHash ?? manifest.image?.hash ?? "",
      manifest,
      manifestBytes,
      metadataHash: se?.metadataHash ?? "",
      traitSelection: se?.attributes ? { ...se.attributes } : {},
      dataUrl: `data:image/png;base64,${bytesToBase64(imageBytes)}`,
    });
  }

  const first = editions[0]!;
  const summary: CollectionSummary = parsedSummary ?? {
    format: "pylon-asset-pack",
    version: 1,
    protocolVersion: PARANO1D_PROTOCOL_VERSION,
    collection: {
      name: collectionManifest?.name ?? first.name.replace(/\s+#\d+$/, ""),
      ...(collectionManifest?.symbol ? { symbol: collectionManifest.symbol } : {}),
      ...(collectionManifest?.description
        ? { description: collectionManifest.description }
        : {}),
      ...(collectionManifest?.website
        ? { website: collectionManifest.website }
        : {}),
      supply: editions.length,
      seed: "external",
      mode: first.imageWidth <= 64 ? "pixel" : "freehand",
      width: first.imageWidth,
      height: first.imageHeight,
      ...(collectionManifestBytes ? { manifestPath: COLLECTION_MANIFEST_PATH } : {}),
    },
    editions: editions.map((e) => ({
      edition: e.edition,
      name: e.name,
      imagePath: e.imagePath,
      manifestPath: e.manifestPath,
      imageHash: e.imageHash,
      metadataHash: e.metadataHash,
      width: e.imageWidth,
      height: e.imageHeight,
      bytes: e.imageBytes.byteLength,
      attributes: { ...e.traitSelection },
    })),
    rarity: [],
  };

  return {
    ok: true,
    pack: {
      summary,
      ...(collectionManifest ? { collectionManifest } : {}),
      ...(collectionManifestBytes ? { collectionManifestBytes } : {}),
      ...(summary.collection.metadataHash
        ? { collectionMetadataHash: summary.collection.metadataHash }
        : {}),
      ...(collectionImageBytes ? { collectionImageBytes } : {}),
      editions,
    },
  };
}

export function importAssetPackZip(zipBytes: Uint8Array): ImportedAssetPackResult {
  if (zipBytes.byteLength === 0) {
    return { ok: false, error: "Asset pack zip is empty." };
  }

  let unzipped: Record<string, Uint8Array>;
  try {
    unzipped = unzipSync(zipBytes);
  } catch {
    return { ok: false, error: "Failed to unzip asset pack archive." };
  }

  const rawEntries = Object.entries(unzipped).map(([relativePath, bytes]) => ({
    relativePath,
    bytes,
  }));
  return parseAssetPackEntries(rawEntries);
}

export function importAssetPackFiles(
  files: Array<{ relativePath: string; bytes: Uint8Array }>,
): ImportedAssetPackResult {
  return parseAssetPackEntries(files);
}
