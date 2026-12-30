import {
  MAX_IMAGE_BYTES,
  MAX_PNG_DIMENSION_COLLECTION,
  MAX_PNG_DIMENSION_NFT,
  validatePngImportBytes,
} from "@pylon-launchpad/shared";
import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_CATEGORY_NAMES,
  DEFAULT_MAX_HISTORY,
  DEFAULT_PALETTE,
  STUDIO_DRAFT_DB_NAME,
  STUDIO_DRAFT_DB_VERSION,
  STUDIO_DRAFT_KEY,
  STUDIO_DRAFT_STORE_NAME,
  TraitHistoryMap,
  applyDab,
  base64ToBytes,
  bytesToBase64,
  canRedo,
  canUndo,
  clearStudioDraft,
  cloneRgba,
  compositeRgbaBuffers,
  computePixelExportSize,
  createBlankRgba,
  createCategory,
  createDefaultStudioProject,
  createHistoryStack,
  createVariant,
  exportStudioProjectZip,
  floodFill,
  hexToRgba,
  importStudioProjectZip,
  interpolateStrokePoints,
  loadStudioDraft,
  mirrorX,
  pushHistory,
  redoHistory,
  rgbaToHex,
  samplePixelHex,
  saveStudioDraft,
  smoothPoint,
  undoHistory,
  type RgbaBuffer,
} from "./index.js";

function makeMinimalPng(width: number, height: number, fillByte: number = 0): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13, false);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  bytes[24] = 8;
  bytes[25] = 6;
  bytes[29] = fillByte;
  return bytes;
}

function getPixel(buf: RgbaBuffer, x: number, y: number): [number, number, number, number] {
  const idx = (y * buf.width + x) * 4;
  return [buf.data[idx]!, buf.data[idx + 1]!, buf.data[idx + 2]!, buf.data[idx + 3]!];
}

function setPixel(
  buf: RgbaBuffer,
  x: number,
  y: number,
  rgba: [number, number, number, number],
): void {
  const idx = (y * buf.width + x) * 4;
  buf.data[idx] = rgba[0];
  buf.data[idx + 1] = rgba[1];
  buf.data[idx + 2] = rgba[2];
  buf.data[idx + 3] = rgba[3];
}

describe("defaults", () => {
  it("provides palette swatches and ordered default categories", () => {
    expect(DEFAULT_PALETTE.length).toBeGreaterThanOrEqual(16);
    expect([...DEFAULT_CATEGORY_NAMES]).toEqual([
      "Background",
      "Body",
      "Eyes",
      "Headwear",
      "Accessory",
    ]);

    const freehand = createDefaultStudioProject("freehand");
    expect(freehand.config.mode).toBe("freehand");
    expect(freehand.config.canvasWidth).toBe(512);
    expect(freehand.categories.map((c) => c.zIndex)).toEqual([0, 1, 2, 3, 4]);

    const pixel = createDefaultStudioProject("pixel", 64);
    expect(pixel.config.mode).toBe("pixel");
    expect(pixel.config.canvasWidth).toBe(64);
  });
});

describe("history", () => {
  it("supports >= 30 steps, clears redo on push, and trims oldest beyond max", () => {
    expect(DEFAULT_MAX_HISTORY).toBeGreaterThanOrEqual(30);
    let stack = createHistoryStack<number>(35);
    expect(canUndo(stack)).toBe(false);
    expect(canRedo(stack)).toBe(false);

    for (let i = 0; i < 40; i += 1) {
      stack = pushHistory(stack, i);
    }
    expect(stack.past.length).toBe(35);
    expect(stack.past[0]).toBe(5); // 0..4 trimmed

    const u1 = undoHistory(stack, 99);
    expect(u1.value).toBe(39);
    expect(canRedo(u1.stack)).toBe(true);

    const r1 = redoHistory(u1.stack, 39);
    expect(r1.value).toBe(99);
    expect(canRedo(r1.stack)).toBe(false);

    const u2 = undoHistory(r1.stack, 99);
    const afterBranch = pushHistory(u2.stack, 123);
    expect(canRedo(afterBranch)).toBe(false);
    expect(afterBranch.past[afterBranch.past.length - 1]).toBe(123);
  });

  it("isolates undo/redo stacks per trait variantId", () => {
    const map = new TraitHistoryMap<string>(30);
    map.push("var-a", "a0");
    map.push("var-b", "b0");
    map.push("var-a", "a1");

    expect(map.undo("var-a", "a2").value).toBe("a1");
    expect(map.canUndo("var-b")).toBe(true);
    expect(map.undo("var-b", "b1").value).toBe("b0");
    expect(map.canUndo("var-b")).toBe(false);
    expect(map.canUndo("var-a")).toBe(true);
  });
});

