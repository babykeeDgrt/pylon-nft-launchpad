import type {
  CollectionConfig,
  ExclusionRule,
  StudioProject,
  TraitCategory,
  TraitVariant,
} from "@pylon-launchpad/shared";
import type { StudioLayerVisibility } from "./types.js";
import { bytesToBase64 } from "./zip-bundle.js";

export const STUDIO_DRAFT_DB_NAME = "pylon-launchpad-studio";
export const STUDIO_DRAFT_DB_VERSION = 1;
export const STUDIO_DRAFT_STORE_NAME = "drafts";
export const STUDIO_DRAFT_KEY = "current";

export interface StudioDraftData {
  project: StudioProject;
  traitVisibility: StudioLayerVisibility;
  activeVariantByCategory: Record<string, string | null>;
  pngBytesByVariantId: Record<string, Uint8Array>;
}

export interface StudioDraft extends StudioDraftData {
  version: 1;
  savedAt: string;
}

let memoryFallbackDraft: StudioDraft | null = null;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function copyPngBytesMap(
  input: Record<string, Uint8Array>,
): Record<string, Uint8Array> {
  const out: Record<string, Uint8Array> = {};
  for (const [id, bytes] of Object.entries(input)) {
    if (bytes instanceof Uint8Array) {
      out[id] = new Uint8Array(bytes);
    } else if (ArrayBuffer.isView(bytes)) {
      const view = bytes as ArrayBufferView;
      out[id] = new Uint8Array(
        view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength),
      );
    }
  }
  return out;
}

function cloneVariantForPersistence(
  variant: TraitVariant,
  pngBytesByVariantId: Record<string, Uint8Array>,
): TraitVariant {
  const bytes = pngBytesByVariantId[variant.id];
  const hasNonEmptyBytes = bytes instanceof Uint8Array && bytes.byteLength > 0;
  return {
    id: String(variant.id),
    categoryId: String(variant.categoryId),
    name: String(variant.name),
    width: Number(variant.width),
    height: Number(variant.height),
    dataUrl: hasNonEmptyBytes ? "" : String(variant.dataUrl ?? ""),
    weight: Number(variant.weight),
  };
}

function cloneCategoryForPersistence(
  category: TraitCategory,
  pngBytesByVariantId: Record<string, Uint8Array>,
): TraitCategory {
  return {
    id: String(category.id),
    name: String(category.name),
    zIndex: Number(category.zIndex),
    required: Boolean(category.required),
    variants: Array.isArray(category.variants)
      ? category.variants.map((v) => cloneVariantForPersistence(v, pngBytesByVariantId))
      : [],
  };
}

function cloneExclusion(rule: ExclusionRule): ExclusionRule {
  const cloned: ExclusionRule = {
    id: String(rule.id),
    sourceVariantId: String(rule.sourceVariantId),
    targetVariantId: String(rule.targetVariantId),
  };
  if (typeof rule.reason === "string") {
    cloned.reason = rule.reason;
  }
  return cloned;
}

function cloneConfig(srcConfig: CollectionConfig): CollectionConfig {
  const out: CollectionConfig = {
    name: String(srcConfig.name),
    supply: Number(srcConfig.supply),
    canvasWidth: Number(srcConfig.canvasWidth),
    canvasHeight: Number(srcConfig.canvasHeight),
    mode: srcConfig.mode === "pixel" ? "pixel" : "freehand",
  };
  if (typeof srcConfig.symbol === "string") out.symbol = srcConfig.symbol;
  if (typeof srcConfig.description === "string") out.description = srcConfig.description;
  if (typeof srcConfig.website === "string") out.website = srcConfig.website;
  return out;
}

function cloneTraitVisibility(input: StudioLayerVisibility): StudioLayerVisibility {
  const out: StudioLayerVisibility = {};
  for (const [id, visible] of Object.entries(input)) {
    out[id] = Boolean(visible);
  }
  return out;
}

function cloneActiveVariantMap(
  input: Record<string, string | null>,
): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const [id, variantId] of Object.entries(input)) {
    out[id] = typeof variantId === "string" ? variantId : null;
  }
  return out;
}

function buildPlainDraft(data: StudioDraftData): StudioDraft {
  const pngBytesByVariantId = copyPngBytesMap(data.pngBytesByVariantId);
  const srcProject = data.project;
  const srcConfig = srcProject.config;

  const project: StudioProject = {
    id: String(srcProject.id),
    config: cloneConfig(srcConfig),
    categories: Array.isArray(srcProject.categories)
      ? srcProject.categories.map((c) => cloneCategoryForPersistence(c, pngBytesByVariantId))
      : [],
    exclusions: Array.isArray(srcProject.exclusions)
      ? srcProject.exclusions.map(cloneExclusion)
      : [],
    seed: String(srcProject.seed),
    updatedAt: String(srcProject.updatedAt),
  };

  return {
    version: 1,
    savedAt: new Date().toISOString(),
    project,
    traitVisibility: cloneTraitVisibility(data.traitVisibility),
    activeVariantByCategory: cloneActiveVariantMap(data.activeVariantByCategory),
    pngBytesByVariantId,
  };
}

