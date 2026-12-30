import type {
  StudioMode,
  StudioProject,
  TraitCategory,
  TraitVariant,
} from "@pylon-launchpad/shared";

export const DEFAULT_PALETTE: string[] = [
  "#0b0d10",
  "#1f2937",
  "#64748b",
  "#e2e8f0",
  "#ffffff",
  "#f59e0b",
  "#fbbf24",
  "#f97316",
  "#ef4444",
  "#ec4899",
  "#a855f7",
  "#6366f1",
  "#38bdf8",
  "#14b8a6",
  "#22c55e",
  "#84cc16",
];

export const DEFAULT_CATEGORY_NAMES = [
  "Background",
  "Body",
  "Eyes",
  "Headwear",
  "Accessory",
] as const;

export function slugifySegment(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug.length > 0 ? slug : "item";
}

function makeId(prefix: string): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return `${prefix}-${globalThis.crypto.randomUUID().slice(0, 8)}`;
  }
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
}

export function createVariantId(): string {
  return makeId("var");
}

export function createCategory(
  name: string,
  zIndex: number,
  required: boolean = false,
): TraitCategory {
  return {
    id: makeId("cat"),
    name: name.trim() || `Layer ${zIndex + 1}`,
    zIndex,
    required,
    variants: [],
  };
}

export function createVariant(
  categoryId: string,
  name: string,
  width: number,
  height: number,
  dataUrl: string = "",
  weight: number = 10,
): TraitVariant {
  return {
    id: createVariantId(),
    categoryId,
    name: name.trim() || "Trait",
    weight: Number.isFinite(weight) && weight > 0 ? weight : 10,
    dataUrl,
    width,
    height,
  };
}

export function createDefaultStudioProject(
  mode: StudioMode = "freehand",
  size?: number,
): StudioProject {
  const defaultDim = mode === "pixel" ? 32 : 512;
  const dim =
    typeof size === "number" && Number.isFinite(size) && size > 0
      ? Math.floor(size)
      : defaultDim;

  const categories = DEFAULT_CATEGORY_NAMES.map((name, index) =>
    createCategory(name, index, index === 0 || index === 1),
  );

  return {
    id: makeId("proj"),
    config: {
      name: "Untitled Collection",
      symbol: "PYL",
      description: "",
      website: "",
      supply: 100,
      canvasWidth: dim,
      canvasHeight: dim,
      mode,
    },
    categories,
    exclusions: [],
    seed: "pylon-seed-1",
    updatedAt: new Date().toISOString(),
  };
}

export function createEmptyProject(
  mode: StudioMode = "freehand",
  size?: number,
): StudioProject {
  return createDefaultStudioProject(mode, size);
}