describe("drawing primitives", () => {
  it("converts hex/rgba and samples pixels safely", () => {
    expect(hexToRgba("#f59e0b", 0.5)).toEqual([245, 158, 11, 128]);
    expect(rgbaToHex(245, 158, 11)).toBe("#f59e0b");

    const buf = createBlankRgba(4, 4);
    expect(samplePixelHex(buf, 1, 1)).toBeNull();
    setPixel(buf, 1, 1, [245, 158, 11, 255]);
    expect(samplePixelHex(buf, 1, 1)).toBe("#f59e0b");
    expect(samplePixelHex(buf, 10, 10)).toBeNull();
  });

  it("interpolates stroke points, smooths points, and mirrors X", () => {
    expect(mirrorX(0, 32)).toBe(31);
    expect(mirrorX(31, 32)).toBe(0);

    const pts = interpolateStrokePoints({ x: 0, y: 0 }, { x: 10, y: 0 }, 2);
    expect(pts.length).toBe(6);
    expect(pts[0]).toEqual({ x: 0, y: 0 });
    expect(pts[pts.length - 1]).toEqual({ x: 10, y: 0 });

    const smoothed = smoothPoint({ x: 0, y: 0 }, { x: 10, y: 20 }, 0.5);
    expect(smoothed).toEqual({ x: 5, y: 10 });
  });

  it("applies crisp 1px pixel dabs, symmetry, smooth brush, and eraser", () => {
    const pixelBuf = createBlankRgba(8, 8);
    // radius 0.5 (diameter 1px) stamps a single crisp pixel
    applyDab(pixelBuf, 1, 2, {
      radius: 0.5,
      color: [255, 0, 0, 255],
      eraser: false,
      pixelCrisp: true,
      symmetry: true,
    });
    expect(getPixel(pixelBuf, 1, 2)).toEqual([255, 0, 0, 255]);
    expect(getPixel(pixelBuf, 6, 2)).toEqual([255, 0, 0, 255]);
    expect(getPixel(pixelBuf, 2, 2)).toEqual([0, 0, 0, 0]);

    // Erase left side with symmetry enabled
    applyDab(pixelBuf, 1, 2, {
      radius: 0.5,
      color: [0, 0, 0, 255],
      eraser: true,
      pixelCrisp: true,
      symmetry: true,
    });
    expect(getPixel(pixelBuf, 1, 2)[3]).toBe(0);
    expect(getPixel(pixelBuf, 6, 2)[3]).toBe(0);

    // radius 1 stamps a crisp hard-edge cross (center + 4 cardinal neighbors)
    applyDab(pixelBuf, 2, 2, {
      radius: 1,
      color: [0, 255, 0, 255],
      eraser: false,
      pixelCrisp: true,
      symmetry: false,
    });
    expect(getPixel(pixelBuf, 2, 2)).toEqual([0, 255, 0, 255]);
    expect(getPixel(pixelBuf, 3, 2)).toEqual([0, 255, 0, 255]);
    expect(getPixel(pixelBuf, 3, 3)[3]).toBe(0);

    // Smooth freehand brush paints center opaque and feathers outward
    const freeBuf = createBlankRgba(16, 16);
    applyDab(freeBuf, 8, 8, {
      radius: 3,
      color: [0, 200, 255, 255],
      eraser: false,
      pixelCrisp: false,
      symmetry: false,
    });
    expect(getPixel(freeBuf, 8, 8)).toEqual([0, 200, 255, 255]);
    expect(getPixel(freeBuf, 0, 0)[3]).toBe(0);
  });

  it("flood fills enclosed region, respects boundaries, mirrors with symmetry, and handles large buffers iteratively", () => {
    const buf = createBlankRgba(12, 6);
    // Draw two enclosed 3x3 boxes on left (x:1..3, y:1..3) and right (x:8..10, y:1..3)
    const wall: [number, number, number, number] = [255, 255, 255, 255];
    for (const [bx0, bx1] of [
      [0, 4],
      [7, 11],
    ] as const) {
      for (let x = bx0; x <= bx1; x += 1) {
        setPixel(buf, x, 0, wall);
        setPixel(buf, x, 4, wall);
      }
      for (let y = 0; y <= 4; y += 1) {
        setPixel(buf, bx0, y, wall);
        setPixel(buf, bx1, y, wall);
      }
    }

    const filledCount = floodFill(buf, 2, 2, [245, 158, 11, 255], 0, true);
    expect(filledCount).toBe(18); // 3x3 left + 3x3 right
    expect(getPixel(buf, 2, 2)).toEqual([245, 158, 11, 255]);
    expect(getPixel(buf, 9, 2)).toEqual([245, 158, 11, 255]);
    expect(getPixel(buf, 5, 2)[3]).toBe(0); // outside box untouched

    // Non-recursive safety on a 512x512 buffer (262,144 pixels)
    const large = createBlankRgba(512, 512);
    const largeCount = floodFill(large, 0, 0, [10, 20, 30, 255], 0, false);
    expect(largeCount).toBe(512 * 512);
  });

  it("composites RGBA layers with Porter-Duff source-over and onion-skin opacity", () => {
    const bg = createBlankRgba(2, 2);
    setPixel(bg, 0, 0, [255, 0, 0, 255]); // opaque red

    const fg = createBlankRgba(2, 2);
    setPixel(fg, 0, 0, [0, 0, 255, 255]); // opaque blue
    setPixel(fg, 1, 0, [0, 255, 0, 255]); // green on transparent bg

    const composited = compositeRgbaBuffers(2, 2, [
      { buffer: bg, opacity: 1 },
      { buffer: fg, opacity: 0.5 },
    ]);

    // Red blended with 50% blue => ~128, 0, 128, 255
    const blended = getPixel(composited, 0, 0);
    expect(blended[0]).toBeGreaterThanOrEqual(126);
    expect(blended[0]).toBeLessThanOrEqual(129);
    expect(blended[2]).toBeGreaterThanOrEqual(126);
    expect(blended[2]).toBeLessThanOrEqual(129);
    expect(blended[3]).toBe(255);

    // Green at 50% opacity over transparent
    const green = getPixel(composited, 1, 0);
    expect(green).toEqual([0, 255, 0, 128]);
    expect(cloneRgba(composited).data).toEqual(composited.data);
  });
});

