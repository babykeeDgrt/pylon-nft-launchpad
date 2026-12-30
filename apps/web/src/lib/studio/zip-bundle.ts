import {
  MAX_PNG_DIMENSION_NFT,
  normalizeRelativeAssetPath,
  validatePngBytes,
  type StudioProject,
} from "@pylon-launchpad/shared";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { slugifySegment } from "./defaults.js";
import type { ImportedStudioBundle, StudioProjectBundle } from "./types.js";

const BUNDLE_FORMAT = "pylon-studio-bundle";
const BUNDLE_VERSION = 1;
const PROJECT_JSON_PATH = "project.json";

const BASE64_CHARS =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof globalThis.btoa === "function") {
    const chunkSize = 0x8000;
    let binary = "";
    for (let i = 0; i < bytes.byteLength; i += chunkSize) {
      const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength));
      binary += String.fromCharCode(...slice);
    }
    return globalThis.btoa(binary);
  }

  let output = "";
  for (let i = 0; i < bytes.byteLength; i += 3) {
    const b0 = bytes[i]!;
    const b1 = i + 1 < bytes.byteLength ? bytes[i + 1]! : 0;
    const b2 = i + 2 < bytes.byteLength ? bytes[i + 2]! : 0;
    const triplet = (b0 << 16) | (b1 << 8) | b2;
    output += BASE64_CHARS[(triplet >> 18) & 0x3f];
    output += BASE64_CHARS[(triplet >> 12) & 0x3f];
    output += i + 1 < bytes.byteLength ? BASE64_CHARS[(triplet >> 6) & 0x3f] : "=";
    output += i + 2 < bytes.byteLength ? BASE64_CHARS[triplet & 0x3f] : "=";
  }
  return output;
}

