/**
 * Zero-dependency pure TypeScript QR Code generator (ISO/IEC 18004).
 * Byte mode, Error Correction Level M, automatic version 1..10 selection.
 * Sized cleanly for Parano1d `o1…` addresses (~62 chars → Version 4-M).
 */

export interface QrMatrix {
  version: number;
  size: number;
  modules: boolean[][];
}

export interface QrSvgOptions {
  /** Quiet-zone border width in modules (ISO minimum is 4). */
  margin?: number;
  /** Foreground module fill color. */
  darkColor?: string;
  /** Background fill color. */
  lightColor?: string;
  /** Optional rendered SVG width/height in pixels (defaults to responsive viewBox). */
  size?: number;
  /** Accessible `<title>` and `aria-label`. */
  title?: string;
  /** Optional CSS class attribute. */
  className?: string;
}

interface VersionSpec {
  version: number;
  dataCodewords: number;
  ecPerBlock: number;
  blocks: readonly [number, number][]; // [numBlocks, dataCodewordsPerBlock]
  alignmentCenters: readonly number[];
  byteCapacity: number;
}

// ISO/IEC 18004 Table 7 / Table 9 for Error Correction Level M, Versions 1..10.
const VERSION_SPECS_M: readonly VersionSpec[] = [
  { version: 1, dataCodewords: 16, ecPerBlock: 10, blocks: [[1, 16]], alignmentCenters: [], byteCapacity: 14 },
  { version: 2, dataCodewords: 28, ecPerBlock: 16, blocks: [[1, 28]], alignmentCenters: [6, 18], byteCapacity: 26 },
  { version: 3, dataCodewords: 44, ecPerBlock: 26, blocks: [[1, 44]], alignmentCenters: [6, 22], byteCapacity: 42 },
  { version: 4, dataCodewords: 64, ecPerBlock: 18, blocks: [[2, 32]], alignmentCenters: [6, 26], byteCapacity: 62 },
  { version: 5, dataCodewords: 86, ecPerBlock: 24, blocks: [[2, 43]], alignmentCenters: [6, 30], byteCapacity: 84 },
  { version: 6, dataCodewords: 108, ecPerBlock: 16, blocks: [[4, 27]], alignmentCenters: [6, 34], byteCapacity: 106 },
  { version: 7, dataCodewords: 124, ecPerBlock: 18, blocks: [[4, 31]], alignmentCenters: [6, 22, 38], byteCapacity: 122 },
  { version: 8, dataCodewords: 154, ecPerBlock: 22, blocks: [[2, 38], [2, 39]], alignmentCenters: [6, 24, 42], byteCapacity: 152 },
  { version: 9, dataCodewords: 182, ecPerBlock: 22, blocks: [[3, 36], [2, 37]], alignmentCenters: [6, 26, 46], byteCapacity: 180 },
  { version: 10, dataCodewords: 216, ecPerBlock: 26, blocks: [[4, 43], [1, 44]], alignmentCenters: [6, 28, 50], byteCapacity: 213 },
];

// ECC Level M format indicator is 00 (0).
const ECC_FORMAT_BITS_M = 0;

// --- GF(256) arithmetic with primitive polynomial 0x11d ---
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255]!;
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j += 1) {
      next[j] = next[j]! ^ poly[j]!;
      next[j + 1] = next[j + 1]! ^ gfMul(poly[j]!, factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEcc(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i]! ^ rem[0]!;
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j += 1) {
        rem[j] = rem[j]! ^ gfMul(gen[j + 1]!, factor);
      }
    }
  }
  return rem;
}

function appendBits(out: number[], value: number, bitCount: number): void {
  for (let i = bitCount - 1; i >= 0; i -= 1) {
    out.push((value >>> i) & 1);
  }
}

function pickVersionSpec(byteLength: number): VersionSpec {
  for (const spec of VERSION_SPECS_M) {
    if (byteLength <= spec.byteCapacity) {
      return spec;
    }
  }
  throw new Error(
    `QR payload too long (${byteLength} bytes; max ${VERSION_SPECS_M[VERSION_SPECS_M.length - 1]!.byteCapacity} bytes at ECC M).`,
  );
}