describe("zip bundle export/import", () => {
  it("round-trips base64 cleanly", () => {
    const sample = new Uint8Array([0, 1, 2, 127, 128, 254, 255]);
    expect(base64ToBytes(bytesToBase64(sample))).toEqual(sample);
  });

  it("losslessly round-trips project metadata, layers, exclusions, PNG bytes, and dataUrls", () => {
    const project = createDefaultStudioProject("pixel", 32);
    const customCat = createCategory("Aura", 5, true);
    const vBg = createVariant(project.categories[0]!.id, "Night", 32, 32, "", 60);
    const vBody = createVariant(project.categories[1]!.id, "Bot", 32, 32, "", 40);
    project.categories[0]!.variants.push(vBg);
    project.categories[1]!.variants.push(vBody);
    project.categories[1]!.required = false;
    project.categories.push(customCat);
    project.exclusions.push({
      id: "ex-1",
      sourceVariantId: vBg.id,
      targetVariantId: vBody.id,
      reason: "test",
    });

    const pngBg = makeMinimalPng(32, 32, 11);
    const pngBody = makeMinimalPng(32, 32, 22);
    const traitVisibility = {
      [project.categories[0]!.id]: true,
      [project.categories[1]!.id]: false,
    };
    const activeVariantByCategory = {
      [project.categories[0]!.id]: vBg.id,
      [project.categories[1]!.id]: vBody.id,
    };

    const zip = exportStudioProjectZip({
      project,
      traitVisibility,
      activeVariantByCategory,
      pngBytesByVariantId: {
        [vBg.id]: pngBg,
        [vBody.id]: pngBody,
      },
    });

    const imported = importStudioProjectZip(zip);
    expect(imported.project.config.mode).toBe("pixel");
    expect(imported.project.config.canvasWidth).toBe(32);
    expect(imported.project.categories.map((c) => c.zIndex)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(imported.project.categories.map((c) => c.required)).toEqual([
      true,
      false,
      false,
      false,
      false,
      true,
    ]);
    expect(imported.project.categories[0]!.variants[0]!.weight).toBe(60);
    expect(imported.project.exclusions).toEqual(project.exclusions);
    expect(imported.traitVisibility).toEqual(traitVisibility);
    expect(imported.activeVariantByCategory).toEqual(activeVariantByCategory);
    expect(imported.pngBytesByVariantId[vBg.id]).toEqual(pngBg);
    expect(imported.pngBytesByVariantId[vBody.id]).toEqual(pngBody);
    expect(imported.project.categories[0]!.variants[0]!.dataUrl).toBe(
      `data:image/png;base64,${bytesToBase64(pngBg)}`,
    );
  });

  it("rejects missing project.json, invalid PNG magic, >4 MiB PNG, and path traversal in zip", () => {
    const missingMeta = zipSync({ "traits/bg/a.png": makeMinimalPng(8, 8) });
    expect(() => importStudioProjectZip(missingMeta)).toThrow(/project\.json/);

    const traversal = zipSync({
      "project.json": strToU8("{}"),
      "../evil.png": makeMinimalPng(8, 8),
    });
    expect(() => importStudioProjectZip(traversal)).toThrow(/Unsafe path/);

    const project = createDefaultStudioProject("freehand", 512);
    const v = createVariant(project.categories[0]!.id, "Bad", 512, 512);
    project.categories[0]!.variants.push(v);

    const badMagic = zipSync({
      "project.json": strToU8(
        JSON.stringify({
          format: "pylon-studio-bundle",
          version: 1,
          project,
          traitVisibility: {},
          activeVariantByCategory: {},
          assetPaths: { [v.id]: "traits/background/bad.png" },
        }),
      ),
      "traits/background/bad.png": new Uint8Array([1, 2, 3, 4, 5]),
    });
    expect(() => importStudioProjectZip(badMagic)).toThrow(/Invalid PNG/);

    const oversizedPng = new Uint8Array(MAX_IMAGE_BYTES + 1);
    oversizedPng.set(makeMinimalPng(64, 64), 0);
    expect(() =>
      exportStudioProjectZip({
        project,
        traitVisibility: {},
        activeVariantByCategory: {},
        pngBytesByVariantId: { [v.id]: oversizedPng },
      }),
    ).toThrow(/Invalid PNG/);

    const oversizedDimPng = makeMinimalPng(MAX_PNG_DIMENSION_NFT + 1, 64);
    expect(() =>
      exportStudioProjectZip({
        project,
        traitVisibility: {},
        activeVariantByCategory: {},
        pngBytesByVariantId: { [v.id]: oversizedDimPng },
      }),
    ).toThrow(/exceed maximum 2048x2048/);
  });
});

describe("Parano1d asset-media PNG limits", () => {
  it("validates PNG import dimensions up to 4096x4096 and <= 4 MiB", () => {
    const ok4096 = makeMinimalPng(4096, 4096);
    expect(validatePngImportBytes(ok4096)).toEqual({
      ok: true,
      width: 4096,
      height: 4096,
      bytes: ok4096.byteLength,
    });

    const tooWide = makeMinimalPng(4097, 64);
    const wideRes = validatePngImportBytes(tooWide);
    expect(wideRes.ok).toBe(false);
    if (!wideRes.ok) {
      expect(wideRes.error).toMatch(/4096x4096/);
    }

    const tooLarge = new Uint8Array(MAX_IMAGE_BYTES + 1);
    tooLarge.set(makeMinimalPng(64, 64), 0);
    const largeRes = validatePngImportBytes(tooLarge);
    expect(largeRes.ok).toBe(false);
    if (!largeRes.ok) {
      expect(largeRes.error).toMatch(/4194304/);
    }
  });

  it("caps pixel nearest-neighbor export upscaling strictly to <= 2048px (and 512px for collection covers)", () => {
    expect(computePixelExportSize(32, 32, 512)).toEqual({
      width: 512,
      height: 512,
      scale: 16,
    });

    const cappedNft = computePixelExportSize(64, 64, 4096);
    expect(cappedNft.width).toBeLessThanOrEqual(MAX_PNG_DIMENSION_NFT);
    expect(cappedNft.height).toBeLessThanOrEqual(MAX_PNG_DIMENSION_NFT);
    expect(cappedNft).toEqual({ width: 2048, height: 2048, scale: 32 });

    const cappedCollection = computePixelExportSize(64, 32, 1024, MAX_PNG_DIMENSION_COLLECTION);
    expect(cappedCollection.width).toBeLessThanOrEqual(MAX_PNG_DIMENSION_COLLECTION);
    expect(cappedCollection.height).toBeLessThanOrEqual(MAX_PNG_DIMENSION_COLLECTION);
    expect(cappedCollection).toEqual({ width: 512, height: 256, scale: 8 });
  });
});

describe("studio draft persistence", () => {
  it("exposes expected IndexedDB schema constants", () => {
    expect(STUDIO_DRAFT_DB_NAME).toBe("pylon-launchpad-studio");
    expect(STUDIO_DRAFT_DB_VERSION).toBe(1);
    expect(STUDIO_DRAFT_STORE_NAME).toBe("drafts");
    expect(STUDIO_DRAFT_KEY).toBe("current");
  });

  it("round-trips drafts, reconstructs dataUrl from PNG bytes, keeps dataUrl when bytes absent, and excludes unknown fields", async () => {
    await clearStudioDraft();
    expect(await loadStudioDraft()).toBeNull();

    const project = createDefaultStudioProject("pixel", 32);
    project.config.name = "Sunny Robots";
    const bgCat = project.categories[0]!;
    const bodyCat = project.categories[1]!;

    const pngBytes = makeMinimalPng(32, 32, 42);
    const vWithBytes = createVariant(
      bgCat.id,
      "Sky",
      32,
      32,
      "data:image/png;base64,OLD_DUPLICATE",
      60,
    );
    const vDataUrlOnly = createVariant(
      bodyCat.id,
      "Bot",
      32,
      32,
      "data:image/png;base64,KEEP_ME",
      40,
    );
    bgCat.variants.push(vWithBytes);
    bodyCat.variants.push(vDataUrlOnly);
    project.exclusions.push({
      id: "ex-draft-1",
      sourceVariantId: vWithBytes.id,
      targetVariantId: vDataUrlOnly.id,
      reason: "test",
    });

    const inputBytesMap: Record<string, Uint8Array> = {
      [vWithBytes.id]: new Uint8Array(pngBytes),
    };

    const extraData = {
      project,
      traitVisibility: { [bgCat.id]: true, [bodyCat.id]: false },
      activeVariantByCategory: { [bgCat.id]: vWithBytes.id, [bodyCat.id]: vDataUrlOnly.id },
      pngBytesByVariantId: inputBytesMap,
      historyMap: { shouldNotPersist: true },
      secretToken: "nope",
    };

    await saveStudioDraft(extraData);

    // Mutate caller buffer after saving to verify defensive copy.
    inputBytesMap[vWithBytes.id]![0] = 0;

    const loaded = await loadStudioDraft();
    expect(loaded).not.toBeNull();
    expect(loaded!.version).toBe(1);
    expect(typeof loaded!.savedAt).toBe("string");
    expect(loaded!.project.config.name).toBe("Sunny Robots");
    expect(loaded!.project.config.mode).toBe("pixel");
    expect(loaded!.project.categories.length).toBe(project.categories.length);
    expect(loaded!.project.exclusions).toEqual(project.exclusions);
    expect(loaded!.traitVisibility).toEqual({ [bgCat.id]: true, [bodyCat.id]: false });
    expect(loaded!.activeVariantByCategory).toEqual({
      [bgCat.id]: vWithBytes.id,
      [bodyCat.id]: vDataUrlOnly.id,
    });
    expect(loaded!.pngBytesByVariantId[vWithBytes.id]).toEqual(pngBytes);
    expect(loaded!.project.categories[0]!.variants[0]!.dataUrl).toBe(
      `data:image/png;base64,${bytesToBase64(pngBytes)}`,
    );
    expect(loaded!.project.categories[1]!.variants[0]!.dataUrl).toBe(
      "data:image/png;base64,KEEP_ME",
    );
    expect("historyMap" in loaded!).toBe(false);
    expect("secretToken" in loaded!).toBe(false);

    await clearStudioDraft();
    expect(await loadStudioDraft()).toBeNull();
  });

  it("strips duplicate dataUrl inside persisted IndexedDB record when PNG bytes are present", async () => {
    await clearStudioDraft();

    let storedRecord: unknown = null;
    const originalIndexedDb = globalThis.indexedDB;
    const fakeStore = {
      put(value: unknown) {
        storedRecord = value;
        const req: { onerror: (() => void) | null } = { onerror: null };
        return req;
      },
      get() {
        const req: {
          result: unknown;
          onsuccess: (() => void) | null;
          onerror: (() => void) | null;
        } = {
          result: storedRecord,
          onsuccess: null,
          onerror: null,
        };
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
      delete() {
        storedRecord = null;
        const req: { onerror: (() => void) | null } = { onerror: null };
        return req;
      },
    };
    const fakeDb = {
      objectStoreNames: { contains: () => true },
      createObjectStore: () => fakeStore,
      transaction() {
        const tx: {
          objectStore: () => typeof fakeStore;
          oncomplete: (() => void) | null;
          onerror: (() => void) | null;
          onabort: (() => void) | null;
        } = {
          objectStore: () => fakeStore,
          oncomplete: null,
          onerror: null,
          onabort: null,
        };
        queueMicrotask(() => tx.oncomplete?.());
        return tx;
      },
      close() {},
    };
    const fakeFactory = {
      open() {
        const req: {
          result: typeof fakeDb;
          onupgradeneeded: (() => void) | null;
          onsuccess: (() => void) | null;
          onerror: (() => void) | null;
          onblocked: (() => void) | null;
        } = {
          result: fakeDb,
          onupgradeneeded: null,
          onsuccess: null,
          onerror: null,
          onblocked: null,
        };
        queueMicrotask(() => {
          req.onupgradeneeded?.();
          req.onsuccess?.();
        });
        return req;
      },
    };

    Object.defineProperty(globalThis, "indexedDB", {
      value: fakeFactory,
      configurable: true,
      writable: true,
    });

    try {
      const project = createDefaultStudioProject("freehand", 512);
      const cat = project.categories[0]!;
      const pngBytes = makeMinimalPng(512, 512, 99);
      const v = createVariant(cat.id, "Brush Stroke", 512, 512, "data:image/png;base64,DUP", 10);
      cat.variants.push(v);

      await saveStudioDraft({
        project,
        traitVisibility: { [cat.id]: true },
        activeVariantByCategory: { [cat.id]: v.id },
        pngBytesByVariantId: { [v.id]: pngBytes },
      });

      const persisted = storedRecord as {
        version: number;
        project: { categories: Array<{ variants: Array<{ dataUrl: string }> }> };
      };
      expect(persisted.version).toBe(1);
      expect(persisted.project.categories[0]!.variants[0]!.dataUrl).toBe("");

      const loaded = await loadStudioDraft();
      expect(loaded).not.toBeNull();
      expect(loaded!.project.categories[0]!.variants[0]!.dataUrl).toBe(
        `data:image/png;base64,${bytesToBase64(pngBytes)}`,
      );

      await clearStudioDraft();
      expect(storedRecord).toBeNull();
      expect(await loadStudioDraft()).toBeNull();
    } finally {
      Object.defineProperty(globalThis, "indexedDB", {
        value: originalIndexedDb,
        configurable: true,
        writable: true,
      });
    }
  });
});