function hydrateLoadedDraft(raw: unknown): StudioDraft | null {
  if (!isPlainObject(raw)) return null;
  if (raw.version !== 1) return null;
  if (typeof raw.savedAt !== "string") return null;
  if (!isPlainObject(raw.project)) return null;
  if (!isPlainObject(raw.project.config)) return null;
  if (!Array.isArray(raw.project.categories)) return null;

  const config = raw.project.config;
  if (config.mode !== "freehand" && config.mode !== "pixel") return null;
  if (
    typeof config.canvasWidth !== "number" ||
    !Number.isFinite(config.canvasWidth) ||
    config.canvasWidth <= 0 ||
    typeof config.canvasHeight !== "number" ||
    !Number.isFinite(config.canvasHeight) ||
    config.canvasHeight <= 0
  ) {
    return null;
  }

  const rawBytesMap = isPlainObject(raw.pngBytesByVariantId) ? raw.pngBytesByVariantId : {};
  const pngBytesByVariantId: Record<string, Uint8Array> = {};
  for (const [id, val] of Object.entries(rawBytesMap)) {
    if (val instanceof Uint8Array) {
      pngBytesByVariantId[id] = new Uint8Array(val);
    } else if (ArrayBuffer.isView(val)) {
      const view = val as ArrayBufferView;
      pngBytesByVariantId[id] = new Uint8Array(
        view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength),
      );
    } else if (val instanceof ArrayBuffer) {
      pngBytesByVariantId[id] = new Uint8Array(val.slice(0));
    }
  }

  const categories: TraitCategory[] = [];
  for (const rawCat of raw.project.categories) {
    if (!isPlainObject(rawCat) || typeof rawCat.id !== "string" || typeof rawCat.name !== "string") {
      return null;
    }
    const rawVariants = Array.isArray(rawCat.variants) ? rawCat.variants : [];
    const variants: TraitVariant[] = [];
    for (const rawVar of rawVariants) {
      if (!isPlainObject(rawVar) || typeof rawVar.id !== "string") {
        return null;
      }
      const bytes = pngBytesByVariantId[rawVar.id];
      const existingDataUrl = typeof rawVar.dataUrl === "string" ? rawVar.dataUrl : "";
      const dataUrl =
        existingDataUrl.length === 0 && bytes && bytes.byteLength > 0
          ? `data:image/png;base64,${bytesToBase64(bytes)}`
          : existingDataUrl;

      variants.push({
        id: rawVar.id,
        categoryId: typeof rawVar.categoryId === "string" ? rawVar.categoryId : rawCat.id,
        name: typeof rawVar.name === "string" ? rawVar.name : rawVar.id,
        width:
          typeof rawVar.width === "number" && Number.isFinite(rawVar.width)
            ? rawVar.width
            : config.canvasWidth,
        height:
          typeof rawVar.height === "number" && Number.isFinite(rawVar.height)
            ? rawVar.height
            : config.canvasHeight,
        dataUrl,
        weight:
          typeof rawVar.weight === "number" && Number.isFinite(rawVar.weight)
            ? rawVar.weight
            : 10,
      });
    }

    categories.push({
      id: rawCat.id,
      name: rawCat.name,
      zIndex:
        typeof rawCat.zIndex === "number" && Number.isFinite(rawCat.zIndex)
          ? rawCat.zIndex
          : categories.length,
      required: Boolean(rawCat.required),
      variants,
    });
  }

  const exclusions: ExclusionRule[] = [];
  if (Array.isArray(raw.project.exclusions)) {
    for (const rawRule of raw.project.exclusions) {
      if (
        !isPlainObject(rawRule) ||
        typeof rawRule.id !== "string" ||
        typeof rawRule.sourceVariantId !== "string" ||
        typeof rawRule.targetVariantId !== "string"
      ) {
        continue;
      }
      const rule: ExclusionRule = {
        id: rawRule.id,
        sourceVariantId: rawRule.sourceVariantId,
        targetVariantId: rawRule.targetVariantId,
      };
      if (typeof rawRule.reason === "string") {
        rule.reason = rawRule.reason;
      }
      exclusions.push(rule);
    }
  }

  const traitVisibility: StudioLayerVisibility = {};
  if (isPlainObject(raw.traitVisibility)) {
    for (const [id, visible] of Object.entries(raw.traitVisibility)) {
      traitVisibility[id] = Boolean(visible);
    }
  }

  const activeVariantByCategory: Record<string, string | null> = {};
  if (isPlainObject(raw.activeVariantByCategory)) {
    for (const [id, variantId] of Object.entries(raw.activeVariantByCategory)) {
      activeVariantByCategory[id] = typeof variantId === "string" ? variantId : null;
    }
  }

  const hydratedConfig: CollectionConfig = {
    name: typeof config.name === "string" ? config.name : "Untitled Collection",
    supply:
      typeof config.supply === "number" && Number.isFinite(config.supply)
        ? config.supply
        : 1,
    canvasWidth: config.canvasWidth,
    canvasHeight: config.canvasHeight,
    mode: config.mode,
  };
  if (typeof config.symbol === "string") hydratedConfig.symbol = config.symbol;
  if (typeof config.description === "string") hydratedConfig.description = config.description;
  if (typeof config.website === "string") hydratedConfig.website = config.website;

  return {
    version: 1,
    savedAt: raw.savedAt,
    project: {
      id: typeof raw.project.id === "string" ? raw.project.id : "studio-draft",
      config: hydratedConfig,
      categories,
      exclusions,
      seed: typeof raw.project.seed === "string" ? raw.project.seed : "pylon",
      updatedAt:
        typeof raw.project.updatedAt === "string" ? raw.project.updatedAt : raw.savedAt,
    },
    traitVisibility,
    activeVariantByCategory,
    pngBytesByVariantId,
  };
}

