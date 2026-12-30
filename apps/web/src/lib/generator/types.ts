import type { MediaManifest, StudioMode } from "@pylon-launchpad/shared";
import type { GeneratedEdition } from "@pylon-launchpad/shared";

export interface RarityVariantStat {
  variantId: string;
  variantName: string;
  weight: number;
  targetPct: number;
  count: number;
  actualPct: number;
  isNone?: boolean;
}

export interface RarityCategoryStat {
  categoryId: string;
  categoryName: string;
  totalCount: number;
  variants: RarityVariantStat[];
}

export type GenerationErrorReason =
  | "no_traits"
  | "insufficient_unique"
  | "exhausted_by_exclusions";

export type GenerationResult =
  | {
      ok: true;
      editions: GeneratedEdition[];
      rarity: RarityCategoryStat[];
      maxPossibleHint: number;
    }
  | {
      ok: false;
      error: string;
      reason: GenerationErrorReason;
      partialEditions: GeneratedEdition[];
      maxPossibleHint: number;
    };

export interface EditionAsset {
  edition: number;
  name: string;
  imagePath: string;
  manifestPath: string;
  imageBytes: Uint8Array;
  imageWidth: number;
  imageHeight: number;
  imageHash: string;
  manifest: MediaManifest;
  manifestBytes: Uint8Array;
  metadataHash: string;
  traitSelection: Record<string, string>;
  dataUrl?: string;
}

export interface CollectionSummary {
  format: "pylon-asset-pack";
  version: 1;
  protocolVersion: string;
  collection: {
    name: string;
    symbol?: string;
    description?: string;
    website?: string;
    supply: number;
    seed: string;
    mode: StudioMode;
    width: number;
    height: number;
    includeTraitsInDescription?: boolean;
    metadataHash?: string;
    manifestPath?: string;
  };
  editions: Array<{
    edition: number;
    name: string;
    imagePath: string;
    manifestPath: string;
    imageHash: string;
    metadataHash: string;
    width: number;
    height: number;
    bytes: number;
    attributes: Record<string, string>;
  }>;
  rarity: RarityCategoryStat[];
}

export interface GeneratedAssetPack {
  summary: CollectionSummary;
  collectionManifest?: MediaManifest;
  collectionManifestBytes?: Uint8Array;
  collectionMetadataHash?: string;
  collectionImageBytes?: Uint8Array;
  editions: EditionAsset[];
}

export type ImportedAssetPackResult =
  | { ok: true; pack: GeneratedAssetPack }
  | { ok: false; error: string };