function encodeDataCodewords(bytes: Uint8Array, spec: VersionSpec): Uint8Array {
  const bits: number[] = [];
  // Byte mode indicator: 0100
  appendBits(bits, 0b0100, 4);
  // Character count indicator (8 bits for versions 1..9, 16 bits for version 10+)
  const ccBits = spec.version <= 9 ? 8 : 16;
  appendBits(bits, bytes.length, ccBits);

  for (let i = 0; i < bytes.length; i += 1) {
    appendBits(bits, bytes[i]!, 8);
  }

  const totalBits = spec.dataCodewords * 8;
  const terminatorLen = Math.min(4, totalBits - bits.length);
  appendBits(bits, 0, terminatorLen);

  while (bits.length % 8 !== 0) {
    bits.push(0);
  }

  const codewords = new Uint8Array(spec.dataCodewords);
  let byteIdx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j += 1) {
      b = (b << 1) | bits[i + j]!;
    }
    codewords[byteIdx++] = b;
  }

  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (byteIdx < spec.dataCodewords) {
    codewords[byteIdx++] = padBytes[padIdx % 2]!;
    padIdx += 1;
  }

  return codewords;
}

function interleaveWithEcc(data: Uint8Array, spec: VersionSpec): Uint8Array {
  const dataBlocks: Uint8Array[] = [];
  const eccBlocks: Uint8Array[] = [];
  let offset = 0;
  let maxDataLen = 0;

  for (const [count, len] of spec.blocks) {
    for (let i = 0; i < count; i += 1) {
      const slice = data.slice(offset, offset + len);
      offset += len;
      dataBlocks.push(slice);
      eccBlocks.push(rsComputeEcc(slice, spec.ecPerBlock));
      if (len > maxDataLen) maxDataLen = len;
    }
  }

  const out: number[] = [];
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const block of dataBlocks) {
      if (i < block.length) {
        out.push(block[i]!);
      }
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (const block of eccBlocks) {
      out.push(block[i]!);
    }
  }

  return Uint8Array.from(out);
}

function drawFunctionPatterns(
  size: number,
  spec: VersionSpec,
): { modules: boolean[][]; isFunction: boolean[][] } {
  const modules: boolean[][] = Array.from({ length: size }, () => Array(size).fill(false));
  const isFunction: boolean[][] = Array.from({ length: size }, () => Array(size).fill(false));

  const setFunc = (x: number, y: number, dark: boolean): void => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    modules[y]![x] = dark;
    isFunction[y]![x] = true;
  };

  const drawFinder = (cx: number, cy: number): void => {
    for (let dy = -4; dy <= 4; dy += 1) {
      for (let dx = -4; dx <= 4; dx += 1) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        const x = cx + dx;
        const y = cy + dy;
        if (x < 0 || y < 0 || x >= size || y >= size) continue;
        const dark = dist !== 2 && dist !== 4;
        setFunc(x, y, dark);
      }
    }
  };

  drawFinder(3, 3);
  drawFinder(size - 4, 3);
  drawFinder(3, size - 4);

  // Timing patterns
  for (let i = 0; i < size; i += 1) {
    if (!isFunction[6]![i]) setFunc(i, 6, i % 2 === 0);
    if (!isFunction[i]![6]) setFunc(6, i, i % 2 === 0);
  }

  // Alignment patterns
  const centers = spec.alignmentCenters;
  for (let i = 0; i < centers.length; i += 1) {
    for (let j = 0; j < centers.length; j += 1) {
      // Skip corners overlapping finders
      if (
        (i === 0 && j === 0) ||
        (i === 0 && j === centers.length - 1) ||
        (i === centers.length - 1 && j === 0)
      ) {
        continue;
      }
      const cx = centers[i]!;
      const cy = centers[j]!;
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          const dist = Math.max(Math.abs(dx), Math.abs(dy));
          setFunc(cx + dx, cy + dy, dist !== 1);
        }
      }
    }
  }

  // Reserve format info bits (written later per mask)
  for (let i = 0; i <= 5; i += 1) setFunc(8, i, false);
  setFunc(8, 7, false);
  setFunc(8, 8, false);
  setFunc(7, 8, false);
  for (let i = 9; i < 15; i += 1) setFunc(14 - i, 8, false);

  for (let i = 0; i < 8; i += 1) setFunc(size - 1 - i, 8, false);
  for (let i = 8; i < 15; i += 1) setFunc(8, size - 15 + i, false);
  // Dark module
  setFunc(8, size - 8, true);

  // Version information for versions >= 7
  if (spec.version >= 7) {
    let rem = spec.version;
    for (let i = 0; i < 12; i += 1) {
      rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    }
    const bits = (spec.version << 12) | rem;
    for (let i = 0; i < 18; i += 1) {
      const dark = ((bits >>> i) & 1) !== 0;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(a, b, dark);
      setFunc(b, a, dark);
    }
  }

  return { modules, isFunction };
}