function getIndexedDbFactory(): IDBFactory | null {
  try {
    if (typeof globalThis.indexedDB === "undefined" || globalThis.indexedDB === null) {
      return null;
    }
    return globalThis.indexedDB;
  } catch {
    return null;
  }
}

function openStudioDraftDb(): Promise<IDBDatabase | null> {
  const factory = getIndexedDbFactory();
  if (!factory) return Promise.resolve(null);

  return new Promise((resolve) => {
    let request: IDBOpenDBRequest;
    try {
      request = factory.open(STUDIO_DRAFT_DB_NAME, STUDIO_DRAFT_DB_VERSION);
    } catch {
      resolve(null);
      return;
    }

    request.onupgradeneeded = () => {
      try {
        const db = request.result;
        if (!db.objectStoreNames.contains(STUDIO_DRAFT_STORE_NAME)) {
          db.createObjectStore(STUDIO_DRAFT_STORE_NAME);
        }
      } catch {
        // Ignore upgrade errors; caller falls back to memory.
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
  });
}

export async function saveStudioDraft(data: StudioDraftData): Promise<void> {
  const draft = buildPlainDraft(data);
  memoryFallbackDraft = draft;

  const db = await openStudioDraftDb();
  if (!db) return;

  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STUDIO_DRAFT_STORE_NAME, "readwrite");
      const store = tx.objectStore(STUDIO_DRAFT_STORE_NAME);
      const req = store.put(draft, STUDIO_DRAFT_KEY);
      req.onerror = () => reject(req.error ?? new Error("Failed to save studio draft"));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("Studio draft transaction failed"));
      tx.onabort = () => reject(tx.error ?? new Error("Studio draft transaction aborted"));
    });
  } catch {
    // Keep memoryFallbackDraft on IndexedDB failure.
  } finally {
    try {
      db.close();
    } catch {
      // Ignore close errors.
    }
  }
}

export async function loadStudioDraft(): Promise<StudioDraft | null> {
  const db = await openStudioDraftDb();
  if (!db) {
    return hydrateLoadedDraft(memoryFallbackDraft);
  }

  try {
    const raw = await new Promise<unknown>((resolve, reject) => {
      const tx = db.transaction(STUDIO_DRAFT_STORE_NAME, "readonly");
      const store = tx.objectStore(STUDIO_DRAFT_STORE_NAME);
      const req = store.get(STUDIO_DRAFT_KEY);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error("Failed to load studio draft"));
    });
    if (raw === undefined || raw === null) {
      return null;
    }
    return hydrateLoadedDraft(raw);
  } catch {
    return hydrateLoadedDraft(memoryFallbackDraft);
  } finally {
    try {
      db.close();
    } catch {
      // Ignore close errors.
    }
  }
}

export async function clearStudioDraft(): Promise<void> {
  memoryFallbackDraft = null;

  const db = await openStudioDraftDb();
  if (!db) return;

  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STUDIO_DRAFT_STORE_NAME, "readwrite");
      const store = tx.objectStore(STUDIO_DRAFT_STORE_NAME);
      const req = store.delete(STUDIO_DRAFT_KEY);
      req.onerror = () => reject(req.error ?? new Error("Failed to clear studio draft"));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("Studio draft clear failed"));
      tx.onabort = () => reject(tx.error ?? new Error("Studio draft clear aborted"));
    });
  } catch {
    // Ignore IndexedDB clear errors.
  } finally {
    try {
      db.close();
    } catch {
      // Ignore close errors.
    }
  }
}
