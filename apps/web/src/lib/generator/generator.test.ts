import {
  MAX_MANIFEST_BYTES,
  PARANO1D_PROTOCOL_VERSION,
  serializeCanonicalManifest,
  validateCanonicalManifestBytes,
  type CollectionConfig,
  type ExclusionRule,
  type GeneratedEdition,
  type TraitCategory,
} from "@pylon-launchpad/shared";
import { strToU8, zipSync } from "fflate";
import {
  checkedMetadataManifest,
  hashMetadataManifest,
  init,
} from "parano1d-prover-wasm";
import { beforeAll, describe, expect, it } from "vitest";
import {
  buildCanonicalCollectionManifest,
  buildCanonicalNftManifest,
  computeFitDimensions,
  computeMediaAssetsDirect,
  computeRarityBreakdown,
  createSeededRng,
  estimateMaxCombinations,
  exportAssetPackZip,
  formatEditionDescriptionWithTraits,
  generateCollectionEditions,
  hashSeedToUint32,
  importAssetPackFiles,
  importAssetPackZip,
  isSelectionExcluded,
  normalizeCategoryWeights,
  pickWeightedIndex,
  type GeneratedAssetPack,
} from "./index.js";

function makeMinimalPng(width: number, height: number, marker: number = 0): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13, false);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  bytes[24] = 8;
  bytes[25] = 6;
  bytes[29] = marker;
  return bytes;
}

function makeTestCategories(): TraitCategory[] {
  return [
    {
      id: "cat-bg",
      name: "Background",
      zIndex: 0,
      required: true,
      variants: [
        { id: "bg-common", categoryId: "cat-bg", name: "Obsidian", weight: 80, dataUrl: "", width: 64, height: 64 },
        { id: "bg-rare", categoryId: "cat-bg", name: "Amber", weight: 20, dataUrl: "", width: 64, height: 64 },
      ],
    },
    {
      id: "cat-body",
      name: "Body",
      zIndex: 1,
      required: true,
      variants: [
        { id: "body-a", categoryId: "cat-body", name: "Mecha", weight: 50, dataUrl: "", width: 64, height: 64 },
        { id: "body-b", categoryId: "cat-body", name: "Cyber", weight: 50, dataUrl: "", width: 64, height: 64 },
      ],
    },
    {
      id: "cat-eyes",
      name: "Eyes",
      zIndex: 2,
      required: true,
      variants: [
        { id: "eye-1", categoryId: "cat-eyes", name: "Laser", weight: 10, dataUrl: "", width: 64, height: 64 },
        { id: "eye-2", categoryId: "cat-eyes", name: "Visor", weight: 10, dataUrl: "", width: 64, height: 64 },
        { id: "eye-3", categoryId: "cat-eyes", name: "Blank", weight: 10, dataUrl: "", width: 64, height: 64 },
      ],
    },
  ];
}

const BASE_CONFIG: CollectionConfig = {
  name: "Pylon Bots",
  symbol: "PBOT",
  description: "Test collection",
  website: "https://example.com",
  supply: 8,
  canvasWidth: 64,
  canvasHeight: 64,
  mode: "pixel",
};

