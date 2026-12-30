import {
  MAX_PNG_DIMENSION_NFT,
} from "@pylon-launchpad/shared";
import type { CompositeLayer, Point2D, RgbaBuffer } from "./types.js";

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function clampByte(value: number): number {
  return clamp(Math.round(value), 0, 255);
}

export function createBlankRgba(width: number, height: number): RgbaBuffer {
  const safeW = Math.max(1, Math.floor(width));
  const safeH = Math.max(1, Math.floor(height));
  return {
    width: safeW,
    height: safeH,
    data: new Uint8ClampedArray(safeW * safeH * 4),
  };
}

export function cloneRgba(buf: RgbaBuffer): RgbaBuffer {
  return {
    width: buf.width,
    height: buf.height,
    data: new Uint8ClampedArray(buf.data),
  };
}

export function hexToRgba(
  hex: string,
  opacity: number = 1,
): [number, number, number, number] {
  const cleaned = hex.trim().replace(/^#/, "");
  let r = 0;
  let g = 0;
  let b = 0;
  let a = 255;

  if (cleaned.length === 3 || cleaned.length === 4) {
    r = Number.parseInt(cleaned[0]! + cleaned[0]!, 16);
    g = Number.parseInt(cleaned[1]! + cleaned[1]!, 16);
    b = Number.parseInt(cleaned[2]! + cleaned[2]!, 16);
    if (cleaned.length === 4) {
      a = Number.parseInt(cleaned[3]! + cleaned[3]!, 16);
    }
  } else if (cleaned.length === 6 || cleaned.length === 8) {
    r = Number.parseInt(cleaned.slice(0, 2), 16);
    g = Number.parseInt(cleaned.slice(2, 4), 16);
    b = Number.parseInt(cleaned.slice(4, 6), 16);
    if (cleaned.length === 8) {
      a = Number.parseInt(cleaned.slice(6, 8), 16);
    }
  }

  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) || Number.isNaN(a)) {
    return [0, 0, 0, clampByte(255 * clamp(opacity, 0, 1))];
  }

  return [
    clampByte(r),
    clampByte(g),
    clampByte(b),
    clampByte(a * clamp(opacity, 0, 1)),
  ];
}

export function rgbaToHex(r: number, g: number, b: number): string {
  const toHex = (channel: number): string =>
    clampByte(channel).toString(16).padStart(2, "0");
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

export function samplePixelHex(
  buf: RgbaBuffer,
  x: number,
  y: number,
): string | null {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  if (ix < 0 || iy < 0 || ix >= buf.width || iy >= buf.height) {
    return null;
  }
  const idx = (iy * buf.width + ix) * 4;
  const a = buf.data[idx + 3] ?? 0;
  if (a === 0) {
    return null;
  }
  return rgbaToHex(buf.data[idx]!, buf.data[idx + 1]!, buf.data[idx + 2]!);
}

export function mirrorX(x: number, width: number): number {
  return width - 1 - x;
}

/**
 * Computes nearest-neighbor integer upscale dimensions for Pixel mode exports,
 * strictly capped to `maxDim` (defaults to Parano1d NFT max 2,048×2,048 px).
 */
export function computePixelExportSize(
  width: number,
  height: number,
  targetDim: number = 512,
  maxDim: number = MAX_PNG_DIMENSION_NFT,
): { width: number; height: number; scale: number } {
  const safeW = Math.max(1, Math.floor(width));
  const safeH = Math.max(1, Math.floor(height));
  const safeMax = Math.max(1, Math.floor(maxDim));
  const safeTarget = Math.min(safeMax, Math.max(1, Math.floor(targetDim)));
  const maxSrc = Math.max(safeW, safeH);

  if (maxSrc >= safeMax) {
    const downScale = safeMax / maxSrc;
    return {
      width: Math.max(1, Math.round(safeW * downScale)),
      height: Math.max(1, Math.round(safeH * downScale)),
      scale: downScale,
    };
  }

  const maxIntegerScale = Math.max(1, Math.floor(safeMax / maxSrc));
  const preferredScale = Math.max(1, Math.floor(safeTarget / maxSrc));
  const scale = Math.min(maxIntegerScale, preferredScale);

  return {
    width: safeW * scale,
    height: safeH * scale,
    scale,
  };
}

export function interpolateStrokePoints(
  from: Point2D,
  to: Point2D,
  spacing: number = 1,
): Point2D[] {
  const step = Math.max(0.25, spacing);
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy);

  if (dist === 0) {
    return [{ x: to.x, y: to.y }];
  }

  const count = Math.max(1, Math.ceil(dist / step));
  const points: Point2D[] = [];
  for (let i = 0; i <= count; i += 1) {
    const t = i / count;
    points.push({
      x: from.x + dx * t,
      y: from.y + dy * t,
    });
  }
  return points;
}

export function smoothPoint(
  prev: Point2D,
  next: Point2D,
  smoothing: number,
): Point2D {
  const s = clamp(smoothing, 0, 0.95);
  const alpha = 1 - s;
  return {
    x: prev.x + (next.x - prev.x) * alpha,
    y: prev.y + (next.y - prev.y) * alpha,
  };
}

