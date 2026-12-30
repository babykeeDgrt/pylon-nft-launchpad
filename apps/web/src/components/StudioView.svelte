<script lang="ts">
  import { onMount } from "svelte";
  import {
    MAX_IMAGE_BYTES,
    MAX_PNG_DIMENSION_NFT,
    validatePngImportBytes,
    type StudioMode,
    type StudioProject,
    type TraitCategory,
    type TraitVariant,
  } from "@pylon-launchpad/shared";
  import {
    applyDab,
    base64ToBytes,
    bytesToBase64,
    canRedo,
    canUndo,
    clearStudioDraft,
    createBlankRgba,
    createCategory,
    createDefaultStudioProject,
    createHistoryStack,
    createVariant,
    DEFAULT_MAX_HISTORY,
    DEFAULT_PALETTE,
    exportStudioProjectZip,
    floodFill,
    hexToRgba,
    importStudioProjectZip,
    interpolateStrokePoints,
    pushHistory,
    redoHistory,
    samplePixelHex,
    smoothPoint,
    undoHistory,
    type BrushSettings,
    type Point2D,
    type RgbaBuffer,
    type StudioLayerVisibility,
    type ToolType,
    type UndoRedoStack,
  } from "../lib/studio";

  interface Props {
    project: StudioProject;
    traitVisibility: StudioLayerVisibility;
    activeVariantByCategory: Record<string, string | null>;
    pngBytesByVariantId: Record<string, Uint8Array>;
    hydrationVersion?: number;
    onClearProject?: () => void;
  }

  let {
    project = $bindable(),
    traitVisibility = $bindable(),
    activeVariantByCategory = $bindable(),
    pngBytesByVariantId = $bindable(),
    hydrationVersion = 0,
    onClearProject,
  }: Props = $props();

  const FREEHAND_RESOLUTIONS = [512, 1024] as const;
  const PIXEL_RESOLUTIONS = [32, 64] as const;

  let activeTool = $state<ToolType>("brush");
  let brush = $state<BrushSettings>({
    color: "#f59e0b",
    size: 10,
    opacity: 1,
    smoothing: 0.35,
    symmetry: false,
  });

  let onionSkinEnabled = $state(true);
  let onionSkinOpacity = $state(0.28);
  let showPixelGrid = $state(true);

  let selectedCategoryId = $state<string>("");
  let newCategoryName = $state("");
  let renamingVariantId = $state<string | null>(null);
  let renameDraft = $state("");
  let draggedCategoryId = $state<string | null>(null);
  let dragOverCategoryId = $state<string | null>(null);

  type StatusTone = "neutral" | "ok" | "warn" | "err";
  let statusMessage = $state("Ready to draw or import PNG trait layers.");
  let statusTone = $state<StatusTone>("neutral");

  let canvasEl: HTMLCanvasElement | null = $state(null);
  let importPngInput: HTMLInputElement | null = $state(null);
  let importZipInput: HTMLInputElement | null = $state(null);
  let projectMenuEl: HTMLDivElement | null = $state(null);
  let projectMenuOpen = $state(false);

  // Raw non-reactive backing stores keep painting at 60fps with zero Svelte proxy churn.
  const bufferMap = new Map<string, RgbaBuffer>();
  const historyMap = new Map<string, UndoRedoStack<Uint8ClampedArray>>();
  const imageCache = new Map<string, HTMLImageElement>();

  let historyVersion = $state(0);
  let isDrawing = false;
  let activePointerId: number | null = null;
  let lastRawPoint: Point2D | null = null;
  let lastSmoothPoint: Point2D | null = null;
  let activeStrokeVariantId: string | null = null;
  let renderQueued = false;
  let lastAppliedHydrationVersion = 0;

  // Derived collections & active selections
  let sortedCategoriesAsc = $derived(
    [...project.categories].sort((a, b) => a.zIndex - b.zIndex),
  );
  let sortedCategoriesDesc = $derived(
    [...project.categories].sort((a, b) => b.zIndex - a.zIndex),
  );
  let categoryRows = $derived(
    sortedCategoriesDesc.map((category) => ({
      category,
      isSelected: activeCategory?.id === category.id,
      isVisible: traitVisibility[category.id] !== false,
      activeVarForCat: activeVariantByCategory[category.id] ?? null,
    })),
  );
  let resolutionOptions = $derived(
    project.config.mode === "pixel" ? PIXEL_RESOLUTIONS : FREEHAND_RESOLUTIONS,
  );
  let activeCategory = $derived(
    project.categories.find((c) => c.id === selectedCategoryId) ??
      sortedCategoriesAsc[0] ??
      null,
  );
  let activeVariantId = $derived(
    activeCategory ? (activeVariantByCategory[activeCategory.id] ?? null) : null,
  );
  let activeVariant = $derived(
    activeCategory?.variants.find((v) => v.id === activeVariantId) ?? null,
  );

  let activeHistoryStats = $derived.by(() => {
    void historyVersion;
    if (!activeVariantId) {
      return { canUndo: false, canRedo: false, undoDepth: 0, redoDepth: 0 };
    }
    const stack = historyMap.get(activeVariantId);
    if (!stack) {
      return { canUndo: false, canRedo: false, undoDepth: 0, redoDepth: 0 };
    }
    return {
      canUndo: canUndo(stack),
      canRedo: canRedo(stack),
      undoDepth: stack.past.length,
      redoDepth: stack.future.length,
    };
  });

  let maxBrushSize = $derived(project.config.mode === "pixel" ? 8 : 64);

  let totalTraitCount = $derived(
    project.categories.reduce((sum, cat) => sum + cat.variants.length, 0),
  );

  // Ensure a valid selected category & visibility map entries whenever project changes.
  $effect(() => {
    const cats = project.categories;
    if (cats.length === 0) {
      if (selectedCategoryId !== "") selectedCategoryId = "";
      return;
    }
    if (!cats.some((c) => c.id === selectedCategoryId)) {
      selectedCategoryId = sortedCategoriesAsc[0]?.id ?? cats[0]!.id;
    }
    for (const cat of cats) {
      if (traitVisibility[cat.id] === undefined) {
        traitVisibility[cat.id] = true;
      }
      if (activeVariantByCategory[cat.id] === undefined) {
        activeVariantByCategory[cat.id] = cat.variants[0]?.id ?? null;
      }
    }
  });

  // Re-render whenever structural layer/visibility/onion-skin state updates.
  $effect(() => {
    void project.config.canvasWidth;
    void project.config.canvasHeight;
    void project.config.mode;
    void sortedCategoriesAsc;
    void onionSkinEnabled;
    void onionSkinOpacity;
    void selectedCategoryId;
    void activeVariantId;
    for (const cat of project.categories) {
      void traitVisibility[cat.id];
      void activeVariantByCategory[cat.id];
    }
    scheduleRender();
  });

  function setStatus(message: string, tone: StatusTone = "neutral"): void {
    statusMessage = message;
    statusTone = tone;
  }

  function slugify(raw: string): string {
    const slug = raw
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
    return slug || "collection";
  }

  function getHistory(variantId: string): UndoRedoStack<Uint8ClampedArray> {
    let stack = historyMap.get(variantId);
    if (!stack) {
      stack = createHistoryStack<Uint8ClampedArray>(DEFAULT_MAX_HISTORY);
      historyMap.set(variantId, stack);
    }
    return stack;
  }

  function getOrCreateBuffer(variantId: string): RgbaBuffer {
    const width = project.config.canvasWidth;
    const height = project.config.canvasHeight;
    const existing = bufferMap.get(variantId);
    if (existing && existing.width === width && existing.height === height) {
      return existing;
    }
    const blank = createBlankRgba(width, height);
    bufferMap.set(variantId, blank);
    return blank;
  }

  function touchProjectUpdatedAt(): void {
    project.updatedAt = new Date().toISOString();
  }

  function scheduleRender(): void {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
      renderQueued = false;
      renderDisplayCanvas();
    });
  }

  function bufferToOffscreenCanvas(buf: RgbaBuffer): HTMLCanvasElement {
    const off = document.createElement("canvas");
    off.width = buf.width;
    off.height = buf.height;
    const ctx = off.getContext("2d");
    if (ctx) {
      const clamped = new Uint8ClampedArray(buf.data);
      ctx.putImageData(new ImageData(clamped, buf.width, buf.height), 0, 0);
    }
    return off;
  }

  function renderDisplayCanvas(): void {
    const el = canvasEl;
    if (!el) return;
    const width = project.config.canvasWidth;
    const height = project.config.canvasHeight;
    if (el.width !== width) el.width = width;
    if (el.height !== height) el.height = height;

    const ctx = el.getContext("2d");
    if (!ctx) return;

    ctx.clearRect(0, 0, width, height);
    ctx.imageSmoothingEnabled = project.config.mode === "freehand";

    const activeCatId = activeCategory?.id ?? null;

    for (const cat of sortedCategoriesAsc) {
      if (traitVisibility[cat.id] === false) continue;
      const varId = activeVariantByCategory[cat.id];
      if (!varId) continue;

      const isCurrentLayer = cat.id === activeCatId;
      const alpha = isCurrentLayer ? 1 : onionSkinEnabled ? onionSkinOpacity : 1;
      if (alpha <= 0) continue;

      const buf = bufferMap.get(varId);
      if (buf) {
        const off = bufferToOffscreenCanvas(buf);
        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.drawImage(off, 0, 0, width, height);
        ctx.restore();
        continue;
      }

      const variant = cat.variants.find((v) => v.id === varId);
      if (variant?.dataUrl) {
        let img = imageCache.get(variant.dataUrl);
        if (!img) {
          img = new Image();
          img.onload = () => {
            void hydrateVariantBufferFromImage(variant, img!);
            scheduleRender();
          };
          img.src = variant.dataUrl;
          imageCache.set(variant.dataUrl, img);
        } else if (img.complete && img.naturalWidth > 0) {
          if (!bufferMap.has(variant.id)) {
            hydrateVariantBufferFromImage(variant, img);
          }
          ctx.save();
          ctx.globalAlpha = alpha;
          ctx.drawImage(img, 0, 0, width, height);
          ctx.restore();
        }
      }
    }
  }

  function hydrateVariantBufferFromImage(variant: TraitVariant, img: HTMLImageElement): void {
    if (bufferMap.has(variant.id)) return;
    const width = project.config.canvasWidth;
    const height = project.config.canvasHeight;
    const off = document.createElement("canvas");
    off.width = width;
    off.height = height;
    const ctx = off.getContext("2d");
    if (!ctx) return;
    ctx.imageSmoothingEnabled = project.config.mode === "freehand";
    drawImageFitCentered(ctx, img, width, height);
    const data = ctx.getImageData(0, 0, width, height);
    bufferMap.set(variant.id, {
      width,
      height,
      data: new Uint8ClampedArray(data.data),
    });
  }

  function drawImageFitCentered(
    ctx: CanvasRenderingContext2D,
    img: HTMLImageElement | HTMLCanvasElement,
    targetW: number,
    targetH: number,
  ): void {
    const srcW = img instanceof HTMLImageElement ? img.naturalWidth : img.width;
    const srcH = img instanceof HTMLImageElement ? img.naturalHeight : img.height;
    if (srcW <= 0 || srcH <= 0) return;
    const scale = Math.min(targetW / srcW, targetH / srcH);
    const drawW = Math.max(1, Math.round(srcW * scale));
    const drawH = Math.max(1, Math.round(srcH * scale));
    const dx = Math.floor((targetW - drawW) / 2);
    const dy = Math.floor((targetH - drawH) / 2);
    ctx.drawImage(img, dx, dy, drawW, drawH);
  }

  async function encodeBufferToPng(buf: RgbaBuffer): Promise<{ dataUrl: string; bytes: Uint8Array }> {
    const off = bufferToOffscreenCanvas(buf);
    const dataUrl = off.toDataURL("image/png");
    const blob = await new Promise<Blob | null>((resolve) =>
      off.toBlob((b) => resolve(b), "image/png"),
    );
    if (blob) {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      return { dataUrl, bytes };
    }
    const base64 = dataUrl.split(",")[1] ?? "";
    return { dataUrl, bytes: base64ToBytes(base64) };
  }

  async function commitVariantBuffer(variantId: string): Promise<void> {
    const buf = bufferMap.get(variantId);
    if (!buf) return;
    const { dataUrl, bytes } = await encodeBufferToPng(buf);
    imageCache.delete(dataUrl);
    pngBytesByVariantId[variantId] = bytes;

    for (const cat of project.categories) {
      const variant = cat.variants.find((v) => v.id === variantId);
      if (variant) {
        variant.dataUrl = dataUrl;
        variant.width = buf.width;
        variant.height = buf.height;
        break;
      }
    }
    touchProjectUpdatedAt();
    scheduleRender();
  }

  function pushUndoSnapshot(variantId: string, snapshot: Uint8ClampedArray): void {
    const stack = getHistory(variantId);
    historyMap.set(
      variantId,
      pushHistory(stack, new Uint8ClampedArray(snapshot), DEFAULT_MAX_HISTORY),
    );
    historyVersion += 1;
  }

  function ensureActiveCategory(): TraitCategory | null {
    if (activeCategory) return activeCategory;
    if (project.categories.length === 0) {
      const created = createCategory("Layer 1", 0, false);
      project.categories = [created];
      traitVisibility[created.id] = true;
      selectedCategoryId = created.id;
      return created;
    }
    selectedCategoryId = sortedCategoriesAsc[0]!.id;
    return sortedCategoriesAsc[0]!;
  }

  function createAndSelectVariant(category: TraitCategory, customName?: string): TraitVariant {
    const nextNum = category.variants.length + 1;
    const name = customName?.trim() || `${category.name} ${nextNum}`;
    const variant = createVariant(
      category.id,
      name,
      project.config.canvasWidth,
      project.config.canvasHeight,
      "",
      10,
    );
    category.variants = [...category.variants, variant];
    activeVariantByCategory[category.id] = variant.id;
    bufferMap.set(
      variant.id,
      createBlankRgba(project.config.canvasWidth, project.config.canvasHeight),
    );
    historyMap.set(
      variant.id,
      createHistoryStack<Uint8ClampedArray>(DEFAULT_MAX_HISTORY),
    );
    historyVersion += 1;
    touchProjectUpdatedAt();
    return variant;
  }

  function ensureActiveVariant(): TraitVariant | null {
    const cat = ensureActiveCategory();
    if (!cat) return null;
    const varId = activeVariantByCategory[cat.id];
    const existing = varId ? cat.variants.find((v) => v.id === varId) : null;
    if (existing) return existing;
    return createAndSelectVariant(cat);
  }

  function getCanvasPoint(event: PointerEvent): Point2D {
    const el = canvasEl;
    if (!el) return { x: 0, y: 0 };
    const rect = el.getBoundingClientRect();
    const nx = (event.clientX - rect.left) / Math.max(1, rect.width);
    const ny = (event.clientY - rect.top) / Math.max(1, rect.height);
    const clampedX = Math.max(0, Math.min(0.999999, nx));
    const clampedY = Math.max(0, Math.min(0.999999, ny));
    return {
      x: clampedX * project.config.canvasWidth,
      y: clampedY * project.config.canvasHeight,
    };
  }

  function paintAt(buf: RgbaBuffer, pt: Point2D): void {
    const isPixel = project.config.mode === "pixel";
    const radius = isPixel ? Math.max(0.5, brush.size / 2) : Math.max(0.5, brush.size / 2);
    const color = hexToRgba(brush.color, brush.opacity);
    applyDab(buf, isPixel ? Math.floor(pt.x) : pt.x, isPixel ? Math.floor(pt.y) : pt.y, {
      radius: isPixel && brush.size <= 1 ? 0.5 : radius,
      color,
      eraser: activeTool === "eraser",
      pixelCrisp: isPixel,
      symmetry: brush.symmetry,
    });
  }

  function handlePointerDown(event: PointerEvent): void {
    if (event.button !== 0 || !canvasEl) return;
    const pt = getCanvasPoint(event);

    if (activeTool === "eyedropper") {
      const targetVar = activeVariant;
      if (!targetVar) {
        setStatus("Select a trait layer before sampling a color.", "warn");
        return;
      }
      const buf = bufferMap.get(targetVar.id);
      if (!buf) {
        setStatus("Transparent pixel — no color sampled.", "neutral");
        return;
      }
      const sampled = samplePixelHex(buf, Math.floor(pt.x), Math.floor(pt.y));
      if (sampled) {
        brush.color = sampled;
        activeTool = "brush";
        setStatus(`Sampled ${sampled} and switched to Brush.`, "ok");
      } else {
        setStatus("Transparent pixel — no color sampled.", "neutral");
      }
      return;
    }

    const variant = ensureActiveVariant();
    if (!variant) return;
    const buf = getOrCreateBuffer(variant.id);

    if (activeTool === "fill") {
      pushUndoSnapshot(variant.id, buf.data);
      const fillColor = hexToRgba(brush.color, brush.opacity);
      const filled = floodFill(
        buf,
        Math.floor(pt.x),
        Math.floor(pt.y),
        fillColor,
        project.config.mode === "pixel" ? 0 : 12,
        brush.symmetry,
      );
      scheduleRender();
      void commitVariantBuffer(variant.id);
      setStatus(`Filled ${filled.toLocaleString("en-US")} px on ${variant.name}.`, "ok");
      return;
    }

    pushUndoSnapshot(variant.id, buf.data);
    isDrawing = true;
    activePointerId = event.pointerId;
    activeStrokeVariantId = variant.id;
    lastRawPoint = pt;
    lastSmoothPoint = pt;
    canvasEl.setPointerCapture(event.pointerId);

    paintAt(buf, pt);
    scheduleRender();
  }

  function handlePointerMove(event: PointerEvent): void {
    if (!isDrawing || event.pointerId !== activePointerId || !activeStrokeVariantId) return;
    const buf = bufferMap.get(activeStrokeVariantId);
    if (!buf || !lastSmoothPoint) return;

    const rawPt = getCanvasPoint(event);
    const smoothing = project.config.mode === "pixel" ? 0 : brush.smoothing;
    const smoothed = smoothPoint(lastSmoothPoint, rawPt, smoothing);
    const spacing =
      project.config.mode === "pixel" ? 0.5 : Math.max(0.75, brush.size * 0.22);
    const steps = interpolateStrokePoints(lastSmoothPoint, smoothed, spacing);
    for (const step of steps) {
      paintAt(buf, step);
    }
    lastRawPoint = rawPt;
    lastSmoothPoint = smoothed;
    scheduleRender();
  }

  function finishStroke(): void {
    if (!isDrawing) return;
    const variantId = activeStrokeVariantId;
    if (variantId && lastRawPoint && lastSmoothPoint) {
      const buf = bufferMap.get(variantId);
      if (buf && (lastRawPoint.x !== lastSmoothPoint.x || lastRawPoint.y !== lastSmoothPoint.y)) {
        paintAt(buf, lastRawPoint);
      }
    }
    isDrawing = false;
    activePointerId = null;
    activeStrokeVariantId = null;
    lastRawPoint = null;
    lastSmoothPoint = null;

    if (variantId) {
      scheduleRender();
      void commitVariantBuffer(variantId);
    }
  }

  function handlePointerUp(event: PointerEvent): void {
    if (event.pointerId === activePointerId && canvasEl?.hasPointerCapture(event.pointerId)) {
      canvasEl.releasePointerCapture(event.pointerId);
    }
    finishStroke();
  }

  function handleUndo(): void {
    if (!activeVariantId) return;
    const buf = getOrCreateBuffer(activeVariantId);
    const stack = getHistory(activeVariantId);
    const result = undoHistory(stack, new Uint8ClampedArray(buf.data));
    if (!result.value) return;
    historyMap.set(activeVariantId, result.stack);
    historyVersion += 1;
    buf.data.set(result.value);
    scheduleRender();
    void commitVariantBuffer(activeVariantId);
    setStatus("Undid last stroke.", "neutral");
  }

  function handleRedo(): void {
    if (!activeVariantId) return;
    const buf = getOrCreateBuffer(activeVariantId);
    const stack = getHistory(activeVariantId);
    const result = redoHistory(stack, new Uint8ClampedArray(buf.data));
    if (!result.value) return;
    historyMap.set(activeVariantId, result.stack);
    historyVersion += 1;
    buf.data.set(result.value);
    scheduleRender();
    void commitVariantBuffer(activeVariantId);
    setStatus("Redid stroke.", "neutral");
  }

  function handleClearCanvas(): void {
    if (!activeVariant) {
      setStatus("No active trait selected to clear.", "warn");
      return;
    }
    const buf = getOrCreateBuffer(activeVariant.id);
    pushUndoSnapshot(activeVariant.id, buf.data);
    buf.data.fill(0);
    scheduleRender();
    void commitVariantBuffer(activeVariant.id);
    setStatus(`Cleared ${activeVariant.name}.`, "neutral");
  }

  async function resampleAllBuffers(
    nextWidth: number,
    nextHeight: number,
    nextMode: StudioMode,
  ): Promise<void> {
    const smooth = nextMode === "freehand";
    for (const cat of project.categories) {
      for (const variant of cat.variants) {
        const existing = bufferMap.get(variant.id);
        const off = document.createElement("canvas");
        off.width = nextWidth;
        off.height = nextHeight;
        const ctx = off.getContext("2d");
        if (!ctx) continue;
        ctx.imageSmoothingEnabled = smooth;

        if (existing) {
          const srcCanvas = bufferToOffscreenCanvas(existing);
          drawImageFitCentered(ctx, srcCanvas, nextWidth, nextHeight);
        } else if (variant.dataUrl) {
          const img = await loadImageFromUrl(variant.dataUrl);
          if (img) {
            drawImageFitCentered(ctx, img, nextWidth, nextHeight);
          }
        }

        const imageData = ctx.getImageData(0, 0, nextWidth, nextHeight);
        const resampled: RgbaBuffer = {
          width: nextWidth,
          height: nextHeight,
          data: new Uint8ClampedArray(imageData.data),
        };
        bufferMap.set(variant.id, resampled);
        historyMap.set(
          variant.id,
          createHistoryStack<Uint8ClampedArray>(DEFAULT_MAX_HISTORY),
        );
        const encoded = await encodeBufferToPng(resampled);
        variant.dataUrl = encoded.dataUrl;
        variant.width = nextWidth;
        variant.height = nextHeight;
        pngBytesByVariantId[variant.id] = encoded.bytes;
      }
    }
    historyVersion += 1;
    touchProjectUpdatedAt();
    scheduleRender();
  }

  async function switchMode(mode: StudioMode): Promise<void> {
    if (project.config.mode === mode) return;
    const nextSize = mode === "pixel" ? 32 : 512;
    project.config.mode = mode;
    project.config.canvasWidth = nextSize;
    project.config.canvasHeight = nextSize;
    brush.size = mode === "pixel" ? 1 : 10;
    if (mode === "pixel") {
      brush.smoothing = 0;
      showPixelGrid = true;
    } else {
      brush.smoothing = 0.35;
    }
    await resampleAllBuffers(nextSize, nextSize, mode);
    setStatus(
      `Switched to ${mode === "pixel" ? "Pixel Grid" : "Freehand Brush"} mode (${nextSize}×${nextSize}).`,
      "ok",
    );
  }

  async function handleResolutionChange(event: Event): Promise<void> {
    const rawValue = Number((event.currentTarget as HTMLSelectElement).value);
    if (!Number.isFinite(rawValue) || rawValue <= 0) return;
    const value = Math.min(MAX_PNG_DIMENSION_NFT, Math.floor(rawValue));
    project.config.canvasWidth = value;
    project.config.canvasHeight = value;
    await resampleAllBuffers(value, value, project.config.mode);
    setStatus(`Canvas resolution set to ${value}×${value}.`, "ok");
  }

  function handleAddCategory(event?: Event): void {
    event?.preventDefault();
    const trimmed = newCategoryName.trim();
    if (!trimmed) {
      setStatus("Enter a category name before adding.", "warn");
      return;
    }
    const maxZ = project.categories.reduce((m, c) => Math.max(m, c.zIndex), -1);
    const created = createCategory(trimmed, maxZ + 1, false);
    project.categories = [...project.categories, created];
    traitVisibility[created.id] = true;
    activeVariantByCategory[created.id] = null;
    selectedCategoryId = created.id;
    newCategoryName = "";
    touchProjectUpdatedAt();
    setStatus(`Added category "${created.name}".`, "ok");
  }

  function handleDeleteCategory(category: TraitCategory): void {
    if (project.categories.length <= 1) {
      setStatus("At least one trait category is required.", "warn");
      return;
    }
    for (const v of category.variants) {
      bufferMap.delete(v.id);
      historyMap.delete(v.id);
      delete pngBytesByVariantId[v.id];
    }
    const remaining = project.categories
      .filter((c) => c.id !== category.id)
      .sort((a, b) => a.zIndex - b.zIndex)
      .map((c, idx) => ({ ...c, zIndex: idx }));
    project.categories = remaining;
    delete traitVisibility[category.id];
    delete activeVariantByCategory[category.id];
    if (selectedCategoryId === category.id) {
      selectedCategoryId = remaining[0]?.id ?? "";
    }
    touchProjectUpdatedAt();
    scheduleRender();
    setStatus(`Removed category "${category.name}".`, "neutral");
  }

  function normalizeCategoryOrder(orderedAsc: TraitCategory[]): void {
    project.categories = orderedAsc.map((cat, idx) => ({
      ...cat,
      zIndex: idx,
    }));
    touchProjectUpdatedAt();
    scheduleRender();
  }

  function moveCategory(categoryId: string, direction: "up" | "down"): void {
    // Visual list is descending zIndex (top layer first), so "up" increases zIndex.
    const asc = [...sortedCategoriesAsc];
    const idx = asc.findIndex((c) => c.id === categoryId);
    if (idx === -1) return;
    const swapIdx = direction === "up" ? idx + 1 : idx - 1;
    if (swapIdx < 0 || swapIdx >= asc.length) return;
    const temp = asc[idx]!;
    asc[idx] = asc[swapIdx]!;
    asc[swapIdx] = temp;
    normalizeCategoryOrder(asc);
  }

  function handleCategoryDragStart(categoryId: string, event: DragEvent): void {
    draggedCategoryId = categoryId;
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", categoryId);
    }
  }

  function handleCategoryDragOver(categoryId: string, event: DragEvent): void {
    if (!draggedCategoryId || draggedCategoryId === categoryId) return;
    event.preventDefault();
    dragOverCategoryId = categoryId;
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = "move";
    }
  }

  function handleCategoryDrop(targetCategoryId: string, event: DragEvent): void {
    event.preventDefault();
    const sourceId = draggedCategoryId || event.dataTransfer?.getData("text/plain") || null;
    draggedCategoryId = null;
    dragOverCategoryId = null;
    if (!sourceId || sourceId === targetCategoryId) return;

    // Reorder in descending (visual top-to-bottom) order, then flip back to ascending zIndex.
    const desc = [...sortedCategoriesDesc];
    const fromIdx = desc.findIndex((c) => c.id === sourceId);
    const toIdx = desc.findIndex((c) => c.id === targetCategoryId);
    if (fromIdx === -1 || toIdx === -1) return;
    const [moved] = desc.splice(fromIdx, 1);
    desc.splice(toIdx, 0, moved!);
    normalizeCategoryOrder([...desc].reverse());
    setStatus(`Reordered "${moved!.name}" layer.`, "ok");
  }

  function handleCategoryDragEnd(): void {
    draggedCategoryId = null;
    dragOverCategoryId = null;
  }

  function toggleCategoryVisibility(categoryId: string): void {
    traitVisibility[categoryId] = traitVisibility[categoryId] === false;
    scheduleRender();
  }

  function toggleCategoryRequired(category: TraitCategory): void {
    category.required = !category.required;
    touchProjectUpdatedAt();
    setStatus(
      `Set "${category.name}" to ${category.required ? "required" : "optional"}.`,
      "neutral",
    );
  }

  function focusOnMount(node: HTMLInputElement): void {
    node.focus();
    node.select();
  }

  function selectVariant(categoryId: string, variantId: string): void {
    selectedCategoryId = categoryId;
    activeVariantByCategory[categoryId] = variantId;
    historyVersion += 1;
    scheduleRender();
  }

  function startRenameVariant(variant: TraitVariant): void {
    renamingVariantId = variant.id;
    renameDraft = variant.name;
  }

  function commitRenameVariant(variant: TraitVariant): void {
    const trimmed = renameDraft.trim();
    if (trimmed && trimmed !== variant.name) {
      variant.name = trimmed;
      touchProjectUpdatedAt();
      setStatus(`Renamed trait to "${trimmed}".`, "ok");
    }
    renamingVariantId = null;
    renameDraft = "";
  }

  function deleteVariant(category: TraitCategory, variant: TraitVariant): void {
    bufferMap.delete(variant.id);
    historyMap.delete(variant.id);
    delete pngBytesByVariantId[variant.id];
    category.variants = category.variants.filter((v) => v.id !== variant.id);
    if (activeVariantByCategory[category.id] === variant.id) {
      activeVariantByCategory[category.id] = category.variants[0]?.id ?? null;
    }
    historyVersion += 1;
    touchProjectUpdatedAt();
    scheduleRender();
    setStatus(`Deleted trait "${variant.name}".`, "neutral");
  }

  function loadImageFromUrl(src: string): Promise<HTMLImageElement | null> {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
      img.src = src;
    });
  }

  async function handleImportPngFiles(event: Event): Promise<void> {
    const input = event.currentTarget as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = "";
    if (files.length === 0) return;

    const category = ensureActiveCategory();
    if (!category) return;

    let importedCount = 0;
    const errors: string[] = [];

    for (const file of files) {
      const rawBytes = new Uint8Array(await file.arrayBuffer());
      if (rawBytes.byteLength > MAX_IMAGE_BYTES) {
        errors.push(`${file.name}: exceeds 4 MiB limit`);
        continue;
      }
      const validation = validatePngImportBytes(rawBytes);
      if (!validation.ok) {
        errors.push(`${file.name}: ${validation.error}`);
        continue;
      }

      const blob = new Blob([rawBytes], { type: "image/png" });
      const blobUrl = URL.createObjectURL(blob);
      const img = await loadImageFromUrl(blobUrl);
      URL.revokeObjectURL(blobUrl);
      if (!img) {
        errors.push(`${file.name}: failed to decode PNG image`);
        continue;
      }

      const baseName = file.name.replace(/\.png$/i, "").trim() || `Layer ${category.variants.length + 1}`;
      const variant = createAndSelectVariant(category, baseName);
      const width = project.config.canvasWidth;
      const height = project.config.canvasHeight;

      const off = document.createElement("canvas");
      off.width = width;
      off.height = height;
      const ctx = off.getContext("2d");
      if (!ctx) continue;
      ctx.imageSmoothingEnabled = project.config.mode === "freehand";
      drawImageFitCentered(ctx, img, width, height);

      const imageData = ctx.getImageData(0, 0, width, height);
      const buf: RgbaBuffer = {
        width,
        height,
        data: new Uint8ClampedArray(imageData.data),
      };
      bufferMap.set(variant.id, buf);
      await commitVariantBuffer(variant.id);
      importedCount += 1;
    }

    if (errors.length > 0) {
      setStatus(
        `Imported ${importedCount} PNG(s); ${errors.length} rejected (${errors[0]}).`,
        importedCount > 0 ? "warn" : "err",
      );
    } else {
      setStatus(
        `Imported ${importedCount} PNG layer${importedCount === 1 ? "" : "s"} into "${category.name}".`,
        "ok",
      );
    }
  }

  async function handleExportZip(): Promise<void> {
    try {
      // Ensure every existing variant has up-to-date PNG bytes before bundling.
      const exportBytes: Record<string, Uint8Array> = {};
      for (const cat of project.categories) {
        for (const variant of cat.variants) {
          const buf = bufferMap.get(variant.id);
          if (buf) {
            const encoded = await encodeBufferToPng(buf);
            exportBytes[variant.id] = encoded.bytes;
            pngBytesByVariantId[variant.id] = encoded.bytes;
            variant.dataUrl = encoded.dataUrl;
          } else if (pngBytesByVariantId[variant.id]) {
            exportBytes[variant.id] = pngBytesByVariantId[variant.id]!;
          } else if (variant.dataUrl?.startsWith("data:image/png;base64,")) {
            const b64 = variant.dataUrl.slice("data:image/png;base64,".length);
            const bytes = base64ToBytes(b64);
            exportBytes[variant.id] = bytes;
            pngBytesByVariantId[variant.id] = bytes;
          }
        }
      }

      const zipBytes = exportStudioProjectZip({
        project,
        traitVisibility: { ...traitVisibility },
        activeVariantByCategory: { ...activeVariantByCategory },
        pngBytesByVariantId: exportBytes,
      });

      const blob = new Blob([new Uint8Array(zipBytes)], { type: "application/zip" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `${slugify(project.config.name)}-studio.zip`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);

      setStatus(
        `Exported "${link.download}" (${Object.keys(exportBytes).length} trait PNGs).`,
        "ok",
      );
    } catch (err: unknown) {
      setStatus(
        err instanceof Error ? `Export failed: ${err.message}` : "Project ZIP export failed.",
        "err",
      );
    }
  }

  async function handleImportZip(event: Event): Promise<void> {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;

    try {
      const zipBytes = new Uint8Array(await file.arrayBuffer());
      const imported = importStudioProjectZip(zipBytes);

      bufferMap.clear();
      historyMap.clear();
      imageCache.clear();

      project = imported.project;
      traitVisibility = { ...imported.traitVisibility };
      activeVariantByCategory = { ...imported.activeVariantByCategory };
      pngBytesByVariantId = { ...imported.pngBytesByVariantId };
      selectedCategoryId =
        [...imported.project.categories].sort((a, b) => a.zIndex - b.zIndex)[0]?.id ?? "";

      // Decode restored trait PNGs into backing RGBA buffers for immediate editing.
      const targetW = imported.project.config.canvasWidth;
      const targetH = imported.project.config.canvasHeight;
      for (const cat of imported.project.categories) {
        for (const variant of cat.variants) {
          if (!variant.dataUrl) continue;
          const img = await loadImageFromUrl(variant.dataUrl);
          if (!img) continue;
          const off = document.createElement("canvas");
          off.width = targetW;
          off.height = targetH;
          const ctx = off.getContext("2d");
          if (!ctx) continue;
          ctx.imageSmoothingEnabled = imported.project.config.mode === "freehand";
          drawImageFitCentered(ctx, img, targetW, targetH);
          const data = ctx.getImageData(0, 0, targetW, targetH);
          bufferMap.set(variant.id, {
            width: targetW,
            height: targetH,
            data: new Uint8ClampedArray(data.data),
          });
        }
      }

      historyVersion += 1;
      touchProjectUpdatedAt();
      scheduleRender();
      setStatus(
        `Imported "${file.name}" (${imported.project.categories.length} categories, ${Object.keys(imported.pngBytesByVariantId).length} PNGs).`,
        "ok",
      );
    } catch (err: unknown) {
      setStatus(
        err instanceof Error ? `Import rejected: ${err.message}` : "Invalid studio ZIP bundle.",
        "err",
      );
    }
  }

  function handleClearProject(): void {
    bufferMap.clear();
    historyMap.clear();
    imageCache.clear();
    const fresh = createDefaultStudioProject(
      project.config.mode,
      project.config.canvasWidth,
    );
    project = fresh;
    const nextVis: StudioLayerVisibility = {};
    const nextActive: Record<string, string | null> = {};
    for (const cat of fresh.categories) {
      nextVis[cat.id] = true;
      nextActive[cat.id] = null;
    }
    traitVisibility = nextVis;
    activeVariantByCategory = nextActive;
    pngBytesByVariantId = {};
    selectedCategoryId = fresh.categories[0]?.id ?? "";
    historyVersion += 1;
    scheduleRender();
    if (onClearProject) {
      onClearProject();
    } else {
      void clearStudioDraft();
    }
    setStatus("Cleared project to empty default categories.", "neutral");
  }

  async function hydrateAllVariantBuffers(expectedHydrationVersion: number): Promise<void> {
    const targetW = project.config.canvasWidth;
    const targetH = project.config.canvasHeight;
    const smooth = project.config.mode === "freehand";

    for (const cat of project.categories) {
      for (const variant of cat.variants) {
        if (hydrationVersion !== expectedHydrationVersion) return;
        if (bufferMap.has(variant.id)) continue;

        let img: HTMLImageElement | null = null;
        const bytes = pngBytesByVariantId[variant.id];
        if (bytes instanceof Uint8Array && bytes.byteLength > 0) {
          if (!variant.dataUrl) {
            variant.dataUrl = `data:image/png;base64,${bytesToBase64(bytes)}`;
          }
          try {
            const blobUrl = URL.createObjectURL(
              new Blob([new Uint8Array(bytes)], { type: "image/png" }),
            );
            try {
              img = await loadImageFromUrl(blobUrl);
            } finally {
              URL.revokeObjectURL(blobUrl);
            }
          } catch {
            img = null;
          }
        }

        if (!img && variant.dataUrl) {
          img = await loadImageFromUrl(variant.dataUrl);
        }

        if (!img || hydrationVersion !== expectedHydrationVersion) continue;
        // Guard against overwriting a buffer the user already edited while decoding.
        if (bufferMap.has(variant.id)) continue;

        const off = document.createElement("canvas");
        off.width = targetW;
        off.height = targetH;
        const ctx = off.getContext("2d");
        if (!ctx) continue;
        ctx.imageSmoothingEnabled = smooth;
        drawImageFitCentered(ctx, img, targetW, targetH);
        const data = ctx.getImageData(0, 0, targetW, targetH);
        bufferMap.set(variant.id, {
          width: targetW,
          height: targetH,
          data: new Uint8ClampedArray(data.data),
        });
        scheduleRender();
      }
    }
  }

  $effect(() => {
    const version = hydrationVersion;
    if (version === lastAppliedHydrationVersion) return;
    lastAppliedHydrationVersion = version;

    bufferMap.clear();
    historyMap.clear();
    imageCache.clear();
    selectedCategoryId =
      [...project.categories].sort((a, b) => a.zIndex - b.zIndex)[0]?.id ?? "";
    historyVersion += 1;
    scheduleRender();
    void hydrateAllVariantBuffers(version);
  });

  function handleDocumentPointerDown(event: PointerEvent): void {
    if (!projectMenuOpen) return;
    const target = event.target as Node | null;
    if (target && projectMenuEl && !projectMenuEl.contains(target)) {
      projectMenuOpen = false;
    }
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (event.key === "Escape" && projectMenuOpen) {
      projectMenuOpen = false;
      return;
    }

    const target = event.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.tagName === "SELECT" ||
        target.isContentEditable)
    ) {
      return;
    }

    const mod = event.ctrlKey || event.metaKey;
    if (mod && event.key.toLowerCase() === "z") {
      event.preventDefault();
      if (event.shiftKey) {
        handleRedo();
      } else {
        handleUndo();
      }
      return;
    }
    if (mod && event.key.toLowerCase() === "y") {
      event.preventDefault();
      handleRedo();
    }
  }

  onMount(() => {
    scheduleRender();
    window.addEventListener("keydown", handleKeydown);
    window.addEventListener("pointerdown", handleDocumentPointerDown);
    return () => {
      window.removeEventListener("keydown", handleKeydown);
      window.removeEventListener("pointerdown", handleDocumentPointerDown);
    };
  });