describe("prng & weighting", () => {
  it("hashes seeds deterministically and produces repeatable sequences", () => {
    expect(hashSeedToUint32("seed-alpha")).toBe(hashSeedToUint32("seed-alpha"));
    expect(hashSeedToUint32("seed-alpha")).not.toBe(hashSeedToUint32("seed-beta"));

    const r1 = createSeededRng("same-seed");
    const r2 = createSeededRng("same-seed");
    const s1 = Array.from({ length: 10 }, () => r1());
    const s2 = Array.from({ length: 10 }, () => r2());
    expect(s1).toEqual(s2);
    expect(s1.every((v) => v >= 0 && v < 1)).toBe(true);
  });

  it("normalizes category weights and respects heavy rarity distribution", () => {
    const categories = makeTestCategories();
    const norm = normalizeCategoryWeights(categories[0]!);
    expect(norm[0]!.pct).toBeCloseTo(80);
    expect(norm[1]!.pct).toBeCloseTo(20);

    // Zero weights fall back evenly
    const zeroCat: TraitCategory = {
      ...categories[1]!,
      variants: categories[1]!.variants.map((v) => ({ ...v, weight: 0 })),
    };
    const zeroNorm = normalizeCategoryWeights(zeroCat);
    expect(zeroNorm[0]!.pct).toBeCloseTo(50);
    expect(zeroNorm[1]!.pct).toBeCloseTo(50);

    const rng = createSeededRng("dist-check");
    const heavyCount = Array.from({ length: 400 }).reduce<number>(
      (acc) => acc + (pickWeightedIndex([90, 10], rng) === 0 ? 1 : 0),
      0,
    );
    expect(heavyCount).toBeGreaterThan(320);
  });

  it("includes None at average weight with true target percentages for optional categories", () => {
    const optionalCat: TraitCategory = {
      id: "cat-mask",
      name: "Mask & Suit",
      zIndex: 1,
      required: false,
      variants: [
        { id: "m-red", categoryId: "cat-mask", name: "Classic Red", weight: 10, dataUrl: "", width: 32, height: 32 },
        { id: "m-blk", categoryId: "cat-mask", name: "Symbiote Black", weight: 3, dataUrl: "", width: 32, height: 32 },
      ],
    };

    const norm = normalizeCategoryWeights(optionalCat);
    expect(norm.length).toBe(3);
    expect(norm[0]!.pct).toBeCloseTo((10 / 19.5) * 100, 4);
    expect(norm[1]!.pct).toBeCloseTo((3 / 19.5) * 100, 4);
    expect(norm[2]!).toMatchObject({
      variantId: "__none__:cat-mask",
      name: "None",
      weight: 6.5,
      isNone: true,
    });
    expect(norm[2]!.pct).toBeCloseTo((6.5 / 19.5) * 100, 4);
    expect(norm.reduce((sum, item) => sum + item.pct, 0)).toBeCloseTo(100, 6);

    // Zero weights on an optional category still give equal 1/(N+1) share including None
    const zeroOptional: TraitCategory = {
      ...optionalCat,
      variants: optionalCat.variants.map((v) => ({ ...v, weight: 0 })),
    };
    const zeroNorm = normalizeCategoryWeights(zeroOptional);
    expect(zeroNorm.length).toBe(3);
    for (const item of zeroNorm) {
      expect(item.pct).toBeCloseTo(100 / 3, 4);
    }

    // Combo count updates immediately when toggling required <-> optional
    expect(estimateMaxCombinations([optionalCat])).toBe(3);
    expect(estimateMaxCombinations([{ ...optionalCat, required: true }])).toBe(2);

    // Rarity breakdown tracks None count separately without colliding with a variant named "None"
    const editions: GeneratedEdition[] = [
      {
        edition: 1,
        name: "Hero #1",
        traitSelection: { "Mask & Suit": "Classic Red" },
        dna: "cat-mask=m-red",
        imagePath: "images/1.png",
        manifestPath: "manifests/1.json",
      },
      {
        edition: 2,
        name: "Hero #2",
        traitSelection: {},
        dna: "cat-mask=none",
        imagePath: "images/2.png",
        manifestPath: "manifests/2.json",
      },
    ];
    const breakdown = computeRarityBreakdown([optionalCat], editions);
    const noneStat = breakdown[0]!.variants.find((v) => v.isNone);
    expect(noneStat).toBeDefined();
    expect(noneStat!.count).toBe(1);
    expect(noneStat!.actualPct).toBeCloseTo(50, 4);
    expect(noneStat!.targetPct).toBeCloseTo(100 / 3, 4);
  });
});