function drawFormatBits(
  modules: boolean[][],
  size: number,
  mask: number,
): void {
  const data = (ECC_FORMAT_BITS_M << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i += 1) {
    rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  }
  const bits = ((data << 10) | rem) ^ 0x5412;

  for (let i = 0; i <= 5; i += 1) modules[i]![8] = ((bits >>> i) & 1) !== 0;
  modules[7]![8] = ((bits >>> 6) & 1) !== 0;
  modules[8]![8] = ((bits >>> 7) & 1) !== 0;
  modules[8]![7] = ((bits >>> 8) & 1) !== 0;
  for (let i = 9; i < 15; i += 1) modules[8]![14 - i] = ((bits >>> i) & 1) !== 0;

  for (let i = 0; i < 8; i += 1) modules[8]![size - 1 - i] = ((bits >>> i) & 1) !== 0;
  for (let i = 8; i < 15; i += 1) modules[size - 15 + i]![8] = ((bits >>> i) & 1) !== 0;
  modules[size - 8]![8] = true;
}

function placeDataBits(
  modules: boolean[][],
  isFunction: boolean[][],
  codewords: Uint8Array,
): void {
  const size = modules.length;
  let bitIdx = 0;
  const totalBits = codewords.length * 8;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert += 1) {
      for (let j = 0; j < 2; j += 1) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (!isFunction[y]![x]) {
          let dark = false;
          if (bitIdx < totalBits) {
            dark = ((codewords[bitIdx >>> 3]! >>> (7 - (bitIdx & 7))) & 1) !== 0;
            bitIdx += 1;
          }
          modules[y]![x] = dark;
        }
      }
    }
  }
}

function maskCondition(mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0:
      return (x + y) % 2 === 0;
    case 1:
      return y % 2 === 0;
    case 2:
      return x % 3 === 0;
    case 3:
      return (x + y) % 3 === 0;
    case 4:
      return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
    case 5:
      return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6:
      return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    case 7:
      return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
    default:
      return false;
  }
}

function applyMask(
  modules: boolean[][],
  isFunction: boolean[][],
  mask: number,
): void {
  const size = modules.length;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (!isFunction[y]![x] && maskCondition(mask, x, y)) {
        modules[y]![x] = !modules[y]![x];
      }
    }
  }
}