function blendPixelSourceOver(
  data: Uint8ClampedArray,
  idx: number,
  sr: number,
  sg: number,
  sb: number,
  srcAlphaNorm: number,
): void {
  if (srcAlphaNorm <= 0) {
    return;
  }
  const dstA = data[idx + 3]! / 255;
  const outA = srcAlphaNorm + dstA * (1 - srcAlphaNorm);
  if (outA <= 0) {
    return;
  }
  const dr = data[idx]!;
  const dg = data[idx + 1]!;
  const db = data[idx + 2]!;
  data[idx] = clampByte((sr * srcAlphaNorm + dr * dstA * (1 - srcAlphaNorm)) / outA);
  data[idx + 1] = clampByte((sg * srcAlphaNorm + dg * dstA * (1 - srcAlphaNorm)) / outA);
  data[idx + 2] = clampByte((sb * srcAlphaNorm + db * dstA * (1 - srcAlphaNorm)) / outA);
  data[idx + 3] = clampByte(outA * 255);
}

function erasePixel(
  data: Uint8ClampedArray,
  idx: number,
  eraseAlphaNorm: number,
): void {
  if (eraseAlphaNorm <= 0) {
    return;
  }
  const dstA = data[idx + 3]! / 255;
  const nextA = dstA * (1 - clamp(eraseAlphaNorm, 0, 1));
  if (nextA <= 0.002) {
    data[idx] = 0;
    data[idx + 1] = 0;
    data[idx + 2] = 0;
    data[idx + 3] = 0;
  } else {
    data[idx + 3] = clampByte(nextA * 255);
  }
}

function stampDabAt(
  buf: RgbaBuffer,
  cx: number,
  cy: number,
  radius: number,
  color: [number, number, number, number],
  eraser: boolean,
  pixelCrisp: boolean,
): void {
  const { width, height, data } = buf;
  const baseAlpha = color[3] / 255;

  if (pixelCrisp) {
    const ixCenter = Math.floor(cx);
    const iyCenter = Math.floor(cy);
    if (radius <= 0.75) {
      if (ixCenter >= 0 && iyCenter >= 0 && ixCenter < width && iyCenter < height) {
        const idx = (iyCenter * width + ixCenter) * 4;
        if (eraser) {
          erasePixel(data, idx, baseAlpha > 0 ? baseAlpha : 1);
        } else {
          blendPixelSourceOver(data, idx, color[0], color[1], color[2], baseAlpha);
        }
      }
      return;
    }

    const rInt = Math.max(1, Math.round(radius));
    const minX = Math.max(0, ixCenter - rInt);
    const maxX = Math.min(width - 1, ixCenter + rInt);
    const minY = Math.max(0, iyCenter - rInt);
    const maxY = Math.min(height - 1, iyCenter + rInt);
    const rSq = rInt * rInt;

    for (let y = minY; y <= maxY; y += 1) {
      const dy = y - iyCenter;
      for (let x = minX; x <= maxX; x += 1) {
        const dx = x - ixCenter;
        if (dx * dx + dy * dy <= rSq) {
          const idx = (y * width + x) * 4;
          if (eraser) {
            erasePixel(data, idx, baseAlpha > 0 ? baseAlpha : 1);
          } else {
            blendPixelSourceOver(data, idx, color[0], color[1], color[2], baseAlpha);
          }
        }
      }
    }
    return;
  }

  // Smooth freehand circular dab with gentle 1px antialiased feather edge.
  const r = Math.max(0.5, radius);
  const outer = r + 0.5;
  const minX = Math.max(0, Math.floor(cx - outer));
  const maxX = Math.min(width - 1, Math.ceil(cx + outer));
  const minY = Math.max(0, Math.floor(cy - outer));
  const maxY = Math.min(height - 1, Math.ceil(cy + outer));

  for (let y = minY; y <= maxY; y += 1) {
    const dy = y - cy;
    for (let x = minX; x <= maxX; x += 1) {
      const dx = x - cx;
      const dist = Math.hypot(dx, dy);
      if (dist > outer) {
        continue;
      }
      const coverage = dist <= r - 0.5 ? 1 : clamp((outer - dist), 0, 1);
      const effAlpha = (eraser && baseAlpha === 0 ? 1 : baseAlpha) * coverage;
      const idx = (y * width + x) * 4;
      if (eraser) {
        erasePixel(data, idx, effAlpha);
      } else {
        blendPixelSourceOver(data, idx, color[0], color[1], color[2], effAlpha);
      }
    }
  }
}

export function applyDab(
  buf: RgbaBuffer,
  cx: number,
  cy: number,
  opts: {
    radius: number;
    color: [number, number, number, number];
    eraser: boolean;
    pixelCrisp: boolean;
    symmetry: boolean;
  },
): void {
  stampDabAt(buf, cx, cy, opts.radius, opts.color, opts.eraser, opts.pixelCrisp);
  if (opts.symmetry) {
    const mx = opts.pixelCrisp
      ? mirrorX(Math.floor(cx), buf.width)
      : buf.width - 1 - cx;
    const isSamePixel = opts.pixelCrisp
      ? Math.floor(mx) === Math.floor(cx)
      : Math.abs(mx - cx) < 0.001;
    if (!isSamePixel) {
      stampDabAt(buf, mx, cy, opts.radius, opts.color, opts.eraser, opts.pixelCrisp);
    }
  }
}