describe("collection generation engine", () => {
  it("generates deterministically for identical seed and diverges for different seed", () => {
    const categories = makeTestCategories();
    const a = generateCollectionEditions({
      config: BASE_CONFIG,
      categories,
      exclusions: [],
      seed: "alpha-1",
    });
    const b = generateCollectionEditions({
      config: BASE_CONFIG,
      categories,
      exclusions: [],
      seed: "alpha-1",
    });
    const c = generateCollectionEditions({
      config: BASE_CONFIG,
      categories,
      exclusions: [],
      seed: "beta-2",
    });

    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(c.ok).toBe(true);
    if (a.ok && b.ok && c.ok) {
      expect(a.editions.map((e) => e.dna)).toEqual(b.editions.map((e) => e.dna));
      expect(a.editions.map((e) => e.dna)).not.toEqual(c.editions.map((e) => e.dna));
      expect(a.editions[0]!.imagePath).toBe("images/1.png");
      expect(a.editions[0]!.manifestPath).toBe("manifests/1.json");
      expect(a.maxPossibleHint).toBe(12); // 2 * 2 * 3
    }
  });

  it("enforces exclusion rules symmetrically with zero violations", () => {
    const categories = makeTestCategories();
    const exclusions: ExclusionRule[] = [
      { id: "ex-1", sourceVariantId: "bg-rare", targetVariantId: "body-a" },
    ];
    expect(isSelectionExcluded(["body-a", "bg-rare"], exclusions)).toBe(true);
    expect(isSelectionExcluded(["bg-rare", "body-a"], exclusions)).toBe(true);
    expect(isSelectionExcluded(["bg-common", "body-a"], exclusions)).toBe(false);

    const res = generateCollectionEditions({
      config: { ...BASE_CONFIG, supply: 9 },
      categories,
      exclusions,
      seed: "excl-test",
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      for (const ed of res.editions) {
        const isViolation =
          ed.traitSelection.Background === "Amber" && ed.traitSelection.Body === "Mecha";
        expect(isViolation).toBe(false);
      }
      const rarity = computeRarityBreakdown(categories, res.editions);
      expect(rarity.length).toBe(3);
    }
  });

  it("detects no traits, insufficient unique combos, and exclusion exhaustion cleanly", () => {
    const empty = generateCollectionEditions({
      config: BASE_CONFIG,
      categories: [],
      exclusions: [],
      seed: "empty",
    });
    expect(empty.ok).toBe(false);
    if (!empty.ok) {
      expect(empty.reason).toBe("no_traits");
    }

    const categories = makeTestCategories().slice(0, 2); // 2x2 = 4 max
    expect(estimateMaxCombinations(categories)).toBe(4);

    const tooMany = generateCollectionEditions({
      config: { ...BASE_CONFIG, supply: 5 },
      categories,
      exclusions: [],
      seed: "over",
    });
    expect(tooMany.ok).toBe(false);
    if (!tooMany.ok) {
      expect(tooMany.reason).toBe("insufficient_unique");
    }

    // Exclude ALL 4 pairings -> exhausted_by_exclusions
    const blockAll: ExclusionRule[] = [
      { id: "1", sourceVariantId: "bg-common", targetVariantId: "body-a" },
      { id: "2", sourceVariantId: "bg-common", targetVariantId: "body-b" },
      { id: "3", sourceVariantId: "bg-rare", targetVariantId: "body-a" },
      { id: "4", sourceVariantId: "bg-rare", targetVariantId: "body-b" },
    ];
    const exhausted = generateCollectionEditions({
      config: { ...BASE_CONFIG, supply: 1 },
      categories,
      exclusions: blockAll,
      seed: "blocked",
      maxAttemptsPerEdition: 25,
    });
    expect(exhausted.ok).toBe(false);
    if (!exhausted.ok) {
      expect(exhausted.reason).toBe("exhausted_by_exclusions");
    }
  });
});

describe("parano1d-prover-wasm BLAKE3 parity & asset pack round-trip", () => {
  beforeAll(async () => {
    await init();
  });

  it("matches parano1d-prover-wasm checkedMetadataManifest and hashMetadataManifest byte-for-byte", () => {
    const png1 = makeMinimalPng(64, 64, 1);
    const result = computeMediaAssetsDirect({
      pngBytes: png1,
      width: 64,
      height: 64,
      kind: "nft",
      name: "Pylon Bots #1",
      description: "First bot",
      website: "https://example.com",
    });

    const wasmChecked = checkedMetadataManifest(result.manifest);
    const wasmHash = hashMetadataManifest(result.manifest);
    expect(result.metadataHash).toBe(wasmChecked.metadata_hash);
    expect(result.metadataHash).toBe(wasmHash);
    expect(result.image.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(result.metadataHash).toMatch(/^[0-9a-f]{64}$/);

    // Verify canonical trailing newline + byte parity with manifest_hex
    const serialized = serializeCanonicalManifest(result.manifest);
    expect(serialized.endsWith("\n")).toBe(true);
    const ourHex = Array.from(result.manifestBytes)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    expect(ourHex).toBe(wasmChecked.manifest_hex);
    expect(validateCanonicalManifestBytes(result.manifestBytes).ok).toBe(true);

    // Collection cover <= 512x512 and NFT <= 2048x2048 constraints
    expect(computeFitDimensions(2048, 1024, 512)).toEqual({ width: 512, height: 256 });
    expect(computeFitDimensions(512, 512, 512)).toEqual({ width: 512, height: 512 });

    expect(() =>
      computeMediaAssetsDirect({
        pngBytes: makeMinimalPng(513, 512),
        width: 513,
        height: 512,
        kind: "collection",
        name: "Too Big Cover",
      }),
    ).toThrow(/512x512/);

    const ok2048 = computeMediaAssetsDirect({
      pngBytes: makeMinimalPng(2048, 2048),
      width: 2048,
      height: 2048,
      kind: "nft",
      name: "Max NFT",
    });
    expect(checkedMetadataManifest(ok2048.manifest).metadata_hash).toBe(
      ok2048.metadataHash,
    );

    expect(() =>
      computeMediaAssetsDirect({
        pngBytes: makeMinimalPng(2049, 2048),
        width: 2049,
        height: 2048,
        kind: "nft",
        name: "Too Big NFT",
      }),
    ).toThrow(/2048x2048/);

    // Strict HTTPS website validation
    expect(() =>
      buildCanonicalCollectionManifest({
        name: "Bad Http",
        website: "http://example.com",
      }),
    ).toThrow(/https/i);
    expect(() =>
      buildCanonicalCollectionManifest({
        name: "Bad Creds",
        website: "https://user:pass@example.com",
      }),
    ).toThrow(/credentials/i);

    // Optional plain-text trait summary inside manifest description
    const cleanDesc = formatEditionDescriptionWithTraits(
      "Launch drop",
      { Background: "Obsidian", Eyes: "Cyan" },
      false,
    );
    expect(cleanDesc).toBe("Launch drop");

    const withTraits = computeMediaAssetsDirect({
      pngBytes: png1,
      width: 64,
      height: 64,
      kind: "nft",
      name: "Pylon Bots #1",
      description: "Launch drop",
      traitSelection: { Background: "Obsidian", Eyes: "Cyan" },
      includeTraitsInDescription: true,
    });
    expect(withTraits.manifest.description).toBe(
      "Launch drop\nTraits: Background: Obsidian; Eyes: Cyan",
    );
    expect(validateCanonicalManifestBytes(withTraits.manifestBytes).ok).toBe(true);
    expect(checkedMetadataManifest(withTraits.manifest).metadata_hash).toBe(
      withTraits.metadataHash,
    );

    // Graceful clamping on very long trait descriptions (<= 1000 chars and <= 8192 B)
    const hugeTraits: Record<string, string> = {};
    for (let i = 0; i < 60; i += 1) {
      hugeTraits[`Category${i}`] = `VariantValue_${"x".repeat(20)}`;
    }
    const clampedDesc = computeMediaAssetsDirect({
      pngBytes: png1,
      width: 64,
      height: 64,
      kind: "nft",
      name: "Clamped NFT",
      description: "Base",
      traitSelection: hugeTraits,
      includeTraitsInDescription: true,
    });
    expect(Array.from(clampedDesc.manifest.description ?? "").length).toBeLessThanOrEqual(
      1_000,
    );
    expect(clampedDesc.manifestBytes.byteLength).toBeLessThanOrEqual(MAX_MANIFEST_BYTES);
    expect(validateCanonicalManifestBytes(clampedDesc.manifestBytes).ok).toBe(true);
    expect(checkedMetadataManifest(clampedDesc.manifest).metadata_hash).toBe(
      clampedDesc.metadataHash,
    );

    // Collection manifest helper omits blank optional strings and omits symbol (tokens only in Parano1d v2.1.0)
    const colMan = buildCanonicalCollectionManifest({
      name: "Pylon Bots",
      symbol: "PBOT",
      description: "   ",
      website: "",
    });
    expect(colMan.symbol).toBeUndefined();
    expect(colMan.description).toBeUndefined();
    expect(colMan.website).toBeUndefined();
    expect(checkedMetadataManifest(colMan).metadata_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("round-trips full asset pack ZIP and minimal external folder imports", () => {
    const png1 = makeMinimalPng(64, 64, 10);
    const png2 = makeMinimalPng(64, 64, 20);
    const colPng = makeMinimalPng(64, 64, 99);

    const e1 = computeMediaAssetsDirect({
      pngBytes: png1,
      width: 64,
      height: 64,
      kind: "nft",
      name: "Pylon Bots #1",
    });
    const e2 = computeMediaAssetsDirect({
      pngBytes: png2,
      width: 64,
      height: 64,
      kind: "nft",
      name: "Pylon Bots #2",
    });
    const col = computeMediaAssetsDirect({
      pngBytes: colPng,
      width: 64,
      height: 64,
      kind: "collection",
      name: "Pylon Bots",
      symbol: "PBOT",
    });

    const pack: GeneratedAssetPack = {
      summary: {
        format: "pylon-asset-pack",
        version: 1,
        protocolVersion: PARANO1D_PROTOCOL_VERSION,
        collection: {
          name: "Pylon Bots",
          symbol: "PBOT",
          supply: 2,
          seed: "pack-seed",
          mode: "pixel",
          width: 64,
          height: 64,
          includeTraitsInDescription: true,
          metadataHash: col.metadataHash,
          manifestPath: "collection-manifest.json",
        },
        editions: [
          {
            edition: 1,
            name: "Pylon Bots #1",
            imagePath: "images/1.png",
            manifestPath: "manifests/1.json",
            imageHash: e1.image.hash,
            metadataHash: e1.metadataHash,
            width: 64,
            height: 64,
            bytes: png1.byteLength,
            attributes: { Background: "Obsidian" },
          },
          {
            edition: 2,
            name: "Pylon Bots #2",
            imagePath: "images/2.png",
            manifestPath: "manifests/2.json",
            imageHash: e2.image.hash,
            metadataHash: e2.metadataHash,
            width: 64,
            height: 64,
            bytes: png2.byteLength,
            attributes: { Background: "Amber" },
          },
        ],
        rarity: [],
      },
      collectionManifest: col.manifest,
      collectionManifestBytes: col.manifestBytes,
      collectionMetadataHash: col.metadataHash,
      collectionImageBytes: colPng,
      editions: [
        {
          edition: 1,
          name: "Pylon Bots #1",
          imagePath: "images/1.png",
          manifestPath: "manifests/1.json",
          imageBytes: png1,
          imageWidth: 64,
          imageHeight: 64,
          imageHash: e1.image.hash,
          manifest: e1.manifest,
          manifestBytes: e1.manifestBytes,
          metadataHash: e1.metadataHash,
          traitSelection: { Background: "Obsidian" },
        },
        {
          edition: 2,
          name: "Pylon Bots #2",
          imagePath: "images/2.png",
          manifestPath: "manifests/2.json",
          imageBytes: png2,
          imageWidth: 64,
          imageHeight: 64,
          imageHash: e2.image.hash,
          manifest: e2.manifest,
          manifestBytes: e2.manifestBytes,
          metadataHash: e2.metadataHash,
          traitSelection: { Background: "Amber" },
        },
      ],
    };

    const zipBytes = exportAssetPackZip(pack);
    const imported = importAssetPackZip(zipBytes);
    expect(imported.ok).toBe(true);
    if (imported.ok) {
      expect(imported.pack.editions.length).toBe(2);
      expect(imported.pack.editions[0]!.imageBytes).toEqual(png1);
      expect(imported.pack.editions[1]!.metadataHash).toBe(e2.metadataHash);
      expect(imported.pack.collectionMetadataHash).toBe(col.metadataHash);
      expect(imported.pack.summary.collection.includeTraitsInDescription).toBe(true);
      expect(imported.pack.editions[0]!.dataUrl?.startsWith("data:image/png;base64,")).toBe(true);
    }

    // Minimal external folder import (with shared top-level folder prefix, no collection-summary.json)
    const external = importAssetPackFiles([
      { relativePath: "my-drop/images/1.png", bytes: png1 },
      { relativePath: "my-drop/manifests/1.json", bytes: e1.manifestBytes },
    ]);
    expect(external.ok).toBe(true);
    if (external.ok) {
      expect(external.pack.editions.length).toBe(1);
      expect(external.pack.editions[0]!.imageHash).toBe(e1.image.hash);
    }
  });

  it("rejects path traversal, bad PNG magic, oversized manifest, and unknown fields", () => {
    const traversal = zipSync({
      "../evil.png": makeMinimalPng(64, 64),
    });
    expect(importAssetPackZip(traversal).ok).toBe(false);

    const badPng = zipSync({
      "images/1.png": new Uint8Array([0, 1, 2, 3]),
      "manifests/1.json": strToU8(
        serializeCanonicalManifest(
          buildCanonicalNftManifest({
            name: "Bad",
            image: {
              hash: "a".repeat(64),
              media_type: "image/png",
              width: 64,
              height: 64,
              bytes: 4,
            },
          }),
        ),
      ),
    });
    expect(importAssetPackZip(badPng).ok).toBe(false);

    const oversizedManifest = strToU8(
      `{"schema":1,"kind":"nft","name":"Big","description":"${"x".repeat(MAX_MANIFEST_BYTES)}","image":{"hash":"${"a".repeat(64)}","media_type":"image/png","width":64,"height":64,"bytes":33}}\n`,
    );
    const oversizedZip = zipSync({
      "images/1.png": makeMinimalPng(64, 64),
      "manifests/1.json": oversizedManifest,
    });
    expect(importAssetPackZip(oversizedZip).ok).toBe(false);

    const unknownFieldZip = zipSync({
      "images/1.png": makeMinimalPng(64, 64),
      "manifests/1.json": strToU8(
        JSON.stringify({
          schema: 1,
          kind: "nft",
          name: "Extra",
          unexpected: true,
          image: {
            hash: "a".repeat(64),
            media_type: "image/png",
            width: 64,
            height: 64,
            bytes: 33,
          },
        }),
      ),
    });
    expect(importAssetPackZip(unknownFieldZip).ok).toBe(false);
  });
});
