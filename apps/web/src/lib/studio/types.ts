import type { StudioProject } from "@pylon-launchpad/shared";

export type ToolType = "brush" | "eraser" | "fill" | "eyedropper";

export interface BrushSettings {
  color: string;
  size: number;
  opacity: number;
  smoothing: number;
  symmetry: boolean;
}

/** Category visibility map keyed by `categoryId`. */
export type StudioLayerVisibility = Record<string, boolean>;

export interface StudioProjectBundle {
  format: "pylon-studio-bundle";
  version: 1;
  project: StudioProject;
  traitVisibility: Record<string, boolean>;
  activeVariantByCategory: Record<string, string | null>;
  /** Maps `variantId -> "traits/<safe-cat>/<variantId>.png"`. */
  assetPaths: Record<string, string>;
}

export interface ImportedStudioBundle {
  project: StudioProject;
  traitVisibility: Record<string, boolean>;
  activeVariantByCategory: Record<string, string | null>;
  pngBytesByVariantId: Record<string, Uint8Array>;
}

export interface RgbaBuffer {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

export interface CompositeLayer {
  buffer: RgbaBuffer;
  opacity: number;
}

export interface Point2D {
  x: number;
  y: number;
}