</script>

<div class="studio-root">
  <!-- Compact Studio Topbar -->
  <div class="studio-topbar">
    <div class="mode-bar">
      <div class="segmented" role="group" aria-label="Canvas drawing mode">
        <button
          type="button"
          class={["seg-btn", { active: project.config.mode === "freehand" }]}
          aria-pressed={project.config.mode === "freehand"}
          data-testid="studio-mode-freehand"
          onclick={() => void switchMode("freehand")}
        >
          Freehand
        </button>
        <button
          type="button"
          class={["seg-btn", { active: project.config.mode === "pixel" }]}
          aria-pressed={project.config.mode === "pixel"}
          data-testid="studio-mode-pixel"
          onclick={() => void switchMode("pixel")}
        >
          Pixel
        </button>
      </div>

      <label class="inline-select">
        <span class="sr-only">Canvas resolution</span>
        <select
          class="select-input mono"
          value={project.config.canvasWidth}
          data-testid="studio-resolution-select"
          onchange={(e) => void handleResolutionChange(e)}
        >
          {#each resolutionOptions as res (res)}
            <option value={res}>{res} × {res}</option>
          {/each}
        </select>
      </label>

      <label class="inline-name">
        <span class="sr-only">Collection name</span>
        <input
          type="text"
          class="text-input"
          bind:value={project.config.name}
          oninput={touchProjectUpdatedAt}
          placeholder="Collection name"
          aria-label="Collection name"
        />
      </label>
    </div>

    <div class="bundle-actions">
      <span class="layer-tally mono" aria-label="Layer and trait count">
        {project.categories.length} {project.categories.length === 1 ? "layer" : "layers"} · {totalTraitCount} {totalTraitCount === 1 ? "trait" : "traits"}
      </span>

      <input
        bind:this={importZipInput}
        type="file"
        accept=".zip,application/zip"
        class="sr-only"
        id="studio-import-zip-input"
        data-testid="studio-import-zip"
        onchange={(e) => {
          projectMenuOpen = false;
          void handleImportZip(e);
        }}
      />

      <div class="project-menu-wrap" bind:this={projectMenuEl}>
        <button
          type="button"
          class={["btn-studio btn-studio-secondary btn-sm", { "is-open": projectMenuOpen }]}
          aria-haspopup="menu"
          aria-expanded={projectMenuOpen}
          data-testid="studio-project-menu-btn"
          onclick={() => (projectMenuOpen = !projectMenuOpen)}
        >
          <span>Project</span>
          <span class="caret" aria-hidden="true">▾</span>
        </button>

        {#if projectMenuOpen}
          <div
            class="project-menu-popover"
            role="menu"
            aria-label="Project actions"
            data-testid="studio-project-menu"
          >
            <button
              type="button"
              role="menuitem"
              class="menu-item"
              data-testid="studio-export-zip"
              onclick={() => {
                projectMenuOpen = false;
                void handleExportZip();
              }}
            >
              Export .zip
            </button>
            <button
              type="button"
              role="menuitem"
              class="menu-item"
              onclick={() => {
                projectMenuOpen = false;
                importZipInput?.click();
              }}
            >
              Import .zip
            </button>
            <div class="menu-divider" role="separator"></div>
            <button
              type="button"
              role="menuitem"
              class="menu-item menu-item-danger"
              data-testid="studio-clear-project"
              onclick={() => {
                projectMenuOpen = false;
                handleClearProject();
              }}
            >
              Clear Project
            </button>
          </div>
        {/if}
      </div>
    </div>
  </div>

  <!-- Main 3-column workbench: Layers | Canvas | Tools -->
  <div class="studio-grid">
    <!-- Left Layer / Trait Stack -->
    <aside class="studio-panel layers-panel" aria-label="Trait categories and layers">
      <div class="layers-head">
        <div class="layers-title-group">
          <div class="section-label">Layers</div>
          <span class="layer-order-hint">Top → Bottom</span>
        </div>

        <input
          bind:this={importPngInput}
          type="file"
          accept="image/png"
          multiple
          class="sr-only"
          id="studio-import-png-input"
          data-testid="studio-import-png"
          onchange={(e) => void handleImportPngFiles(e)}
        />
        <button
          type="button"
          class="btn-studio btn-studio-sky btn-xs"
          onclick={() => importPngInput?.click()}
        >
          Import PNG
        </button>
      </div>

      <form class="add-cat-form" onsubmit={handleAddCategory}>
        <input
          type="text"
          class="text-input"
          placeholder="New category…"
          bind:value={newCategoryName}
          aria-label="New trait category name"
          data-testid="studio-add-category-input"
        />
        <button
          type="submit"
          class="btn-studio btn-studio-primary btn-xs"
          data-testid="studio-add-category-btn"
        >
          Add
        </button>
      </form>

      <div class="category-list">
        {#each categoryRows as { category, isSelected, isVisible, activeVarForCat }, idx (category.id)}
          <article
            class={["category-card", { selected: isSelected, "drag-over": dragOverCategoryId === category.id }]}
            data-category-name={category.name}
            draggable="true"
            ondragstart={(e) => handleCategoryDragStart(category.id, e)}
            ondragover={(e) => handleCategoryDragOver(category.id, e)}
            ondrop={(e) => handleCategoryDrop(category.id, e)}
            ondragend={handleCategoryDragEnd}
          >
            <div class="category-row">
              <button
                type="button"
                class="category-select-btn"
                onclick={() => {
                  selectedCategoryId = category.id;
                  historyVersion += 1;
                }}
              >
                <span class="drag-grip" aria-hidden="true">⋮⋮</span>
                <span class="category-name">{category.name}</span>
                <span class="cat-count mono">{category.variants.length}</span>
              </button>

              <div class="cat-actions">
                <button
                  type="button"
                  class={["req-toggle mono", { required: category.required }]}
                  aria-pressed={category.required}
                  aria-label={`Toggle required for ${category.name}`}
                  data-testid={`studio-category-required-${slugify(category.name)}`}
                  title={category.required
                    ? "Required layer — always included in generated editions"
                    : "Optional layer — generator may omit (None)"}
                  onclick={() => toggleCategoryRequired(category)}
                >
                  {category.required ? "Req" : "Opt"}
                </button>

                <button
                  type="button"
                  class={["icon-btn", { muted: !isVisible }]}
                  aria-label={`${isVisible ? "Hide" : "Show"} ${category.name}`}
                  aria-pressed={isVisible}
                  title={isVisible ? "Hide layer" : "Show layer"}
                  onclick={() => toggleCategoryVisibility(category.id)}
                >
                  {#if isVisible}
                    <svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
                      <path d="M2 10s3-5 8-5 8 5 8 5-3 5-8 5-8-5-8-5z" />
                      <circle cx="10" cy="10" r="2.2" />
                    </svg>
                  {:else}
                    <svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
                      <path d="M3 3l14 14M8.5 8.5a2.2 2.2 0 003 3M4.5 6.5C3 8 2 10 2 10s3 5 8 5c1.5 0 2.8-.4 4-.9M15.5 13.5C17 12 18 10 18 10s-3-5-8-5c-.8 0-1.5.1-2.2.3" stroke-linecap="round" />
                    </svg>
                  {/if}
                </button>

                <button
                  type="button"
                  class="icon-btn"
                  aria-label={`Move ${category.name} up`}
                  disabled={idx === 0}
                  onclick={() => moveCategory(category.id, "up")}
                >
                  ↑
                </button>
                <button
                  type="button"
                  class="icon-btn"
                  aria-label={`Move ${category.name} down`}
                  disabled={idx === sortedCategoriesDesc.length - 1}
                  onclick={() => moveCategory(category.id, "down")}
                >
                  ↓
                </button>
                <button
                  type="button"
                  class="icon-btn danger"
                  aria-label={`Delete ${category.name}`}
                  disabled={project.categories.length <= 1}
                  onclick={() => handleDeleteCategory(category)}
                >
                  ×
                </button>
              </div>
            </div>

            {#if isSelected || category.variants.length > 0}
              <div class="variant-area">
                {#each category.variants as variant (variant.id)}
                  <div
                    class={["variant-chip", { active: activeVarForCat === variant.id }]}
                    data-variant-name={variant.name}
                  >
                    <button
                      type="button"
                      class="variant-pick"
                      onclick={() => selectVariant(category.id, variant.id)}
                    >
                      <span class="variant-thumb">
                        {#if variant.dataUrl}
                          <img
                            src={variant.dataUrl}
                            alt=""
                            class={{ pixelated: project.config.mode === "pixel" }}
                          />
                        {/if}
                      </span>
                      {#if renamingVariantId === variant.id}
                        <input
                          type="text"
                          class="rename-input"
                          bind:value={renameDraft}
                          aria-label="Rename trait"
                          {@attach focusOnMount}
                          onclick={(e) => e.stopPropagation()}
                          onblur={() => commitRenameVariant(variant)}
                          onkeydown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              commitRenameVariant(variant);
                            } else if (e.key === "Escape") {
                              renamingVariantId = null;
                            }
                          }}
                        />
                      {:else}
                        <span class="variant-name">{variant.name}</span>
                      {/if}
                    </button>
                    <div class="variant-actions">
                      <button
                        type="button"
                        class="mini-btn"
                        aria-label={`Rename ${variant.name}`}
                        onclick={() => startRenameVariant(variant)}
                        title="Rename"
                      >
                        ✎
                      </button>
                      <button
                        type="button"
                        class="mini-btn danger"
                        aria-label={`Delete ${variant.name}`}
                        onclick={() => deleteVariant(category, variant)}
                        title="Delete"
                      >
                        ×
                      </button>
                    </div>
                  </div>
                {/each}

                {#if isSelected}
                  <button
                    type="button"
                    class="add-trait-btn"
                    data-testid="studio-add-trait-btn"
                    onclick={() => {
                      const created = createAndSelectVariant(category);
                      setStatus(`Created trait "${created.name}" in ${category.name}.`, "ok");
                      scheduleRender();
                    }}
                  >
                    + Add Trait to {category.name}
                  </button>
                {/if}
              </div>
            {/if}
          </article>
        {/each}
      </div>
    </aside>

    <!-- Center Canvas Stage -->
    <section class="canvas-stage" aria-label="Trait drawing canvas">
      <div class="canvas-meta">
        <div class="canvas-badge-group">
          <span class="studio-pill studio-pill-yellow mono">{project.config.canvasWidth} × {project.config.canvasHeight}</span>
          <span class="studio-pill">
            {activeCategory ? activeCategory.name : "No category"}
            {#if activeVariant}
              <span class="sep-dot" aria-hidden="true">/</span>
              <span class="active-trait-label">{activeVariant.name}</span>
            {/if}
          </span>
        </div>

        <div class="history-bar">
          <button
            type="button"
            class="btn-studio btn-studio-secondary btn-xs"
            data-testid="studio-undo"
            disabled={!activeHistoryStats.canUndo}
            onclick={handleUndo}
            title="Undo (Ctrl/Cmd+Z)"
          >
            Undo <span class="mono count-chip">{activeHistoryStats.undoDepth}</span>
          </button>
          <button
            type="button"
            class="btn-studio btn-studio-secondary btn-xs"
            data-testid="studio-redo"
            disabled={!activeHistoryStats.canRedo}
            onclick={handleRedo}
            title="Redo (Ctrl/Cmd+Shift+Z)"
          >
            Redo <span class="mono count-chip">{activeHistoryStats.redoDepth}</span>
          </button>
          <button
            type="button"
            class="btn-studio btn-studio-secondary btn-xs"
            data-testid="studio-clear-canvas"
            disabled={!activeVariant}
            onclick={handleClearCanvas}
          >
            Clear
          </button>
        </div>
      </div>

      <div class="canvas-viewport">
        <div
          class="canvas-frame"
          style:--grid-size={project.config.canvasWidth}
        >
          <canvas
            bind:this={canvasEl}
            class={["studio-canvas", { pixelated: project.config.mode === "pixel" }]}
            data-testid="studio-canvas"
            width={project.config.canvasWidth}
            height={project.config.canvasHeight}
            onpointerdown={handlePointerDown}
            onpointermove={handlePointerMove}
            onpointerup={handlePointerUp}
            onpointercancel={handlePointerUp}
          ></canvas>

          {#if project.config.mode === "pixel" && showPixelGrid}
            <div class="pixel-grid-overlay" aria-hidden="true"></div>
          {/if}

          {#if brush.symmetry}
            <div class="symmetry-guide" aria-hidden="true"></div>
          {/if}
        </div>
      </div>

      <div
        class={`status-bar tone-${statusTone}`}
        role="status"
        aria-live="polite"
        data-testid="studio-status"
      >
        <span class="status-dot" aria-hidden="true"></span>
        <span class="status-text">{statusMessage}</span>
        <span class="status-summary mono">
          {project.categories.length} {project.categories.length === 1 ? "layer" : "layers"} · {totalTraitCount} {totalTraitCount === 1 ? "trait" : "traits"}
        </span>
      </div>
    </section>

    <!-- Right Toolbar -->
    <aside class="studio-panel tools-panel" aria-label="Drawing tools">
      <div class="section-label">Tools</div>
      <div class="tool-grid" role="group" aria-label="Active tool">
        <button
          type="button"
          class={["tool-btn", { active: activeTool === "brush" }]}
          aria-pressed={activeTool === "brush"}
          data-testid="studio-tool-brush"
          onclick={() => (activeTool = "brush")}
        >
          <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
            <path d="M13.5 3.5l3 3L8 15l-4 1 1-4 8.5-8.5z" stroke-linejoin="round" />
          </svg>
          <span>Brush</span>
        </button>

        <button
          type="button"
          class={["tool-btn", { active: activeTool === "eraser" }]}
          aria-pressed={activeTool === "eraser"}
          data-testid="studio-tool-eraser"
          onclick={() => (activeTool = "eraser")}
        >
          <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
            <path d="M11 3l6 6-7 7H5l-2-2 8-11z" stroke-linejoin="round" />
            <path d="M6.5 9.5l4 4" />
          </svg>
          <span>Eraser</span>
        </button>

        <button
          type="button"
          class={["tool-btn", { active: activeTool === "fill" }]}
          aria-pressed={activeTool === "fill"}
          data-testid="studio-tool-fill"
          onclick={() => (activeTool = "fill")}
        >
          <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
            <path d="M4 10l6-6 6 6-6 6-6-6z" stroke-linejoin="round" />
            <path d="M15.5 13.5c1 1.5 1.5 2.3 1.5 3a1.5 1.5 0 01-3 0c0-.7.5-1.5 1.5-3z" fill="currentColor" stroke="none" />
          </svg>
          <span>Fill</span>
        </button>

        <button
          type="button"
          class={["tool-btn", { active: activeTool === "eyedropper" }]}
          aria-pressed={activeTool === "eyedropper"}
          data-testid="studio-tool-eyedropper"
          onclick={() => (activeTool = "eyedropper")}
        >
          <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
            <path d="M12.5 4.5l3 3M11 6l3 3-7 7H4v-3l7-7z" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
          <span>Pick</span>
        </button>
      </div>

      <div class="divider"></div>

      <div class="section-label">Brush</div>
      <div class="control-stack">
        <label class="slider-row">
          <span class="control-head">
            <span>Size</span>
            <span class="mono">{brush.size}px</span>
          </span>
          <input
            type="range"
            min="1"
            max={maxBrushSize}
            step="1"
            bind:value={brush.size}
            data-testid="studio-brush-size"
          />
        </label>

        <label class="slider-row">
          <span class="control-head">
            <span>Opacity</span>
            <span class="mono">{Math.round(brush.opacity * 100)}%</span>
          </span>
          <input
            type="range"
            min="0.05"
            max="1"
            step="0.05"
            bind:value={brush.opacity}
            data-testid="studio-brush-opacity"
          />
        </label>

        {#if project.config.mode === "freehand"}
          <label class="slider-row">
            <span class="control-head">
              <span>Smoothing</span>
              <span class="mono">{Math.round(brush.smoothing * 100)}%</span>
            </span>
            <input
              type="range"
              min="0"
              max="0.9"
              step="0.05"
              bind:value={brush.smoothing}
              data-testid="studio-brush-smoothing"
            />
          </label>
        {/if}
      </div>

      <div class="divider"></div>

      <div class="section-label">Guides</div>
      <div class="toggle-stack">
        <button
          type="button"
          class={["toggle-chip", { on: brush.symmetry }]}
          aria-pressed={brush.symmetry}
          data-testid="studio-symmetry-toggle"
          onclick={() => (brush.symmetry = !brush.symmetry)}
        >
          <span>Mirror Symmetry</span>
          <span class="mono chip-state">{brush.symmetry ? "ON" : "OFF"}</span>
        </button>

        <button
          type="button"
          class={["toggle-chip", { on: onionSkinEnabled }]}
          aria-pressed={onionSkinEnabled}
          data-testid="studio-onion-skin-toggle"
          onclick={() => (onionSkinEnabled = !onionSkinEnabled)}
        >
          <span>Onion Skin</span>
          <span class="mono chip-state">{onionSkinEnabled ? "ON" : "OFF"}</span>
        </button>

        {#if onionSkinEnabled}
          <label class="slider-row compact">
            <span class="control-head">
              <span>Guide Opacity</span>
              <span class="mono">{Math.round(onionSkinOpacity * 100)}%</span>
            </span>
            <input
              type="range"
              min="0.05"
              max="0.8"
              step="0.05"
              bind:value={onionSkinOpacity}
            />
          </label>
        {/if}

        {#if project.config.mode === "pixel"}
          <button
            type="button"
            class={["toggle-chip", { on: showPixelGrid }]}
            aria-pressed={showPixelGrid}
            onclick={() => (showPixelGrid = !showPixelGrid)}
          >
            <span>Pixel Grid</span>
            <span class="mono chip-state">{showPixelGrid ? "ON" : "OFF"}</span>
          </button>
        {/if}
      </div>

      <div class="divider"></div>

      <div class="section-label">Color</div>
      <div class="color-row">
        <input
          type="color"
          class="color-picker"
          bind:value={brush.color}
          aria-label="Brush color"
          data-testid="studio-color-input"
        />
        <span class="color-hex mono">{brush.color.toUpperCase()}</span>
      </div>
      <div class="swatch-grid" role="group" aria-label="Color palette">
        {#each DEFAULT_PALETTE as swatch (swatch)}
          <button
            type="button"
            class={["swatch", { selected: brush.color.toLowerCase() === swatch.toLowerCase() }]}
            style:background-color={swatch}
            aria-label={`Select color ${swatch}`}
            onclick={() => (brush.color = swatch)}
          ></button>
        {/each}
      </div>
    </aside>
  </div>
</div>

<style>
  .studio-root {
    --sp-bg: #fffdf7;
    --sp-surface: #ffffff;
    --sp-butter: #fff8e7;
    --sp-ink: #18181b;
    --sp-muted: #52525b;
    --sp-coral: #ff5a5f;
    --sp-coral-hover: #e6484d;
    --sp-sky: #38bdf8;
    --sp-sky-deep: #0284c7;
    --sp-sky-soft: #e0f2fe;
    --sp-yellow: #facc15;
    --sp-yellow-soft: #fef9c3;
    --sp-purple: #b026ff;
    --sp-shadow: 3px 3px 0 #18181b;
    --sp-shadow-sm: 2px 2px 0 #18181b;
    --sp-radius: 12px;
    --sp-radius-sm: 8px;
    --sp-sans: var(--font-sans, "Fredoka", "Nunito", "Inter", ui-sans-serif, system-ui, sans-serif);
    --sp-mono: var(--font-mono, "JetBrains Mono", ui-monospace, SFMono-Regular, monospace);

    display: flex;
    flex-direction: column;
    gap: 0.65rem;
    color: var(--sp-ink);
    font-family: var(--sp-sans);
    min-width: 0;
    max-width: 100%;
    box-sizing: border-box;
  }

  .studio-root *,
  .studio-root *::before,
  .studio-root *::after {
    box-sizing: border-box;
  }

  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
    border: 0;
  }

  .mono {
    font-family: var(--sp-mono);
    font-variant-numeric: tabular-nums;
  }

  /* Buttons */
  .btn-studio {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.35rem;
    border: 2px solid var(--sp-ink);
    border-radius: var(--sp-radius-sm);
    font-family: var(--sp-sans);
    font-weight: 700;
    cursor: pointer;
    box-shadow: var(--sp-shadow-sm);
    transition: transform 90ms ease, box-shadow 90ms ease, background-color 120ms ease;
    white-space: nowrap;
  }

  .btn-studio:hover:not(:disabled) {
    transform: translate(-1px, -1px);
    box-shadow: var(--sp-shadow);
  }

  .btn-studio:active:not(:disabled) {
    transform: translate(1px, 1px);
    box-shadow: 1px 1px 0 var(--sp-ink);
  }

  .btn-studio:disabled {
    opacity: 0.45;
    cursor: not-allowed;
    box-shadow: none;
  }

  .btn-studio:focus-visible,
  .seg-btn:focus-visible,
  .tool-btn:focus-visible,
  .toggle-chip:focus-visible,
  .swatch:focus-visible,
  .icon-btn:focus-visible,
  .req-toggle:focus-visible,
  .add-trait-btn:focus-visible,
  .menu-item:focus-visible,
  .select-input:focus-visible,
  .text-input:focus-visible {
    outline: 2px solid var(--sp-purple);
    outline-offset: 2px;
  }

  .btn-sm {
    min-height: 2rem;
    padding: 0 0.72rem;
    font-size: 0.82rem;
  }

  .btn-xs {
    min-height: 1.85rem;
    padding: 0 0.56rem;
    font-size: 0.76rem;
  }

  .btn-studio-primary {
    background: var(--sp-coral);
    color: #ffffff;
  }

  .btn-studio-primary:hover:not(:disabled) {
    background: var(--sp-coral-hover);
  }

  .btn-studio-secondary {
    background: var(--sp-surface);
    color: var(--sp-ink);
  }

  .btn-studio-secondary:hover:not(:disabled),
  .btn-studio-secondary.is-open {
    background: var(--sp-butter);
  }

  .btn-studio-sky {
    background: var(--sp-sky);
    color: var(--sp-ink);
  }

  .btn-studio-sky:hover:not(:disabled) {
    background: #22b2f5;
  }

  /* Compact topbar */
  .studio-topbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.6rem;
    flex-wrap: wrap;
    padding: 0.45rem 0.65rem;
    background: var(--sp-surface);
    border: 2px solid var(--sp-ink);
    border-radius: var(--sp-radius);
    box-shadow: var(--sp-shadow);
    min-width: 0;
  }

  .mode-bar,
  .bundle-actions {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    flex-wrap: wrap;
    min-width: 0;
  }

  .layer-tally {
    font-size: 0.74rem;
    font-weight: 600;
    color: var(--sp-muted);
    background: var(--sp-butter);
    border: 1.5px solid var(--sp-ink);
    border-radius: 999px;
    padding: 0.16rem 0.55rem;
    white-space: nowrap;
  }

  .segmented {
    display: inline-flex;
    padding: 2px;
    border-radius: var(--sp-radius-sm);
    background: var(--sp-butter);
    border: 2px solid var(--sp-ink);
  }

  .seg-btn {
    padding: 0.24rem 0.68rem;
    border: 0;
    border-radius: 5px;
    background: transparent;
    color: var(--sp-muted);
    font-family: var(--sp-sans);
    font-size: 0.8rem;
    font-weight: 700;
    cursor: pointer;
    transition: background-color 120ms ease, color 120ms ease;
  }

  .seg-btn:hover {
    color: var(--sp-ink);
  }

  .seg-btn.active {
    background: var(--sp-coral);
    color: #ffffff;
  }

  .select-input,
  .text-input {
    min-height: 1.95rem;
    padding: 0 0.55rem;
    border-radius: var(--sp-radius-sm);
    border: 2px solid var(--sp-ink);
    background: var(--sp-bg);
    color: var(--sp-ink);
    font-size: 0.8rem;
    font-weight: 600;
  }

  .text-input::placeholder {
    color: var(--sp-muted);
    font-weight: 500;
  }

  .inline-name .text-input {
    width: 11.5rem;
    max-width: 100%;
  }

  /* Project dropdown menu */
  .project-menu-wrap {
    position: relative;
  }

  .caret {
    font-size: 0.72rem;
    line-height: 1;
  }

  .project-menu-popover {
    position: absolute;
    top: calc(100% + 6px);
    right: 0;
    z-index: 40;
    min-width: 158px;
    padding: 0.32rem;
    background: var(--sp-surface);
    border: 2px solid var(--sp-ink);
    border-radius: var(--sp-radius-sm);
    box-shadow: var(--sp-shadow);
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
  }

  .menu-item {
    width: 100%;
    text-align: left;
    padding: 0.42rem 0.62rem;
    border: 0;
    border-radius: 5px;
    background: transparent;
    color: var(--sp-ink);
    font-family: var(--sp-sans);
    font-size: 0.82rem;
    font-weight: 600;
    cursor: pointer;
    transition: background-color 100ms ease;
  }

  .menu-item:hover {
    background: var(--sp-butter);
  }

  .menu-item-danger {
    color: #b91c1c;
  }

  .menu-item-danger:hover {
    background: #fee2e2;
  }

  .menu-divider {
    height: 1.5px;
    background: #e4e4e7;
    margin: 0.18rem 0.2rem;
  }

  /* 3-column workbench: Layers | Canvas | Tools */
  .studio-grid {
    display: grid;
    grid-template-columns: 296px minmax(0, 1fr) 216px;
    gap: 0.7rem;
    align-items: start;
    min-width: 0;
  }

  .studio-panel {
    background: var(--sp-surface);
    border: 2px solid var(--sp-ink);
    border-radius: var(--sp-radius);
    box-shadow: var(--sp-shadow);
    padding: 0.68rem;
    display: flex;
    flex-direction: column;
    gap: 0.55rem;
    min-width: 0;
  }

  .section-label {
    font-size: 0.72rem;
    font-weight: 800;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--sp-ink);
  }

  .divider {
    height: 1.5px;
    background: #e4e4e7;
    margin: 0.08rem 0;
  }

  /* Tools panel */
  .tool-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0.36rem;
  }

  .tool-btn {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.18rem;
    padding: 0.42rem 0.28rem;
    border-radius: var(--sp-radius-sm);
    border: 2px solid var(--sp-ink);
    background: var(--sp-bg);
    color: var(--sp-ink);
    font-family: var(--sp-sans);
    font-size: 0.76rem;
    font-weight: 700;
    cursor: pointer;
    transition: background-color 110ms ease, transform 90ms ease, box-shadow 90ms ease;
  }

  .tool-btn:hover {
    background: var(--sp-butter);
  }

  .tool-btn.active {
    background: var(--sp-sky);
    color: var(--sp-ink);
    box-shadow: var(--sp-shadow-sm);
    transform: translate(-1px, -1px);
  }

  .control-stack,
  .toggle-stack {
    display: flex;
    flex-direction: column;
    gap: 0.42rem;
  }

  .slider-row {
    display: flex;
    flex-direction: column;
    gap: 0.14rem;
    font-size: 0.76rem;
    font-weight: 600;
    color: var(--sp-muted);
  }

  .slider-row.compact {
    margin-top: -0.1rem;
  }

  .control-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
  }

  .control-head .mono {
    color: var(--sp-ink);
    font-weight: 700;
    font-size: 0.72rem;
  }

  .slider-row input[type="range"] {
    width: 100%;
    cursor: pointer;
    accent-color: var(--sp-coral);
    margin: 0;
  }

  .toggle-chip {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.4rem;
    padding: 0.34rem 0.52rem;
    border-radius: var(--sp-radius-sm);
    border: 2px solid var(--sp-ink);
    background: var(--sp-bg);
    color: var(--sp-ink);
    font-family: var(--sp-sans);
    font-size: 0.75rem;
    font-weight: 700;
    cursor: pointer;
    transition: background-color 110ms ease;
  }

  .toggle-chip:hover {
    background: var(--sp-butter);
  }

  .toggle-chip.on {
    background: var(--sp-sky-soft);
  }

  .chip-state {
    font-size: 0.66rem;
    font-weight: 800;
    padding: 0.08rem 0.36rem;
    border-radius: 999px;
    border: 1.5px solid var(--sp-ink);
    background: var(--sp-surface);
    color: var(--sp-muted);
  }

  .toggle-chip.on .chip-state {
    background: var(--sp-yellow);
    color: var(--sp-ink);
  }

  .color-row {
    display: flex;
    align-items: center;
    gap: 0.48rem;
  }

  .color-picker {
    width: 2.15rem;
    height: 1.85rem;
    padding: 0;
    border: 2px solid var(--sp-ink);
    border-radius: 6px;
    background: transparent;
    cursor: pointer;
  }

  .color-hex {
    font-size: 0.76rem;
    font-weight: 700;
    color: var(--sp-ink);
  }

  .swatch-grid {
    display: grid;
    grid-template-columns: repeat(8, minmax(0, 1fr));
    gap: 0.25rem;
  }

  .swatch {
    width: 100%;
    aspect-ratio: 1 / 1;
    border-radius: 4px;
    border: 1.5px solid rgba(24, 24, 27, 0.45);
    padding: 0;
    cursor: pointer;
  }

  .swatch.selected {
    border: 2px solid var(--sp-ink);
    outline: 2px solid var(--sp-sky);
    outline-offset: 1px;
  }

  /* Center canvas stage */
  .canvas-stage {
    background: var(--sp-butter);
    border: 2px solid var(--sp-ink);
    border-radius: var(--sp-radius);
    box-shadow: var(--sp-shadow);
    padding: 0.65rem;
    display: flex;
    flex-direction: column;
    gap: 0.52rem;
    min-width: 0;
  }

  .canvas-meta {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.45rem;
    flex-wrap: wrap;
  }

  .canvas-badge-group,
  .history-bar {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    flex-wrap: wrap;
    min-width: 0;
  }

  .studio-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    padding: 0.18rem 0.55rem;
    border-radius: 999px;
    border: 1.5px solid var(--sp-ink);
    background: var(--sp-surface);
    color: var(--sp-ink);
    font-size: 0.74rem;
    font-weight: 700;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .studio-pill-yellow {
    background: var(--sp-yellow);
    color: var(--sp-ink);
  }

  .sep-dot {
    color: var(--sp-muted);
  }

  .active-trait-label {
    color: var(--sp-sky-deep);
    font-weight: 700;
  }

  .count-chip {
    font-size: 0.68rem;
    padding: 0 0.28rem;
    border-radius: 999px;
    background: var(--sp-butter);
    border: 1px solid var(--sp-ink);
    color: var(--sp-ink);
  }

  .canvas-viewport {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0.6rem;
    border-radius: var(--sp-radius-sm);
    border: 2px solid var(--sp-ink);
    background: var(--sp-bg);
    background-image: radial-gradient(rgba(24, 24, 27, 0.08) 1px, transparent 1px);
    background-size: 14px 14px;
    min-height: 0;
  }

  .canvas-frame {
    position: relative;
    width: min(100%, 440px, 52vh);
    aspect-ratio: 1 / 1;
    border: 2px solid var(--sp-ink);
    border-radius: 6px;
    overflow: hidden;
    background-color: #ffffff;
    background-image:
      linear-gradient(45deg, #f1ece2 25%, transparent 25%),
      linear-gradient(-45deg, #f1ece2 25%, transparent 25%),
      linear-gradient(45deg, transparent 75%, #f1ece2 75%),
      linear-gradient(-45deg, transparent 75%, #f1ece2 75%);
    background-size: 16px 16px;
    background-position:
      0 0,
      0 8px,
      8px -8px,
      -8px 0;
    box-shadow: var(--sp-shadow);
  }

  .studio-canvas {
    display: block;
    width: 100%;
    height: 100%;
    cursor: crosshair;
    touch-action: none;
  }

  .pixelated {
    image-rendering: pixelated;
    image-rendering: crisp-edges;
  }

  .pixel-grid-overlay {
    position: absolute;
    inset: 0;
    pointer-events: none;
    background-image:
      linear-gradient(to right, rgba(24, 24, 27, 0.12) 1px, transparent 1px),
      linear-gradient(to bottom, rgba(24, 24, 27, 0.12) 1px, transparent 1px);
    background-size:
      calc(100% / var(--grid-size)) 100%,
      100% calc(100% / var(--grid-size));
  }

  .symmetry-guide {
    position: absolute;
    top: 0;
    bottom: 0;
    left: 50%;
    width: 1px;
    border-left: 2px dashed rgba(255, 90, 95, 0.8);
    pointer-events: none;
  }

  /* Inline status / error alert bar */
  .status-bar {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    padding: 0.36rem 0.62rem;
    border-radius: var(--sp-radius-sm);
    border: 2px solid var(--sp-ink);
    background: var(--sp-surface);
    font-size: 0.76rem;
    font-weight: 600;
    color: var(--sp-ink);
    flex-wrap: wrap;
    min-width: 0;
  }

  .status-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--sp-muted);
    border: 1px solid var(--sp-ink);
    flex: none;
  }

  .status-text {
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .status-bar.tone-ok {
    background: #dcfce7;
    color: #14532d;
  }

  .status-bar.tone-ok .status-dot {
    background: #16a34a;
  }

  .status-bar.tone-warn {
    background: var(--sp-yellow-soft);
    color: #713f12;
  }

  .status-bar.tone-warn .status-dot {
    background: #eab308;
  }

  .status-bar.tone-err {
    background: #fee2e2;
    color: #7f1d1d;
    border-color: #991b1b;
  }

  .status-bar.tone-err .status-dot {
    background: #dc2626;
  }

  .status-summary {
    margin-left: auto;
    font-size: 0.72rem;
    font-weight: 700;
    color: var(--sp-muted);
    white-space: nowrap;
  }

  .status-bar.tone-ok .status-summary {
    color: #166534;
  }

  .status-bar.tone-warn .status-summary {
    color: #854d0e;
  }

  .status-bar.tone-err .status-summary {
    color: #991b1b;
  }

  /* Layers panel */
  .layers-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 0.4rem;
  }

  .layers-title-group {
    display: flex;
    align-items: baseline;
    gap: 0.4rem;
    min-width: 0;
  }

  .layer-order-hint {
    font-size: 0.68rem;
    font-weight: 600;
    color: var(--sp-muted);
    white-space: nowrap;
  }

  .add-cat-form {
    display: flex;
    gap: 0.36rem;
    min-width: 0;
  }

  .add-cat-form .text-input {
    flex: 1;
    min-width: 0;
  }

  .category-list {
    display: flex;
    flex-direction: column;
    gap: 0.38rem;
    max-height: min(460px, 56vh);
    overflow-y: auto;
    padding-right: 2px;
  }

  .category-card {
    background: var(--sp-bg);
    border: 2px solid var(--sp-ink);
    border-radius: var(--sp-radius-sm);
    overflow: hidden;
  }

  .category-card.selected {
    background: var(--sp-butter);
    box-shadow: var(--sp-shadow-sm);
  }

  .category-card.drag-over {
    border-color: var(--sp-purple);
    box-shadow: inset 0 3px 0 var(--sp-purple);
  }

  .category-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.2rem;
    padding: 0.28rem 0.34rem;
  }

  .category-select-btn {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 0.32rem;
    border: 0;
    background: transparent;
    padding: 0.16rem 0.2rem;
    text-align: left;
    cursor: pointer;
    color: var(--sp-ink);
    font-family: var(--sp-sans);
    font-size: 0.82rem;
    font-weight: 700;
  }

  .drag-grip {
    color: var(--sp-muted);
    font-size: 0.72rem;
    letter-spacing: -0.1em;
    cursor: grab;
    flex: none;
  }

  .category-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .cat-count {
    font-size: 0.68rem;
    font-weight: 700;
    color: var(--sp-muted);
    margin-left: auto;
    padding-right: 0.18rem;
  }

  .cat-actions {
    display: flex;
    align-items: center;
    gap: 1px;
    flex: none;
  }

  .req-toggle {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 2.05rem;
    height: 1.28rem;
    padding: 0 0.28rem;
    margin-right: 2px;
    border-radius: 999px;
    border: 1.5px solid var(--sp-ink);
    background: var(--sp-surface);
    color: var(--sp-muted);
    font-size: 0.62rem;
    font-weight: 800;
    line-height: 1;
    cursor: pointer;
    transition: background-color 110ms ease, color 110ms ease;
  }

  .req-toggle:hover {
    background: var(--sp-butter);
    color: var(--sp-ink);
  }

  .req-toggle.required {
    background: var(--sp-yellow);
    color: var(--sp-ink);
  }

  .icon-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 1.28rem;
    height: 1.28rem;
    border: 0;
    border-radius: 4px;
    background: transparent;
    color: var(--sp-muted);
    font-size: 0.78rem;
    font-weight: 700;
    cursor: pointer;
  }

  .icon-btn:hover:not(:disabled) {
    background: rgba(24, 24, 27, 0.08);
    color: var(--sp-ink);
  }

  .icon-btn:disabled {
    opacity: 0.3;
    cursor: not-allowed;
  }

  .icon-btn.muted {
    color: #a1a1aa;
  }

  .icon-btn.danger:hover:not(:disabled) {
    color: #991b1b;
    background: #fee2e2;
  }

  .variant-area {
    display: flex;
    flex-direction: column;
    gap: 0.26rem;
    padding: 0.32rem 0.38rem 0.38rem;
    border-top: 1.5px solid var(--sp-ink);
    background: var(--sp-surface);
  }

  .variant-chip {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.25rem;
    padding: 0.2rem 0.3rem;
    border-radius: 6px;
    border: 1.5px solid #d4d4d8;
    background: var(--sp-bg);
  }

  .variant-chip.active {
    border-color: var(--sp-ink);
    background: var(--sp-sky-soft);
  }

  .variant-pick {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 0.4rem;
    border: 0;
    background: transparent;
    padding: 0;
    text-align: left;
    cursor: pointer;
    color: var(--sp-ink);
    font-family: var(--sp-sans);
    font-size: 0.77rem;
    font-weight: 600;
  }

  .variant-thumb {
    width: 22px;
    height: 22px;
    border-radius: 4px;
    border: 1.5px solid var(--sp-ink);
    background: #ffffff;
    overflow: hidden;
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .variant-thumb img {
    width: 100%;
    height: 100%;
    object-fit: contain;
  }

  .variant-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .rename-input {
    width: 100%;
    min-width: 0;
    padding: 0.08rem 0.28rem;
    border-radius: 4px;
    border: 1.5px solid var(--sp-ink);
    background: #ffffff;
    color: var(--sp-ink);
    font-size: 0.76rem;
  }

  .variant-actions {
    display: flex;
    align-items: center;
    gap: 1px;
    flex: none;
  }

  .mini-btn {
    width: 1.24rem;
    height: 1.24rem;
    border: 0;
    border-radius: 3px;
    background: transparent;
    color: var(--sp-muted);
    font-size: 0.74rem;
    font-weight: 700;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }

  .mini-btn:hover {
    background: rgba(24, 24, 27, 0.08);
    color: var(--sp-ink);
  }

  .mini-btn.danger:hover {
    color: #991b1b;
    background: #fee2e2;
  }

  .add-trait-btn {
    width: 100%;
    padding: 0.28rem 0.45rem;
    border-radius: 6px;
    border: 1.5px dashed var(--sp-ink);
    background: var(--sp-bg);
    color: var(--sp-ink);
    font-family: var(--sp-sans);
    font-size: 0.74rem;
    font-weight: 700;
    cursor: pointer;
    text-align: center;
  }

  .add-trait-btn:hover {
    background: var(--sp-yellow-soft);
  }

  /* Responsive: Tablet (768x1024) */
  @media (max-width: 1060px) {
    .studio-grid {
      grid-template-columns: minmax(0, 1fr) 210px;
    }

    .layers-panel {
      grid-column: 1 / -1;
      order: 3;
    }

    .canvas-stage {
      order: 1;
    }

    .tools-panel {
      order: 2;
    }

    .category-list {
      max-height: none;
    }
  }

  /* Responsive: Mobile (390x844) */
  @media (max-width: 720px) {
    .studio-grid {
      grid-template-columns: minmax(0, 1fr);
    }

    .studio-topbar {
      padding: 0.45rem;
    }

    .mode-bar,
    .bundle-actions {
      width: 100%;
      justify-content: space-between;
    }

    .inline-name {
      flex: 1 1 100%;
    }

    .inline-name .text-input {
      width: 100%;
    }

    .canvas-frame {
      width: min(100%, 360px);
    }

    .status-summary {
      margin-left: 0;
    }

    .project-menu-popover {
      right: 0;
    }
  }
</style>