export function base64ToBytes(b64: string): Uint8Array {
  const cleaned = b64.replace(/\s+/g, "");
  if (cleaned.length === 0) {
    return new Uint8Array(0);
  }

  if (typeof globalThis.atob === "function") {
    const binary = globalThis.atob(cleaned);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  const padding = cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0;
  const outputLength = Math.floor((cleaned.length * 3) / 4) - padding;
  const bytes = new Uint8Array(outputLength);
  let outIdx = 0;

  for (let i = 0; i < cleaned.length; i += 4) {
    const c0 = BASE64_CHARS.indexOf(cleaned[i]!);
    const c1 = BASE64_CHARS.indexOf(cleaned[i + 1]!);
    const c2 = cleaned[i + 2] === "=" ? 0 : BASE64_CHARS.indexOf(cleaned[i + 2]!);
    const c3 = cleaned[i + 3] === "=" ? 0 : BASE64_CHARS.indexOf(cleaned[i + 3]!);
    if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) {
      throw new Error("Invalid base64 string");
    }
    const triplet = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (outIdx < outputLength) bytes[outIdx++] = (triplet >> 16) & 0xff;
    if (outIdx < outputLength) bytes[outIdx++] = (triplet >> 8) & 0xff;
    if (outIdx < outputLength) bytes[outIdx++] = triplet & 0xff;
  }

  return bytes;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertValidProjectShape(value: unknown): asserts value is StudioProject {
  if (!isPlainRecord(value)) {
    throw new Error("Bundle project must be an object");
  }
  if (!isPlainRecord(value.config)) {
    throw new Error("Bundle project.config must be an object");
  }
  const { mode, canvasWidth, canvasHeight } = value.config;
  if (mode !== "freehand" && mode !== "pixel") {
    throw new Error("Bundle project.config.mode must be 'freehand' or 'pixel'");
  }
  if (
    typeof canvasWidth !== "number" ||
    !Number.isFinite(canvasWidth) ||
    canvasWidth <= 0 ||
    typeof canvasHeight !== "number" ||
    !Number.isFinite(canvasHeight) ||
    canvasHeight <= 0
  ) {
    throw new Error("Bundle project canvas dimensions must be positive numbers");
  }
  if (!Array.isArray(value.categories)) {
    throw new Error("Bundle project.categories must be an array");
  }
  for (const cat of value.categories) {
    if (!isPlainRecord(cat) || typeof cat.id !== "string" || !Array.isArray(cat.variants)) {
      throw new Error("Bundle contains an invalid trait category");
    }
    for (const variant of cat.variants) {
      if (!isPlainRecord(variant) || typeof variant.id !== "string") {
        throw new Error("Bundle contains an invalid trait variant");
      }
    }
  }
  if (!Array.isArray(value.exclusions)) {
    throw new Error("Bundle project.exclusions must be an array");
  }
}

export function exportStudioProjectZip(params: {
  project: StudioProject;
  traitVisibility: Record<string, boolean>;
  activeVariantByCategory: Record<string, string | null>;
  pngBytesByVariantId: Record<string, Uint8Array>;
}): Uint8Array {
  const { project, traitVisibility, activeVariantByCategory, pngBytesByVariantId } =
    params;

  const files: Record<string, Uint8Array> = {};
  const assetPaths: Record<string, string> = {};
  const usedPaths = new Set<string>();

  const sanitizedProject: StudioProject = {
    ...project,
    config: { ...project.config },
    exclusions: project.exclusions.map((rule) => ({ ...rule })),
    categories: project.categories.map((category) => {
      const catSlug = slugifySegment(category.name);
      return {
        ...category,
        variants: category.variants.map((variant) => {
          const pngBytes = pngBytesByVariantId[variant.id];
          if (pngBytes && pngBytes.byteLength > 0) {
            const check = validatePngBytes(pngBytes, MAX_PNG_DIMENSION_NFT);
            if (!check.ok) {
              throw new Error(
                `Invalid PNG for trait "${variant.name}" (${variant.id}): ${check.error}`,
              );
            }
            const safeVariantId = slugifySegment(variant.id);
            let candidate = `traits/${catSlug}/${safeVariantId}.png`;
            let counter = 2;
            while (usedPaths.has(candidate)) {
              candidate = `traits/${catSlug}/${safeVariantId}-${counter}.png`;
              counter += 1;
            }
            const normalized = normalizeRelativeAssetPath(candidate);
            if (!normalized) {
              throw new Error(`Invalid generated asset path: ${candidate}`);
            }
            usedPaths.add(normalized);
            assetPaths[variant.id] = normalized;
            files[normalized] = pngBytes;
          }
          // Omit base64 dataUrl from project.json to keep the zip compact.
          return {
            ...variant,
            dataUrl: "",
          };
        }),
      };
    }),
  };

  const bundle: StudioProjectBundle = {
    format: BUNDLE_FORMAT,
    version: BUNDLE_VERSION,
    project: sanitizedProject,
    traitVisibility: { ...traitVisibility },
    activeVariantByCategory: { ...activeVariantByCategory },
    assetPaths,
  };

  files[PROJECT_JSON_PATH] = strToU8(`${JSON.stringify(bundle, null, 2)}\n`);
  return zipSync(files, { level: 6 });
}

export function importStudioProjectZip(
  zipBytes: Uint8Array,
): ImportedStudioBundle {
  if (zipBytes.byteLength === 0) {
    throw new Error("Studio bundle zip is empty");
  }

  let unzipped: Record<string, Uint8Array>;
  try {
    unzipped = unzipSync(zipBytes);
  } catch {
    throw new Error("Failed to read zip archive");
  }

  // Validate every entry path up front to block traversal attacks.
  for (const rawPath of Object.keys(unzipped)) {
    const normalized = normalizeRelativeAssetPath(rawPath);
    if (!normalized) {
      throw new Error(`Unsafe path in studio bundle zip: ${rawPath}`);
    }
  }

  const projectEntry = unzipped[PROJECT_JSON_PATH];
  if (!projectEntry) {
    throw new Error(`Studio bundle zip is missing ${PROJECT_JSON_PATH}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(strFromU8(projectEntry));
  } catch {
    throw new Error("Studio bundle project.json is not valid JSON");
  }

  if (!isPlainRecord(parsed)) {
    throw new Error("Studio bundle project.json must be a JSON object");
  }

  if (parsed.format !== BUNDLE_FORMAT || parsed.version !== BUNDLE_VERSION) {
    throw new Error(
      `Unsupported studio bundle format (expected ${BUNDLE_FORMAT} v${BUNDLE_VERSION})`,
    );
  }

  assertValidProjectShape(parsed.project);

  const rawAssetPaths = isPlainRecord(parsed.assetPaths) ? parsed.assetPaths : {};
  const pngBytesByVariantId: Record<string, Uint8Array> = {};

  for (const [variantId, rawPath] of Object.entries(rawAssetPaths)) {
    if (typeof rawPath !== "string") {
      throw new Error(`Invalid asset path for variant ${variantId}`);
    }
    const normalizedPath = normalizeRelativeAssetPath(rawPath);
    if (!normalizedPath) {
      throw new Error(`Unsafe asset path in studio bundle: ${rawPath}`);
    }
    const entry = unzipped[normalizedPath];
    if (!entry) {
      throw new Error(`Missing PNG asset in studio bundle: ${normalizedPath}`);
    }
    const check = validatePngBytes(entry, MAX_PNG_DIMENSION_NFT);
    if (!check.ok) {
      throw new Error(
        `Invalid PNG asset "${normalizedPath}" in studio bundle: ${check.error}`,
      );
    }
    pngBytesByVariantId[variantId] = entry;
  }

  const traitVisibility: Record<string, boolean> = {};
  if (isPlainRecord(parsed.traitVisibility)) {
    for (const [k, v] of Object.entries(parsed.traitVisibility)) {
      if (typeof v === "boolean") {
        traitVisibility[k] = v;
      }
    }
  }

  const activeVariantByCategory: Record<string, string | null> = {};
  if (isPlainRecord(parsed.activeVariantByCategory)) {
    for (const [k, v] of Object.entries(parsed.activeVariantByCategory)) {
      if (typeof v === "string" || v === null) {
        activeVariantByCategory[k] = v;
      }
    }
  }

  const reconstructedProject: StudioProject = {
    ...parsed.project,
    config: { ...parsed.project.config },
    exclusions: parsed.project.exclusions.map((rule) => ({ ...rule })),
    categories: parsed.project.categories.map((category) => ({
      ...category,
      variants: category.variants.map((variant) => {
        const bytes = pngBytesByVariantId[variant.id];
        return {
          ...variant,
          dataUrl: bytes ? `data:image/png;base64,${bytesToBase64(bytes)}` : variant.dataUrl,
        };
      }),
    })),
  };

  return {
    project: reconstructedProject,
    traitVisibility,
    activeVariantByCategory,
    pngBytesByVariantId,
  };
}