export function floodFill(
  buf: RgbaBuffer,
  startX: number,
  startY: number,
  fillColor: [number, number, number, number],
  tolerance: number = 0,
  symmetry: boolean = false,
): number {
  const { width, height, data } = buf;
  const totalPixels = width * height;
  const sy = Math.floor(startY);
  const sx = Math.floor(startX);

  if (sx < 0 || sy < 0 || sx >= width || sy >= height) {
    return 0;
  }

  const tol = Math.max(0, tolerance);
  const visited = new Uint8Array(totalPixels);
  const seeds: Array<[number, number]> = [[sx, sy]];
  if (symmetry) {
    const mx = mirrorX(sx, width);
    if (mx !== sx) {
      seeds.push([mx, sy]);
    }
  }

  const queueX = new Int32Array(totalPixels);
  const queueY = new Int32Array(totalPixels);
  let modified = 0;

  for (const [seedX, seedY] of seeds) {
    const seedPixel = seedY * width + seedX;
    if (visited[seedPixel]) {
      continue;
    }

    const seedIdx = seedPixel * 4;
    const tr = data[seedIdx]!;
    const tg = data[seedIdx + 1]!;
    const tb = data[seedIdx + 2]!;
    const ta = data[seedIdx + 3]!;

    if (
      tol === 0 &&
      tr === fillColor[0] &&
      tg === fillColor[1] &&
      tb === fillColor[2] &&
      ta === fillColor[3]
    ) {
      continue;
    }

    let head = 0;
    let tail = 0;
    queueX[tail] = seedX;
    queueY[tail] = seedY;
    tail += 1;
    visited[seedPixel] = 1;

    while (head < tail) {
      const x = queueX[head]!;
      const y = queueY[head]!;
      head += 1;

      const pixelIndex = y * width + x;
      const idx = pixelIndex * 4;
      const dr = Math.abs(data[idx]! - tr);
      const dg = Math.abs(data[idx + 1]! - tg);
      const db = Math.abs(data[idx + 2]! - tb);
      const da = Math.abs(data[idx + 3]! - ta);

      if (dr > tol || dg > tol || db > tol || da > tol) {
        continue;
      }

      if (
        data[idx] !== fillColor[0] ||
        data[idx + 1] !== fillColor[1] ||
        data[idx + 2] !== fillColor[2] ||
        data[idx + 3] !== fillColor[3]
      ) {
        data[idx] = fillColor[0];
        data[idx + 1] = fillColor[1];
        data[idx + 2] = fillColor[2];
        data[idx + 3] = fillColor[3];
        modified += 1;
      }

      if (x > 0) {
        const next = pixelIndex - 1;
        if (!visited[next]) {
          visited[next] = 1;
          queueX[tail] = x - 1;
          queueY[tail] = y;
          tail += 1;
        }
      }
      if (x + 1 < width) {
        const next = pixelIndex + 1;
        if (!visited[next]) {
          visited[next] = 1;
          queueX[tail] = x + 1;
          queueY[tail] = y;
          tail += 1;
        }
      }
      if (y > 0) {
        const next = pixelIndex - width;
        if (!visited[next]) {
          visited[next] = 1;
          queueX[tail] = x;
          queueY[tail] = y - 1;
          tail += 1;
        }
      }
      if (y + 1 < height) {
        const next = pixelIndex + width;
        if (!visited[next]) {
          visited[next] = 1;
          queueX[tail] = x;
          queueY[tail] = y + 1;
          tail += 1;
        }
      }
    }
  }

  return modified;
}

export function compositeRgbaBuffers(
  width: number,
  height: number,
  layers: CompositeLayer[],
): RgbaBuffer {
  const out = createBlankRgba(width, height);
  const outData = out.data;

  for (const layer of layers) {
    const opacity = clamp(layer.opacity, 0, 1);
    if (opacity <= 0) {
      continue;
    }

    const src = layer.buffer;
    const copyW = Math.min(out.width, src.width);
    const copyH = Math.min(out.height, src.height);
    const srcData = src.data;

    for (let y = 0; y < copyH; y += 1) {
      const srcRow = y * src.width;
      const outRow = y * out.width;
      for (let x = 0; x < copyW; x += 1) {
        const sIdx = (srcRow + x) * 4;
        const srcA = (srcData[sIdx + 3]! / 255) * opacity;
        if (srcA <= 0) {
          continue;
        }
        const oIdx = (outRow + x) * 4;
        blendPixelSourceOver(
          outData,
          oIdx,
          srcData[sIdx]!,
          srcData[sIdx + 1]!,
          srcData[sIdx + 2]!,
          srcA,
        );
      }
    }
  }

  return out;
}
