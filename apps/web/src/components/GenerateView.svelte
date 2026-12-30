<script lang="ts">
  import {
    MAX_IMAGE_BYTES,
    MAX_MANIFEST_BYTES,
    MAX_MANIFEST_DESC_CHARS,
    MAX_PNG_DIMENSION_COLLECTION,
    MAX_PNG_DIMENSION_NFT,
    PARANO1D_PROTOCOL_VERSION,
    validateHttpsWebsite,
    validatePngBytes,
    type ExclusionRule,
    type StudioProject,
    type TraitCategory,
    type TraitVariant,
  } from "@pylon-launchpad/shared";
  import {
    computeFitDimensions,
    computeMediaAssetsFromBytes,
    estimateMaxCombinations,
    exportAssetPackZip,
    generateCollectionEditions,
    importAssetPackFiles,
    importAssetPackZip,
    normalizeCategoryWeights,
    type CollectionSummary,
    type EditionAsset,
    type GeneratedAssetPack,
    type RarityCategoryStat,
  } from "../lib/generator";
  import { getProverClient } from "../lib/prover";
  import { base64ToBytes, bytesToBase64 } from "../lib/studio";

  interface Props {
    project: StudioProject;
    pngBytesByVariantId: Record<string, Uint8Array>;
    assetPack: GeneratedAssetPack | null;
    onProceedToLaunch: () => void;
  }

  let {
    project = $bindable(),
    pngBytesByVariantId,
    assetPack = $bindable(),
    onProceedToLaunch,
  }: Props = $props();

  let exclusionSourceId = $state("");
  let exclusionTargetId = $state("");
  let includeTraitsInDescription = $state(false);

  let isGenerating = $state(false);
  let progressLabel = $state("");

  type StatusTone = "neutral" | "ok" | "warn" | "err";
  let statusMessage = $state("Configure weights, rules, and seed, then generate your collection.");
  let statusTone = $state<StatusTone>("neutral");
  let errorBanner = $state<{ title: string; detail: string; hint?: string } | null>(null);

  let inspectedEdition = $state<EditionAsset | null>(null);
  let inspectorDialog: HTMLDialogElement | null = $state(null);
  let importZipInput: HTMLInputElement | null = $state(null);
  let importFolderInput: HTMLInputElement | null = $state(null);
  let copiedField = $state<string | null>(null);

  const utf8Decoder = new TextDecoder();
  const folderInputAttrs = { webkitdirectory: "", directory: "" } as Record<string, string>;

  let sortedCategoriesAsc = $derived(
    [...project.categories].sort((a, b) => a.zIndex - b.zIndex),
  );

  let categoriesWithVariants = $derived(
    sortedCategoriesAsc.filter((c) => c.variants.length > 0),
  );

  let variantLookup = $derived.by(() => {
    const map = new Map<string, { variant: TraitVariant; category: TraitCategory }>();
    for (const category of sortedCategoriesAsc) {
      for (const variant of category.variants) {
        map.set(variant.id, { variant, category });
      }
    }
    return map;
  });

  let maxCombinations = $derived(estimateMaxCombinations(project.categories));

  let weightRowsByCategory = $derived(
    categoriesWithVariants.map((category) => {
      const normalized = normalizeCategoryWeights(category);
      const pctById = new Map(normalized.map((item) => [item.variantId, item.pct]));
      const noneEntry = normalized.find((item) => item.isNone) ?? null;
      return {
        category,
        items: category.variants.map((variant) => ({
          variant,
          pct: pctById.get(variant.id) ?? 0,
        })),
        noneEntry,
      };
    }),
  );

  let exclusionRows = $derived(
    project.exclusions.map((rule) => {
      const src = variantLookup.get(rule.sourceVariantId);
      const tgt = variantLookup.get(rule.targetVariantId);
      return {
        rule,
        srcLabel: src ? `${src.category.name}: ${src.variant.name}` : rule.sourceVariantId,
        tgtLabel: tgt ? `${tgt.category.name}: ${tgt.variant.name}` : rule.targetVariantId,
      };
    }),
  );

  let rarityBreakdown = $derived<RarityCategoryStat[]>(assetPack?.summary.rarity ?? []);

  let inspectedManifestText = $derived(
    inspectedEdition ? utf8Decoder.decode(inspectedEdition.manifestBytes) : "",
  );

  // Keep default exclusion dropdowns populated when variants change.
  $effect(() => {
    const allIds = categoriesWithVariants.flatMap((c) => c.variants.map((v) => v.id));
    if (allIds.length === 0) {
      exclusionSourceId = "";
      exclusionTargetId = "";
      return;
    }
    if (!allIds.includes(exclusionSourceId)) {
      exclusionSourceId = allIds[0]!;
    }
    if (!allIds.includes(exclusionTargetId)) {
      exclusionTargetId = allIds[1] ?? allIds[0]!;
    }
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

  function randomizeSeed(): void {
    const bytes = new Uint8Array(6);
    crypto.getRandomValues(bytes);
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    project.seed = `pylon-${hex}`;
    project.updatedAt = new Date().toISOString();
  }

  function updateVariantWeight(variant: TraitVariant, rawValue: string): void {
    const parsed = Number(rawValue);
    variant.weight = Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
    project.updatedAt = new Date().toISOString();
  }

  function toggleCategoryRequired(category: TraitCategory): void {
    category.required = !category.required;
    project.updatedAt = new Date().toISOString();
    setStatus(
      `Set "${category.name}" to ${category.required ? "required" : "optional"}.`,
      "neutral",
    );
  }

  function formatWeight(weight: number): string {
    if (Number.isInteger(weight)) return String(weight);
    return String(Number(weight.toFixed(2)));
  }

  function handleAddExclusion(): void {
    if (!exclusionSourceId || !exclusionTargetId) {
      setStatus("Create or import trait variants before adding exclusions.", "warn");
      return;
    }
    if (exclusionSourceId === exclusionTargetId) {
      setStatus("Select two different traits for an exclusion rule.", "warn");
      return;
    }
    const exists = project.exclusions.some(
      (r) =>
        (r.sourceVariantId === exclusionSourceId && r.targetVariantId === exclusionTargetId) ||
        (r.sourceVariantId === exclusionTargetId && r.targetVariantId === exclusionSourceId),
    );
    if (exists) {
      setStatus("That exclusion pair already exists.", "warn");
      return;
    }
    const rule: ExclusionRule = {
      id: `ex-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      sourceVariantId: exclusionSourceId,
      targetVariantId: exclusionTargetId,
    };
    project.exclusions = [...project.exclusions, rule];
    project.updatedAt = new Date().toISOString();
    setStatus("Added exclusion rule.", "ok");
  }

  function handleRemoveExclusion(ruleId: string): void {
    project.exclusions = project.exclusions.filter((r) => r.id !== ruleId);
    project.updatedAt = new Date().toISOString();
    setStatus("Removed exclusion rule.", "neutral");
  }

  function loadImageFromUrl(src: string): Promise<HTMLImageElement | null> {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
      img.src = src;
    });
  }

  async function loadVariantImage(variant: TraitVariant): Promise<HTMLImageElement | null> {
    const rawBytes = pngBytesByVariantId[variant.id];
    if (rawBytes && rawBytes.byteLength > 0) {
      const blob = new Blob([new Uint8Array(rawBytes)], { type: "image/png" });
      const url = URL.createObjectURL(blob);
      const img = await loadImageFromUrl(url);
      URL.revokeObjectURL(url);
      if (img) return img;
    }
    if (variant.dataUrl) {
      return loadImageFromUrl(variant.dataUrl);
    }
    return null;
  }

  async function canvasToPng(
    canvas: HTMLCanvasElement,
  ): Promise<{ bytes: Uint8Array; dataUrl: string }> {
    const dataUrl = canvas.toDataURL("image/png");
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob((b) => resolve(b), "image/png"),
    );
    if (blob) {
      return { bytes: new Uint8Array(await blob.arrayBuffer()), dataUrl };
    }
    const base64 = dataUrl.split(",")[1] ?? "";
    return { bytes: base64ToBytes(base64), dataUrl };
  }

  function computeOutputSize(
    srcW: number,
    srcH: number,
    mode: "freehand" | "pixel",
    maxDim: number,
  ): { width: number; height: number } {
    if (mode === "pixel") {
      const targetScale = Math.max(1, Math.floor(Math.min(512, maxDim) / Math.max(srcW, srcH)));
      return computeFitDimensions(srcW * targetScale, srcH * targetScale, maxDim);
    }
    return computeFitDimensions(srcW, srcH, maxDim);
  }

  async function handleGenerate(): Promise<void> {
    errorBanner = null;

    if (project.config.supply < 1 || !Number.isInteger(project.config.supply)) {
      errorBanner = {
        title: "Invalid supply",
        detail: "Supply must be a positive whole number (1 or greater).",
      };
      return;
    }

    const websiteTrimmed = project.config.website?.trim();
    let validatedWebsite: string | undefined;
    if (websiteTrimmed) {
      const siteCheck = validateHttpsWebsite(websiteTrimmed);
      if (!siteCheck.ok) {
        errorBanner = {
          title: "Invalid website URL",
          detail: siteCheck.error,
        };
        setStatus(siteCheck.error, "err");
        return;
      }
      validatedWebsite = siteCheck.url;
    }

    isGenerating = true;
    progressLabel = "Sampling deterministic trait combinations…";
    setStatus("Generating editions…", "neutral");

    try {
      const result = generateCollectionEditions({
        config: {
          ...project.config,
          name: project.config.name.trim() || "Untitled Collection",
        },
        categories: project.categories,
        exclusions: project.exclusions,
        seed: project.seed.trim() || "pylon-default",
      });

      if (!result.ok) {
        errorBanner = {
          title: `Generation stopped (${result.reason.replaceAll("_", " ")})`,
          detail: result.error,
          hint: `Estimated max unique combinations: ${result.maxPossibleHint.toLocaleString("en-US")}. Adjust supply, add variants, or relax exclusion rules.`,
        };
        setStatus(result.error, "err");
        return;
      }

      progressLabel = "Preloading trait layer images…";
      const loadedImages = new Map<string, HTMLImageElement>();
      for (const cat of sortedCategoriesAsc) {
        for (const variant of cat.variants) {
          const img = await loadVariantImage(variant);
          if (img) {
            loadedImages.set(variant.id, img);
          }
        }
      }

      progressLabel = "Initializing Parano1d WASM prover Worker…";
      const prover = await getProverClient();

      const outDim = computeOutputSize(
        project.config.canvasWidth,
        project.config.canvasHeight,
        project.config.mode,
        MAX_PNG_DIMENSION_NFT,
      );
      const isPixel = project.config.mode === "pixel";
      const collectionName = project.config.name.trim() || "Untitled Collection";
      const description = project.config.description?.trim() || undefined;
      const symbol = project.config.symbol?.trim() || undefined;
      const website = validatedWebsite;

      const editionAssets: EditionAsset[] = [];

      const compositeCanvas = document.createElement("canvas");
      compositeCanvas.width = outDim.width;
      compositeCanvas.height = outDim.height;
      const ctx = compositeCanvas.getContext("2d");
      if (!ctx) {
        throw new Error("Could not acquire 2D canvas context for compositing.");
      }

      for (const ed of result.editions) {
        progressLabel = `Compositing & BLAKE3 hashing edition ${ed.edition} / ${result.editions.length}…`;
        ctx.clearRect(0, 0, outDim.width, outDim.height);
        ctx.imageSmoothingEnabled = !isPixel;

        for (const cat of sortedCategoriesAsc) {
          const chosenVariantName = ed.traitSelection[cat.name];
          if (!chosenVariantName) continue;
          const chosenVariant = cat.variants.find((v) => v.name === chosenVariantName);
          if (!chosenVariant) continue;
          const img = loadedImages.get(chosenVariant.id);
          if (img) {
            ctx.drawImage(img, 0, 0, outDim.width, outDim.height);
          }
        }

        const { bytes: pngBytes, dataUrl } = await canvasToPng(compositeCanvas);
        if (pngBytes.byteLength > MAX_IMAGE_BYTES) {
          throw new Error(`Edition #${ed.edition} PNG exceeds 4 MiB limit (${pngBytes.byteLength} B).`);
        }
        const pngCheck = validatePngBytes(pngBytes, MAX_PNG_DIMENSION_NFT);
        if (!pngCheck.ok) {
          throw new Error(`Edition #${ed.edition} PNG invalid: ${pngCheck.error}`);
        }

        const media = await computeMediaAssetsFromBytes({
          pngBytes,
          width: pngCheck.width,
          height: pngCheck.height,
          kind: "nft",
          name: ed.name,
          description,
          website,
          traitSelection: ed.traitSelection,
          includeTraitsInDescription,
          prover,
        });

        editionAssets.push({
          edition: ed.edition,
          name: ed.name,
          imagePath: ed.imagePath,
          manifestPath: ed.manifestPath,
          imageBytes: pngBytes,
          imageWidth: pngCheck.width,
          imageHeight: pngCheck.height,
          imageHash: media.image.hash,
          manifest: media.manifest,
          manifestBytes: media.manifestBytes,
          metadataHash: media.metadataHash,
          traitSelection: ed.traitSelection,
          dataUrl,
        });
      }

      // Build collection-level icon (<= 512x512) & canonical collection manifest from edition #1.
      let collectionImageBytes: Uint8Array | undefined;
      let collectionManifest;
      let collectionManifestBytes;
      let collectionMetadataHash;

      const firstEdition = editionAssets[0];
      if (firstEdition) {
        progressLabel = "Hashing collection manifest…";
        const iconDim = computeOutputSize(
          firstEdition.imageWidth,
          firstEdition.imageHeight,
          project.config.mode,
          MAX_PNG_DIMENSION_COLLECTION,
        );
        const iconCanvas = document.createElement("canvas");
        iconCanvas.width = iconDim.width;
        iconCanvas.height = iconDim.height;
        const iconCtx = iconCanvas.getContext("2d");
        const firstImg = firstEdition.dataUrl ? await loadImageFromUrl(firstEdition.dataUrl) : null;
        if (iconCtx && firstImg) {
          iconCtx.imageSmoothingEnabled = !isPixel;
          iconCtx.drawImage(firstImg, 0, 0, iconDim.width, iconDim.height);
          const iconEncoded = await canvasToPng(iconCanvas);
          const iconCheck = validatePngBytes(iconEncoded.bytes, MAX_PNG_DIMENSION_COLLECTION);
          if (iconCheck.ok) {
            collectionImageBytes = iconEncoded.bytes;
            const colMedia = await computeMediaAssetsFromBytes({
              pngBytes: iconEncoded.bytes,
              width: iconCheck.width,
              height: iconCheck.height,
              kind: "collection",
              name: collectionName,
              symbol,
              description,
              website,
              prover,
            });
            collectionManifest = colMedia.manifest;
            collectionManifestBytes = colMedia.manifestBytes;
            collectionMetadataHash = colMedia.metadataHash;
          }
        }
      }

      const summary: CollectionSummary = {
        format: "pylon-asset-pack",
        version: 1,
        protocolVersion: PARANO1D_PROTOCOL_VERSION,
        collection: {
          name: collectionName,
          ...(symbol ? { symbol } : {}),
          ...(description ? { description } : {}),
          ...(website ? { website } : {}),
          supply: editionAssets.length,
          seed: project.seed.trim() || "pylon-default",
          mode: project.config.mode,
          width: outDim.width,
          height: outDim.height,
          ...(collectionMetadataHash ? { metadataHash: collectionMetadataHash } : {}),
          ...(collectionManifestBytes ? { manifestPath: "collection-manifest.json" } : {}),
          includeTraitsInDescription,
        },
        editions: editionAssets.map((ed) => ({
          edition: ed.edition,
          name: ed.name,
          imagePath: ed.imagePath,
          manifestPath: ed.manifestPath,
          imageHash: ed.imageHash,
          metadataHash: ed.metadataHash,
          width: ed.imageWidth,
          height: ed.imageHeight,
          bytes: ed.imageBytes.byteLength,
          attributes: ed.traitSelection,
        })),
        rarity: result.rarity,
      };

      assetPack = {
        summary,
        collectionManifest,
        collectionManifestBytes,
        collectionMetadataHash,
        collectionImageBytes,
        editions: editionAssets,
      };

      setStatus(
        `Generated ${editionAssets.length} editions with verified BLAKE3 image & manifest hashes.`,
        "ok",
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Collection generation failed.";
      errorBanner = {
        title: "Generation error",
        detail: msg,
      };
      setStatus(msg, "err");
    } finally {
      isGenerating = false;
      progressLabel = "";
    }
  }

  function handleExportZip(): void {
    if (!assetPack) return;
    try {
      const zipBytes = exportAssetPackZip(assetPack);
      const blob = new Blob([new Uint8Array(zipBytes)], { type: "application/zip" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `${slugify(assetPack.summary.collection.name)}-asset-pack.zip`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      setStatus(
        `Exported "${link.download}" (${assetPack.editions.length} editions).`,
        "ok",
      );
    } catch (err: unknown) {
      errorBanner = {
        title: "Export failed",
        detail: err instanceof Error ? err.message : "Could not export asset pack ZIP.",
      };
      setStatus("Asset pack export failed.", "err");
    }
  }

  async function handleImportZip(event: Event): Promise<void> {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    errorBanner = null;

    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const res = importAssetPackZip(bytes);
      if (!res.ok) {
        errorBanner = { title: "Asset pack ZIP rejected", detail: res.error };
        setStatus(res.error, "err");
        return;
      }
      assetPack = res.pack;
      includeTraitsInDescription = Boolean(res.pack.summary.collection.includeTraitsInDescription);
      setStatus(
        `Imported "${file.name}" (${res.pack.editions.length} validated editions). Ready for Launch.`,
        "ok",
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Invalid ZIP archive.";
      errorBanner = { title: "Import failed", detail: msg };
      setStatus(msg, "err");
    }
  }

  async function handleImportFolder(event: Event): Promise<void> {
    const input = event.currentTarget as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = "";
    if (files.length === 0) return;
    errorBanner = null;

    try {
      const entries: Array<{ relativePath: string; bytes: Uint8Array }> = [];
      for (const file of files) {
        const rawRel = file.webkitRelativePath || file.name;
        // Strip top-level selected folder prefix so images/1.png resolves cleanly.
        const slashIdx = rawRel.indexOf("/");
        const normalizedRel = slashIdx >= 0 ? rawRel.slice(slashIdx + 1) : rawRel;
        entries.push({
          relativePath: normalizedRel,
          bytes: new Uint8Array(await file.arrayBuffer()),
        });
      }
      const res = importAssetPackFiles(entries);
      if (!res.ok) {
        errorBanner = { title: "Asset folder rejected", detail: res.error };
        setStatus(res.error, "err");
        return;
      }
      assetPack = res.pack;
      setStatus(
        `Imported folder (${res.pack.editions.length} validated editions). Ready for Launch.`,
        "ok",
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Could not read selected folder.";
      errorBanner = { title: "Import failed", detail: msg };
      setStatus(msg, "err");
    }
  }

  function openInspector(edition: EditionAsset): void {
    inspectedEdition = edition;
    copiedField = null;
    inspectorDialog?.showModal();
  }

  function closeInspector(): void {
    inspectorDialog?.close();
  }

  async function copyText(label: string, value: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(value);
      copiedField = label;
      setTimeout(() => {
        if (copiedField === label) copiedField = null;
      }, 1500);
    } catch {
      setStatus("Clipboard copy unavailable in this browser context.", "warn");
    }
  }

  function getEditionImageSrc(ed: EditionAsset): string {
    if (ed.dataUrl) return ed.dataUrl;
    return `data:image/png;base64,${bytesToBase64(ed.imageBytes)}`;
  }

  function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    return `${(bytes / 1024).toFixed(1)} KB`;
  }

  function shortHash(hash: string): string {
    return hash.length > 14 ? `${hash.slice(0, 8)}…${hash.slice(-6)}` : hash;
  }
</script>

<div class="gen-root">
  <!-- Top Action Bar -->
  <div class="gen-topbar">
    <div class="gen-topbar-left">
      <button
        type="button"
        class="btn btn-primary"
        data-testid="gen-generate-btn"
        disabled={isGenerating}
        onclick={() => void handleGenerate()}
      >
        {isGenerating ? "Generating…" : "Generate Collection"}
      </button>
      <span class="pill pill-zk mono">
        v{PARANO1D_PROTOCOL_VERSION}
      </span>
      <span class="pill pill-sky mono" data-testid="gen-max-combos">
        Max combos: {maxCombinations === Number.MAX_SAFE_INTEGER
          ? "∞"
          : maxCombinations.toLocaleString("en-US")}
      </span>
      {#if progressLabel}
        <span class="progress-note">{progressLabel}</span>
      {/if}
    </div>

    <div class="gen-topbar-right">
      <button
        type="button"
        class="btn btn-ghost btn-sm"
        data-testid="gen-export-zip"
        disabled={!assetPack}
        onclick={handleExportZip}
      >
        Export Pack .zip
      </button>

      <input
        bind:this={importZipInput}
        type="file"
        accept=".zip,application/zip"
        class="visually-hidden"
        data-testid="gen-import-zip"
        onchange={(e) => void handleImportZip(e)}
      />
      <button
        type="button"
        class="btn btn-ghost btn-sm"
        onclick={() => importZipInput?.click()}
      >
        Import Pack .zip
      </button>

      <input
        bind:this={importFolderInput}
        type="file"
        multiple
        {...folderInputAttrs}
        class="visually-hidden"
        data-testid="gen-import-folder"
        onchange={(e) => void handleImportFolder(e)}
      />
      <button
        type="button"
        class="btn btn-ghost btn-sm"
        onclick={() => importFolderInput?.click()}
      >
        Import Folder
      </button>

      <button
        type="button"
        class="btn btn-secondary btn-sm"
        data-testid="gen-proceed-launch"
        disabled={!assetPack}
        onclick={onProceedToLaunch}
      >
        Proceed to Launch →
      </button>
    </div>
  </div>

  <!-- Status & Error Bars -->
  <div
    class={`gen-status tone-${statusTone}`}
    role="status"
    aria-live="polite"
    data-testid="gen-status"
  >
    <span class="status-dot" aria-hidden="true"></span>
    <span>{statusMessage}</span>
    {#if assetPack}
      <span class="gen-status-summary mono">
        {assetPack.editions.length} ready · v{assetPack.summary.protocolVersion}
      </span>
    {/if}
  </div>

  {#if errorBanner}
    <div class="gen-error" role="alert" data-testid="gen-error">
      <div class="gen-error-title">{errorBanner.title}</div>
      <p class="gen-error-detail">{errorBanner.detail}</p>
      {#if errorBanner.hint}
        <p class="gen-error-hint">{errorBanner.hint}</p>
      {/if}
    </div>
  {/if}

  <!-- Config + Rules Grid -->
  <div class="config-grid">
    <!-- Collection Config -->
    <section class="gen-card" aria-label="Collection metadata and generation settings">
      <div class="card-head">
        <h2 class="card-title">Collection Settings</h2>
        <span class="pill pill-yellow mono">{project.config.mode} · {project.config.canvasWidth}px</span>
      </div>

      <div class="field-grid">
        <label class="field">
          <span>Collection Name</span>
          <input
            type="text"
            class="field-input"
            bind:value={project.config.name}
            placeholder="Genesis Pylons"
            data-testid="gen-name"
          />
        </label>

        <label class="field">
          <span>Symbol (optional)</span>
          <input
            type="text"
            class="field-input mono"
            bind:value={project.config.symbol}
            placeholder="PYLN"
            data-testid="gen-symbol"
          />
          <span class="field-hint">
            Stored in sidecar summary only (Parano1d v2.1.0 forbids symbol on collection/NFT
            manifests).
          </span>
        </label>

        <label class="field field-wide">
          <span>Description (optional)</span>
          <textarea
            class="field-input field-textarea"
            rows="2"
            bind:value={project.config.description}
            placeholder="Collection summary embedded into canonical Parano1d manifests."
            data-testid="gen-description"
          ></textarea>
        </label>

        <label class="checkbox-field field-wide">
          <input
            type="checkbox"
            bind:checked={includeTraitsInDescription}
            data-testid="toggle-traits-in-description"
          />
          <span>
            Include plain-text trait summary in manifest description (capped ≤ {MAX_MANIFEST_DESC_CHARS.toLocaleString("en-US")} chars / {MAX_MANIFEST_BYTES.toLocaleString("en-US")} B)
          </span>
        </label>

        <label class="field field-wide">
          <span>Website HTTPS (optional)</span>
          <input
            type="url"
            class="field-input mono"
            bind:value={project.config.website}
            placeholder="https://example.com"
          />
          <span class="field-hint">
            HTTPS only, no embedded credentials (`user:pass@host`).
          </span>
        </label>

        <div class="field-wide media-spec-line">
          Collection cover ≤ <span class="mono">{MAX_PNG_DIMENSION_COLLECTION}×{MAX_PNG_DIMENSION_COLLECTION}</span> px · NFT PNG ≤ <span class="mono">{MAX_PNG_DIMENSION_NFT.toLocaleString("en-US")}×{MAX_PNG_DIMENSION_NFT.toLocaleString("en-US")}</span> px · ≤ <span class="mono">4 MiB</span> · Manifest ≤ <span class="mono">{MAX_MANIFEST_BYTES.toLocaleString("en-US")} B</span>
        </div>

        <label class="field">
          <span>Supply</span>
          <input
            type="number"
            class="field-input mono"
            min="1"
            max="10000"
            step="1"
            bind:value={project.config.supply}
            data-testid="gen-supply"
          />
        </label>

        <div class="field">
          <label for="gen-seed-input">Deterministic Seed</label>
          <div class="seed-row">
            <input
              id="gen-seed-input"
              type="text"
              class="field-input mono"
              bind:value={project.seed}
              data-testid="gen-seed"
            />
            <button
              type="button"
              class="btn btn-ghost btn-sm"
              onclick={randomizeSeed}
              title="Randomize seed"
            >
              Dice
            </button>
          </div>
        </div>
      </div>
    </section>

    <!-- Exclusion Rules -->
    <section class="gen-card" aria-label="Trait exclusion rules">
      <div class="card-head">
        <h2 class="card-title">Exclusion Rules</h2>
        <span class="pill mono">{project.exclusions.length} active</span>
      </div>

      <p class="card-note">
        Prevent incompatible trait pairs from appearing together in the same generated edition.
        Rules are checked symmetrically.
      </p>

      <div class="exclusion-builder">
        <select
          class="field-input"
          bind:value={exclusionSourceId}
          aria-label="First excluded trait"
          data-testid="gen-exclusion-a"
          disabled={categoriesWithVariants.length === 0}
        >
          {#each categoriesWithVariants as cat (cat.id)}
            <optgroup label={cat.name}>
              {#each cat.variants as variant (variant.id)}
                <option value={variant.id}>{cat.name}: {variant.name}</option>
              {/each}
            </optgroup>
          {/each}
        </select>

        <span class="cannot-pair mono">✕</span>

        <select
          class="field-input"
          bind:value={exclusionTargetId}
          aria-label="Second excluded trait"
          data-testid="gen-exclusion-b"
          disabled={categoriesWithVariants.length === 0}
        >
          {#each categoriesWithVariants as cat (cat.id)}
            <optgroup label={cat.name}>
              {#each cat.variants as variant (variant.id)}
                <option value={variant.id}>{cat.name}: {variant.name}</option>
              {/each}
            </optgroup>
          {/each}
        </select>

        <button
          type="button"
          class="btn btn-ghost btn-sm"
          data-testid="gen-add-exclusion-btn"
          disabled={categoriesWithVariants.length === 0}
          onclick={handleAddExclusion}
        >
          Add Rule
        </button>
      </div>

      <div class="exclusion-list" data-testid="gen-exclusion-list">
        {#if exclusionRows.length === 0}
          <p class="empty-hint">No exclusion rules configured.</p>
        {:else}
          {#each exclusionRows as row (row.rule.id)}
            <div class="exclusion-chip">
              <span class="exclusion-pair">
                <span>{row.srcLabel}</span>
                <span class="mono exclusion-sep">≠</span>
                <span>{row.tgtLabel}</span>
              </span>
              <button
                type="button"
                class="remove-btn"
                aria-label={`Remove exclusion ${row.srcLabel} and ${row.tgtLabel}`}
                onclick={() => handleRemoveExclusion(row.rule.id)}
              >
                ×
              </button>
            </div>
          {/each}
        {/if}
      </div>
    </section>
  </div>

  <!-- Per-Trait Rarity Weights -->
  <section class="gen-card" aria-label="Per-trait rarity weights">
    <div class="card-head">
      <h2 class="card-title">Trait Rarity Weights</h2>
      <span class="card-note-inline">Auto-normalized per category to 100%</span>
    </div>

    {#if weightRowsByCategory.length === 0}
      <p class="empty-hint">
        Draw or import trait layers in Stage 1 (Studio) to configure rarity weights — or import an
        existing asset pack ZIP/folder above to skip straight to Launch.
      </p>
    {:else}
      <div class="weights-grid">
        {#each weightRowsByCategory as group (group.category.id)}
          <div class="weight-group">
            <div class="weight-group-head">
              <span class="weight-cat-name">{group.category.name}</span>
              <button
                type="button"
                class={["pill mono req-pill-btn", { "pill-accent": group.category.required }]}
                aria-pressed={group.category.required}
                aria-label={`Toggle required for ${group.category.name}`}
                data-testid={`gen-category-required-${slugify(group.category.name)}`}
                title={group.category.required
                  ? "Required in every edition — click to make optional"
                  : "Optional (includes None at average weight) — click to make required"}
                onclick={() => toggleCategoryRequired(group.category)}
              >
                {group.category.required ? "required" : "optional"}
              </button>
            </div>
            {#each group.items as item (item.variant.id)}
              <div class="weight-row">
                <span class="weight-variant-name">{item.variant.name}</span>
                <input
                  type="number"
                  class="weight-input mono"
                  min="0"
                  step="1"
                  value={item.variant.weight}
                  aria-label={`Weight for ${group.category.name} ${item.variant.name}`}
                  data-weight-variant={item.variant.name}
                  oninput={(e) =>
                    updateVariantWeight(item.variant, (e.currentTarget as HTMLInputElement).value)}
                />
                <div class="weight-bar-wrap" aria-hidden="true">
                  <div class="weight-bar-fill" style:width={`${Math.min(100, item.pct)}%`}></div>
                </div>
                <span class="weight-pct mono">{item.pct.toFixed(1)}%</span>
              </div>
            {/each}
            {#if group.noneEntry}
              <div class="weight-row weight-row-none" data-weight-variant="None">
                <span class="weight-variant-name none-label">
                  None <span class="none-tag mono">auto</span>
                </span>
                <span
                  class="weight-auto mono"
                  title="Optional categories inject None at the average variant weight"
                >
                  {formatWeight(group.noneEntry.weight)}
                </span>
                <div class="weight-bar-wrap" aria-hidden="true">
                  <div
                    class="weight-bar-fill none-bar"
                    style:width={`${Math.min(100, group.noneEntry.pct)}%`}
                  ></div>
                </div>
                <span class="weight-pct mono">{group.noneEntry.pct.toFixed(1)}%</span>
              </div>
            {/if}
          </div>
        {/each}
      </div>
    {/if}
  </section>

  <!-- Preview Gallery -->
  {#if assetPack}
    <section class="gen-card" aria-label="Generated edition gallery">
      <div class="card-head">
        <div>
          <h2 class="card-title">Edition Preview Gallery</h2>
          <p class="card-note">
            Click any edition card to inspect its canonical Parano1d MediaManifest JSON and full
            BLAKE3 digests.
          </p>
        </div>
        <span class="pill pill-ok mono">{assetPack.editions.length} editions</span>
      </div>

      <div class="gallery-grid" data-testid="gen-gallery">
        {#each assetPack.editions as ed (ed.edition)}
          <button
            type="button"
            class="edition-card"
            data-testid="gen-edition-card"
            data-edition={ed.edition}
            onclick={() => openInspector(ed)}
          >
            <div class="edition-thumb">
              <img
                src={getEditionImageSrc(ed)}
                alt={ed.name}
                class={{ pixelated: assetPack.summary.collection.mode === "pixel" }}
                loading="lazy"
              />
              <span class="edition-num mono">#{ed.edition}</span>
            </div>
            <div class="edition-body">
              <span class="edition-name">{ed.name}</span>
              <div class="edition-traits">
                {#each Object.entries(ed.traitSelection) as [catName, varName] (catName)}
                  <span class="trait-tag" title={`${catName}: ${varName}`}>{varName}</span>
                {/each}
              </div>
              <div class="edition-meta mono">
                <span title={`imageHash: ${ed.imageHash}`}>img {shortHash(ed.imageHash)}</span>
                <span title={`metadataHash: ${ed.metadataHash}`}>
                  meta {shortHash(ed.metadataHash)}
                </span>
              </div>
              <div class="edition-sizes mono">
                <span>{formatBytes(ed.imageBytes.byteLength)}</span>
                <span>manifest {ed.manifestBytes.byteLength} B</span>
              </div>
            </div>
          </button>
        {/each}
      </div>
    </section>

    <!-- Rarity Distribution Table -->
    {#if rarityBreakdown.length > 0}
      <section class="gen-card" aria-label="Rarity distribution breakdown">
        <div class="card-head">
          <h2 class="card-title">Rarity Distribution</h2>
          <span class="pill mono">Target vs Actual</span>
        </div>

        <div class="table-wrap">
          <table class="rarity-table" data-testid="gen-rarity-table">
            <thead>
              <tr>
                <th>Category</th>
                <th>Variant</th>
                <th class="num">Weight</th>
                <th class="num">Target %</th>
                <th class="num">Count</th>
                <th class="num">Actual %</th>
              </tr>
            </thead>
            <tbody>
              {#each rarityBreakdown as cat (cat.categoryId)}
                {#each cat.variants as v (v.variantId)}
                  <tr class={{ "rarity-none-row": Boolean(v.isNone || v.variantId.startsWith("__none__:")) }}>
                    <td>{cat.categoryName}</td>
                    <td>
                      {#if v.isNone || v.variantId.startsWith("__none__:")}
                        <span class="none-label">None <span class="none-tag mono">auto</span></span>
                      {:else}
                        {v.variantName}
                      {/if}
                    </td>
                    <td class="num mono">{formatWeight(v.weight)}</td>
                    <td class="num mono">{v.targetPct.toFixed(1)}%</td>
                    <td class="num mono">{v.count}</td>
                    <td class="num mono">{v.actualPct.toFixed(1)}%</td>
                  </tr>
                {/each}
              {/each}
            </tbody>
          </table>
        </div>
      </section>
    {/if}
  {/if}
</div>

<!-- Native modal dialog for canonical manifest inspection -->
<dialog
  bind:this={inspectorDialog}
  class="manifest-dialog"
  aria-labelledby="manifest-dialog-title"
  onclose={() => {
    if (inspectorDialog) inspectorDialog.returnValue = "";
  }}
>
  {#if inspectedEdition}
    <div class="dialog-shell">
      <div class="dialog-head">
        <div>
          <h1 id="manifest-dialog-title" class="dialog-title">
            {inspectedEdition.name} · Canonical Manifest
          </h1>
          <p class="dialog-sub mono">
            {inspectedEdition.manifestBytes.byteLength.toLocaleString("en-US")} / {MAX_MANIFEST_BYTES.toLocaleString("en-US")} B
            · {inspectedEdition.imageWidth} × {inspectedEdition.imageHeight} px
          </p>
        </div>
        <form method="dialog">
          <button type="submit" class="btn btn-ghost btn-sm">Close</button>
        </form>
      </div>

      <div class="dialog-body">
        <div class="dialog-preview">
          <img
            src={getEditionImageSrc(inspectedEdition)}
            alt={inspectedEdition.name}
            class={{ pixelated: assetPack?.summary.collection.mode === "pixel" }}
          />
        </div>

        <div class="dialog-details">
          <div class="hash-row">
            <span class="hash-label">image_hash (BLAKE3)</span>
            <code class="hash-val mono">{inspectedEdition.imageHash}</code>
            <button
              type="button"
              class="btn btn-ghost btn-sm"
              onclick={() => void copyText("image", inspectedEdition!.imageHash)}
            >
              {copiedField === "image" ? "Copied" : "Copy"}
            </button>
          </div>

          <div class="hash-row">
            <span class="hash-label">metadata_hash (BLAKE3)</span>
            <code class="hash-val mono">{inspectedEdition.metadataHash}</code>
            <button
              type="button"
              class="btn btn-ghost btn-sm"
              onclick={() => void copyText("meta", inspectedEdition!.metadataHash)}
            >
              {copiedField === "meta" ? "Copied" : "Copy"}
            </button>
          </div>

          <div class="manifest-json-wrap">
            <div class="manifest-json-head">
              <span>Canonical JSON (trailing \n included in hash)</span>
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                onclick={() => void copyText("json", inspectedManifestText)}
              >
                {copiedField === "json" ? "Copied" : "Copy JSON"}
              </button>
            </div>
            <pre class="manifest-pre mono">{inspectedManifestText}</pre>
          </div>
        </div>
      </div>
    </div>
  {/if}
</dialog>

<style>
  .gen-root {
    display: flex;
    flex-direction: column;
    gap: 1rem;
    min-width: 0;
    max-width: 100%;
    font-family: var(--font-sans, "Plus Jakarta Sans", "Nunito", ui-rounded, system-ui, sans-serif);
    color: #18181b;
  }

  .mono {
    font-family: var(--font-mono, "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace);
  }

  .visually-hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    white-space: nowrap;
    border: 0;
  }

  /* Local button & pill styling matching Sunny Pixel Studio */
  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.4rem;
    min-height: 2.35rem;
    padding: 0 1rem;
    border-radius: 10px;
    border: 2px solid #18181b;
    font-family: var(--font-sans, "Plus Jakarta Sans", "Nunito", ui-rounded, system-ui, sans-serif);
    font-size: 0.86rem;
    font-weight: 700;
    line-height: 1;
    cursor: pointer;
    text-decoration: none;
    white-space: nowrap;
    transition: transform 110ms ease, box-shadow 110ms ease, background-color 110ms ease;
    box-shadow: 3px 3px 0 #18181b;
  }

  .btn:hover:not(:disabled) {
    transform: translate(-1px, -1px);
    box-shadow: 4px 4px 0 #18181b;
  }

  .btn:active:not(:disabled) {
    transform: translate(2px, 2px);
    box-shadow: 1px 1px 0 #18181b;
  }

  .btn:focus-visible {
    outline: 3px solid #0284c7;
    outline-offset: 2px;
  }

  .btn:disabled {
    opacity: 0.52;
    cursor: not-allowed;
    box-shadow: none;
    transform: none;
  }

  .btn-primary {
    background: #ff5a5f;
    color: #ffffff;
  }

  .btn-primary:hover:not(:disabled) {
    background: #e6484d;
    color: #ffffff;
  }

  .btn-secondary {
    background: #38bdf8;
    color: #18181b;
  }

  .btn-secondary:hover:not(:disabled) {
    background: #0284c7;
    color: #ffffff;
  }

  .btn-ghost {
    background: #ffffff;
    color: #18181b;
  }

  .btn-ghost:hover:not(:disabled) {
    background: #fff8e7;
    color: #18181b;
  }

  .btn-sm {
    min-height: 2rem;
    padding: 0 0.72rem;
    font-size: 0.8rem;
    box-shadow: 2px 2px 0 #18181b;
  }

  .btn-sm:hover:not(:disabled) {
    box-shadow: 3px 3px 0 #18181b;
  }

  .pill {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    padding: 0.22rem 0.58rem;
    border-radius: 999px;
    border: 2px solid #18181b;
    background: #fff8e7;
    color: #18181b;
    font-size: 0.73rem;
    font-weight: 700;
    line-height: 1.2;
    white-space: nowrap;
  }

  .pill-accent {
    background: #facc15;
    color: #18181b;
  }

  .pill-yellow {
    background: #facc15;
    color: #18181b;
  }

  .pill-sky {
    background: #e0f2fe;
    color: #0369a1;
    border-color: #0284c7;
  }

  .pill-zk {
    background: #b026ff;
    color: #ffffff;
    border-color: #18181b;
  }

  .pill-ok {
    background: #dcfce7;
    color: #14532d;
    border-color: #15803d;
  }

  .gen-topbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    flex-wrap: wrap;
    padding: 0.82rem 1rem;
    background: #fff8e7;
    border: 2px solid #18181b;
    border-radius: 14px;
    box-shadow: 3px 3px 0 #18181b;
    min-width: 0;
  }

  .gen-topbar-left,
  .gen-topbar-right {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    flex-wrap: wrap;
    min-width: 0;
  }

  .progress-note {
    font-size: 0.8rem;
    font-weight: 600;
    color: #0369a1;
  }

  .gen-status {
    display: flex;
    align-items: center;
    gap: 0.55rem;
    padding: 0.58rem 0.9rem;
    border-radius: 10px;
    border: 2px solid #18181b;
    background: #ffffff;
    font-size: 0.84rem;
    font-weight: 600;
    color: #52525b;
    flex-wrap: wrap;
    min-width: 0;
  }

  .status-dot {
    width: 9px;
    height: 9px;
    border-radius: 999px;
    border: 1.5px solid #18181b;
    background: #38bdf8;
    flex: none;
  }

  .gen-status.tone-ok {
    background: #dcfce7;
    border-color: #15803d;
    color: #14532d;
  }

  .gen-status.tone-ok .status-dot {
    background: #22c55e;
  }

  .gen-status.tone-warn {
    background: #fef9c3;
    border-color: #ca8a04;
    color: #713f12;
  }

  .gen-status.tone-warn .status-dot {
    background: #facc15;
  }

  .gen-status.tone-err {
    background: #fee2e2;
    border-color: #dc2626;
    color: #991b1b;
  }

  .gen-status.tone-err .status-dot {
    background: #ef4444;
  }

  .gen-status-summary {
    margin-left: auto;
    font-size: 0.76rem;
    font-weight: 700;
    color: #18181b;
  }

  .gen-error {
    background: #fee2e2;
    border: 2px solid #dc2626;
    border-radius: 14px;
    padding: 0.9rem 1.05rem;
    box-shadow: 3px 3px 0 #18181b;
  }

  .gen-error-title {
    font-size: 0.92rem;
    font-weight: 800;
    color: #7f1d1d;
  }

  .gen-error-detail {
    margin: 0.25rem 0 0;
    font-size: 0.85rem;
    color: #991b1b;
  }

  .gen-error-hint {
    margin: 0.35rem 0 0;
    font-size: 0.8rem;
    color: #52525b;
  }

  .config-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 1rem;
    min-width: 0;
  }

  .gen-card {
    background: #ffffff;
    border: 2px solid #18181b;
    border-radius: 16px;
    padding: 1.15rem 1.2rem;
    box-shadow: 3px 3px 0 #18181b;
    display: flex;
    flex-direction: column;
    gap: 0.88rem;
    min-width: 0;
  }

  .card-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 0.75rem;
    flex-wrap: wrap;
  }

  .card-title {
    margin: 0;
    font-size: 1.05rem;
    font-weight: 800;
    letter-spacing: -0.02em;
    color: #18181b;
  }

  .card-note,
  .card-note-inline,
  .empty-hint {
    margin: 0;
    font-size: 0.83rem;
    color: #52525b;
    line-height: 1.48;
  }

  .field-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0.75rem;
    min-width: 0;
  }

  .field {
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
    font-size: 0.8rem;
    font-weight: 700;
    color: #18181b;
    min-width: 0;
  }

  .field-hint {
    font-size: 0.73rem;
    font-weight: 500;
    line-height: 1.38;
    color: #52525b;
  }

  .checkbox-field {
    display: flex;
    align-items: flex-start;
    gap: 0.5rem;
    font-size: 0.81rem;
    font-weight: 600;
    line-height: 1.42;
    color: #18181b;
    cursor: pointer;
  }

  .checkbox-field input[type="checkbox"] {
    margin-top: 0.16rem;
    width: 1rem;
    height: 1rem;
    accent-color: #ff5a5f;
    flex: none;
  }

  .media-spec-line {
    font-size: 0.74rem;
    font-weight: 600;
    color: #52525b;
    padding: 0.44rem 0.68rem;
    border-radius: 10px;
    background: #fff8e7;
    border: 2px solid #e4e4e7;
    overflow-wrap: anywhere;
  }

  .field-wide {
    grid-column: 1 / -1;
  }

  .field-input {
    width: 100%;
    min-width: 0;
    min-height: 2.28rem;
    padding: 0.4rem 0.68rem;
    border-radius: 10px;
    border: 2px solid #18181b;
    background: #fffdf7;
    color: #18181b;
    font-family: var(--font-sans, "Plus Jakarta Sans", "Nunito", ui-rounded, system-ui, sans-serif);
    font-size: 0.85rem;
    font-weight: 600;
    transition: border-color 110ms ease, box-shadow 110ms ease;
  }

  .field-input.mono {
    font-family: var(--font-mono, "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace);
  }

  .field-input::placeholder {
    color: #71717a;
    font-weight: 500;
  }

  .field-input:focus {
    outline: none;
    border-color: #0284c7;
    box-shadow: 0 0 0 3px rgba(56, 189, 248, 0.35);
    background: #ffffff;
  }

  .field-textarea {
    resize: vertical;
    min-height: 3.8rem;
  }

  .seed-row {
    display: flex;
    gap: 0.45rem;
    min-width: 0;
  }

  .exclusion-builder {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr) auto;
    align-items: center;
    gap: 0.45rem;
    min-width: 0;
  }

  .cannot-pair {
    color: #ff5a5f;
    font-size: 0.9rem;
    font-weight: 800;
  }

  .exclusion-list {
    display: flex;
    flex-direction: column;
    gap: 0.45rem;
  }

  .exclusion-chip {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    padding: 0.46rem 0.7rem;
    border-radius: 10px;
    background: #fff8e7;
    border: 2px solid #18181b;
    font-size: 0.81rem;
    font-weight: 600;
    color: #18181b;
  }

  .exclusion-pair {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    flex-wrap: wrap;
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .exclusion-sep {
    color: #e6484d;
    font-weight: 800;
  }

  .remove-btn {
    border: 2px solid transparent;
    background: transparent;
    color: #52525b;
    cursor: pointer;
    width: 1.6rem;
    height: 1.6rem;
    border-radius: 6px;
    font-weight: 800;
    font-size: 1rem;
    line-height: 1;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
  }

  .remove-btn:hover {
    color: #991b1b;
    background: #fee2e2;
    border-color: #dc2626;
  }

  .weights-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 260px), 1fr));
    gap: 0.85rem;
    min-width: 0;
  }

  .weight-group {
    background: #fffdf7;
    border: 2px solid #18181b;
    border-radius: 12px;
    padding: 0.82rem;
    display: flex;
    flex-direction: column;
    gap: 0.48rem;
    min-width: 0;
  }

  .weight-group-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 0.5rem;
    padding-bottom: 0.42rem;
    border-bottom: 2px solid #e4e4e7;
  }

  .weight-cat-name {
    font-size: 0.9rem;
    font-weight: 800;
    color: #18181b;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .req-pill-btn {
    cursor: pointer;
    transition: transform 100ms ease, background-color 110ms ease;
  }

  .req-pill-btn:hover {
    transform: translateY(-1px);
    background: #e0f2fe;
  }

  .req-pill-btn.pill-accent:hover {
    background: #fde047;
  }

  .weight-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 4.1rem minmax(52px, 0.9fr) 3.6rem;
    align-items: center;
    gap: 0.42rem;
    font-size: 0.81rem;
    min-width: 0;
  }

  .weight-row-none {
    padding-top: 0.3rem;
    border-top: 1.5px dashed #a1a1aa;
  }

  .weight-variant-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: #18181b;
    font-weight: 600;
  }

  .none-label {
    color: #52525b;
    font-style: italic;
  }

  .none-tag {
    display: inline-block;
    margin-left: 0.25rem;
    padding: 0 0.3rem;
    border-radius: 4px;
    border: 1.5px solid #18181b;
    background: #fff8e7;
    font-size: 0.62rem;
    font-weight: 700;
    font-style: normal;
    color: #18181b;
    vertical-align: middle;
  }

  .weight-auto {
    text-align: right;
    padding-right: 0.4rem;
    font-size: 0.76rem;
    font-weight: 700;
    color: #52525b;
  }

  .weight-input {
    width: 100%;
    min-width: 0;
    padding: 0.24rem 0.38rem;
    border-radius: 6px;
    border: 2px solid #18181b;
    background: #ffffff;
    color: #18181b;
    font-size: 0.79rem;
    font-weight: 700;
    text-align: right;
  }

  .weight-input:focus {
    outline: none;
    border-color: #0284c7;
  }

  .weight-bar-wrap {
    height: 10px;
    border-radius: 999px;
    background: #fff8e7;
    overflow: hidden;
    border: 1.5px solid #18181b;
  }

  .weight-bar-fill {
    height: 100%;
    background: #38bdf8;
    border-radius: 999px;
  }

  .weight-bar-fill.none-bar {
    background: #a1a1aa;
  }

  .rarity-none-row td {
    color: #52525b;
  }

  .weight-pct {
    text-align: right;
    font-size: 0.75rem;
    font-weight: 700;
    color: #52525b;
  }

  .gallery-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 205px), 1fr));
    gap: 0.9rem;
    min-width: 0;
  }

  .edition-card {
    display: flex;
    flex-direction: column;
    text-align: left;
    padding: 0;
    border-radius: 14px;
    border: 2px solid #18181b;
    background: #fffdf7;
    box-shadow: 3px 3px 0 #18181b;
    overflow: hidden;
    cursor: pointer;
    transition: transform 120ms ease, box-shadow 120ms ease;
    min-width: 0;
  }

  .edition-card:hover {
    transform: translate(-2px, -2px);
    box-shadow: 5px 5px 0 #18181b;
  }

  .edition-card:focus-visible {
    outline: 3px solid #0284c7;
    outline-offset: 2px;
  }

  .edition-thumb {
    position: relative;
    aspect-ratio: 1 / 1;
    background: #fff8e7;
    border-bottom: 2px solid #18181b;
    overflow: hidden;
  }

  .edition-thumb img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }

  .edition-num {
    position: absolute;
    top: 0.5rem;
    left: 0.5rem;
    padding: 0.16rem 0.48rem;
    border-radius: 6px;
    background: #facc15;
    border: 2px solid #18181b;
    font-size: 0.72rem;
    font-weight: 800;
    color: #18181b;
    box-shadow: 2px 2px 0 #18181b;
  }

  .edition-body {
    padding: 0.72rem 0.78rem;
    display: flex;
    flex-direction: column;
    gap: 0.42rem;
    min-width: 0;
  }

  .edition-name {
    font-size: 0.89rem;
    font-weight: 800;
    color: #18181b;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .edition-traits {
    display: flex;
    flex-wrap: wrap;
    gap: 0.28rem;
  }

  .trait-tag {
    padding: 0.12rem 0.42rem;
    border-radius: 6px;
    background: #ffffff;
    border: 1.5px solid #18181b;
    font-size: 0.7rem;
    font-weight: 600;
    color: #18181b;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .edition-meta {
    display: flex;
    flex-direction: column;
    gap: 0.16rem;
    font-size: 0.69rem;
    color: #52525b;
  }

  .edition-meta span {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .edition-sizes {
    display: flex;
    justify-content: space-between;
    gap: 0.4rem;
    font-size: 0.69rem;
    font-weight: 700;
    color: #52525b;
  }

  .table-wrap {
    overflow-x: auto;
    max-width: 100%;
    border: 2px solid #18181b;
    border-radius: 12px;
    background: #fffdf7;
  }

  .rarity-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.82rem;
  }

  .rarity-table th,
  .rarity-table td {
    padding: 0.52rem 0.72rem;
    border-bottom: 1.5px solid #e4e4e7;
    text-align: left;
    color: #18181b;
  }

  .rarity-table tbody tr:last-child td {
    border-bottom: 0;
  }

  .rarity-table th {
    font-size: 0.72rem;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: #52525b;
    background: #fff8e7;
    border-bottom: 2px solid #18181b;
    font-weight: 800;
  }

  .rarity-table .num {
    text-align: right;
  }

  .pixelated {
    image-rendering: pixelated;
    image-rendering: crisp-edges;
  }

  /* Native modal dialog */
  .manifest-dialog {
    width: min(820px, calc(100vw - 1.5rem));
    max-height: calc(100svh - 2rem);
    padding: 0;
    border-radius: 18px;
    border: 2px solid #18181b;
    background: #fffdf7;
    color: #18181b;
    box-shadow: 6px 6px 0 #18181b;
    overflow: auto;
  }

  .manifest-dialog:modal {
    overscroll-behavior: contain;
  }

  .manifest-dialog::backdrop {
    background: rgba(24, 24, 27, 0.55);
    overflow: hidden;
    overscroll-behavior: contain;
  }

  .dialog-shell {
    display: flex;
    flex-direction: column;
    gap: 1rem;
    padding: 1.2rem;
  }

  .dialog-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 0.75rem;
    padding-bottom: 0.78rem;
    border-bottom: 2px solid #18181b;
  }

  .dialog-title {
    margin: 0;
    font-size: 1.08rem;
    font-weight: 800;
    color: #18181b;
  }

  .dialog-sub {
    margin: 0.2rem 0 0;
    font-size: 0.77rem;
    font-weight: 600;
    color: #52525b;
  }

  .dialog-body {
    display: grid;
    grid-template-columns: 220px minmax(0, 1fr);
    gap: 1rem;
    align-items: start;
  }

  .dialog-preview {
    border-radius: 12px;
    border: 2px solid #18181b;
    overflow: hidden;
    background: #fff8e7;
    aspect-ratio: 1 / 1;
    box-shadow: 3px 3px 0 #18181b;
  }

  .dialog-preview img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }

  .dialog-details {
    display: flex;
    flex-direction: column;
    gap: 0.7rem;
    min-width: 0;
  }

  .hash-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 0.25rem 0.5rem;
    align-items: center;
    padding: 0.55rem 0.72rem;
    border-radius: 10px;
    background: #ffffff;
    border: 2px solid #18181b;
  }

  .hash-label {
    grid-column: 1 / -1;
    font-size: 0.7rem;
    font-weight: 800;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: #52525b;
  }

  .hash-val {
    font-size: 0.75rem;
    font-weight: 600;
    color: #0369a1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .manifest-json-wrap {
    display: flex;
    flex-direction: column;
    gap: 0.38rem;
  }

  .manifest-json-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    font-size: 0.77rem;
    font-weight: 700;
    color: #52525b;
    flex-wrap: wrap;
  }

  .manifest-pre {
    margin: 0;
    padding: 0.8rem;
    border-radius: 10px;
    border: 2px solid #18181b;
    background: #ffffff;
    font-size: 0.75rem;
    line-height: 1.5;
    overflow: auto;
    max-height: 240px;
    color: #18181b;
  }

  @media (max-width: 900px) {
    .config-grid,
    .dialog-body {
      grid-template-columns: 1fr;
    }

    .exclusion-builder {
      grid-template-columns: 1fr;
    }

    .cannot-pair {
      display: none;
    }

    .gen-status-summary {
      margin-left: 0;
    }
  }

  @media (max-width: 640px) {
    .gen-card {
      padding: 0.95rem;
    }

    .gen-topbar {
      padding: 0.75rem;
    }

    .field-grid {
      grid-template-columns: 1fr;
    }

    .weight-row {
      grid-template-columns: minmax(0, 1fr) 3.4rem minmax(32px, 0.7fr) 3.2rem;
      gap: 0.35rem;
    }

    .seed-row {
      flex-wrap: wrap;
    }

    .seed-row .field-input {
      flex: 1 1 160px;
    }
  }
</style>