function computePenalty(modules: boolean[][]): number {
  const size = modules.length;
  let penalty = 0;

  // Rule 1: runs of 5+ same color in rows and columns
  const scoreLine = (getter: (i: number) => boolean): void => {
    let runColor = getter(0);
    let runLen = 1;
    for (let i = 1; i < size; i += 1) {
      const c = getter(i);
      if (c === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = c;
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  };

  for (let y = 0; y < size; y += 1) scoreLine((x) => modules[y]![x]!);
  for (let x = 0; x < size; x += 1) scoreLine((y) => modules[y]![x]!);

  // Rule 2: 2x2 blocks of same color
  for (let y = 0; y < size - 1; y += 1) {
    for (let x = 0; x < size - 1; x += 1) {
      const c = modules[y]![x]!;
      if (
        c === modules[y]![x + 1]! &&
        c === modules[y + 1]![x]! &&
        c === modules[y + 1]![x + 1]!
      ) {
        penalty += 3;
      }
    }
  }

  // Rule 3: finder-like patterns in rows & columns
  const scoreFinderLike = (getter: (i: number) => boolean): void => {
    for (let i = 0; i <= size - 11; i += 1) {
      const p0 = getter(i);
      const p1 = getter(i + 1);
      const p2 = getter(i + 2);
      const p3 = getter(i + 3);
      const p4 = getter(i + 4);
      const p5 = getter(i + 5);
      const p6 = getter(i + 6);
      const p7 = getter(i + 7);
      const p8 = getter(i + 8);
      const p9 = getter(i + 9);
      const p10 = getter(i + 10);
      const patA =
        p0 && !p1 && p2 && p3 && p4 && !p5 && p6 && !p7 && !p8 && !p9 && !p10;
      const patB =
        !p0 && !p1 && !p2 && !p3 && p4 && !p5 && p6 && p7 && p8 && !p9 && p10;
      if (patA || patB) penalty += 40;
    }
  };

  for (let y = 0; y < size; y += 1) scoreFinderLike((x) => modules[y]![x]!);
  for (let x = 0; x < size; x += 1) scoreFinderLike((y) => modules[y]![x]!);

  // Rule 4: dark module balance
  let darkCount = 0;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (modules[y]![x]) darkCount += 1;
    }
  }
  const total = size * size;
  const k = Math.floor(Math.abs(darkCount * 20 - total * 10) / total);
  penalty += k * 10;

  return penalty;
}

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Generate a scannable QR code boolean matrix (`modules[row][col]`) in byte mode, ECC M.
 */
export function generateQrMatrix(text: string): QrMatrix {
  if (typeof text !== "string" || text.length === 0) {
    throw new Error("QR code text must be a non-empty string.");
  }
  const bytes = new TextEncoder().encode(text);
  const spec = pickVersionSpec(bytes.length);
  const size = spec.version * 4 + 17;
  const dataCodewords = encodeDataCodewords(bytes, spec);
  const finalCodewords = interleaveWithEcc(dataCodewords, spec);

  const { modules, isFunction } = drawFunctionPatterns(size, spec);
  placeDataBits(modules, isFunction, finalCodewords);

  let bestMask = 0;
  let bestPenalty = Number.POSITIVE_INFINITY;
  let bestModules: boolean[][] | null = null;

  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = modules.map((row) => [...row]);
    applyMask(candidate, isFunction, mask);
    drawFormatBits(candidate, size, mask);
    const penalty = computePenalty(candidate);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
      bestModules = candidate;
    }
  }

  void bestMask;
  return {
    version: spec.version,
    size,
    modules: bestModules ?? modules,
  };
}

/**
 * Render a crisp inline SVG QR code markup string for any UTF-8 string (e.g. `o1…` address).
 */
export function renderQrSvg(text: string, options: QrSvgOptions = {}): string {
  const matrix = generateQrMatrix(text);
  const margin = Math.max(0, Math.floor(options.margin ?? 4));
  const darkColor = options.darkColor ?? "#18181b";
  const lightColor = options.lightColor ?? "#ffffff";
  const title = options.title ?? "Wallet address QR code";
  const totalSize = matrix.size + margin * 2;

  const pathParts: string[] = [];
  for (let y = 0; y < matrix.size; y += 1) {
    const row = matrix.modules[y]!;
    for (let x = 0; x < matrix.size; x += 1) {
      if (row[x]) {
        pathParts.push(`M${x + margin},${y + margin}h1v1h-1z`);
      }
    }
  }

  const sizeAttrs =
    options.size !== undefined && Number.isFinite(options.size) && options.size > 0
      ? ` width="${Math.floor(options.size)}" height="${Math.floor(options.size)}"`
      : "";
  const classAttr = options.className
    ? ` class="${escapeXmlAttr(options.className)}"`
    : "";

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalSize} ${totalSize}"${sizeAttrs}${classAttr} shape-rendering="crispEdges" role="img" aria-label="${escapeXmlAttr(title)}"><title>${escapeXmlAttr(title)}</title><rect width="${totalSize}" height="${totalSize}" fill="${escapeXmlAttr(lightColor)}"/><path d="${pathParts.join("")}" fill="${escapeXmlAttr(darkColor)}"/></svg>`;
}
