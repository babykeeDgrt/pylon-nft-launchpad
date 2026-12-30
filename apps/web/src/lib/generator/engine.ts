import type {
  CollectionConfig,
  ExclusionRule,
  GeneratedEdition,
  TraitCategory,
} from "@pylon-launchpad/shared";
import { createSeededRng, pickWeightedIndex } from "./prng.js";
import type { GenerationResult, RarityCategoryStat } from "./types.js";

function sortCategories(categories: TraitCategory[]): TraitCategory[] {
  return [...categories].sort((a, b) => a.zIndex - b.zIndex);
}

export interface NormalizedWeightItem {
  variantId: string;
  name: string;
  weight: number;
  pct: number;
  isNone?: boolean;
}

function buildCategorySamplingWeights(category: TraitCategory): {
  sanitizedWeights: number[];
  effectiveWeights: number[];
  noneWeight: number;
  hasNone: boolean;
} {
  const sanitizedWeights = category.variants.map((v) =>
    Number.isFinite(v.weight) && v.weight > 0 ? v.weight : 0,
  );
  const totalPositive = sanitizedWeights.reduce((acc, w) => acc + w, 0);
  const effectiveWeights =
    totalPositive > 0 ? sanitizedWeights : category.variants.map(() => 1);

  if (category.required || category.variants.length === 0) {
    return {
      sanitizedWeights,
      effectiveWeights,
      noneWeight: 0,
      hasNone: false,
    };
  }

  const avgWeight =
    effectiveWeights.reduce((acc, w) => acc + w, 0) / effectiveWeights.length;
  return {
    sanitizedWeights,
    effectiveWeights,
    noneWeight: avgWeight,
    hasNone: true,
  };
}

export function normalizeCategoryWeights(
  category: TraitCategory,
): NormalizedWeightItem[] {
  const variants = category.variants;
  if (variants.length === 0) {
    return [];
  }

  const { sanitizedWeights, effectiveWeights, noneWeight, hasNone } =
    buildCategorySamplingWeights(category);
  const allPositiveZero = sanitizedWeights.every((w) => w <= 0);
  const totalEffective =
    effectiveWeights.reduce((acc, w) => acc + w, 0) + (hasNone ? noneWeight : 0);

  const items: NormalizedWeightItem[] = variants.map((v, idx) => ({
    variantId: v.id,
    name: v.name,
    weight: sanitizedWeights[idx]!,
    pct: (effectiveWeights[idx]! / totalEffective) * 100,
  }));

  if (hasNone) {
    items.push({
      variantId: `__none__:${category.id}`,
      name: "None",
      weight: allPositiveZero ? 0 : noneWeight,
      pct: (noneWeight / totalEffective) * 100,
      isNone: true,
    });
  }

  return items;
}

export function isSelectionExcluded(
  selectedVariantIds: string[],
  exclusions: ExclusionRule[],
): boolean {
  if (exclusions.length === 0 || selectedVariantIds.length < 2) {
    return false;
  }
  const selected = new Set(selectedVariantIds);
  for (const rule of exclusions) {
    if (
      selected.has(rule.sourceVariantId) &&
      selected.has(rule.targetVariantId)
    ) {
      return true;
    }
  }
  return false;
}

export function estimateMaxCombinations(categories: TraitCategory[]): number {
  const active = categories.filter((c) => c.variants.length > 0);
  if (active.length === 0) {
    return 0;
  }

  let product = 1;
  for (const category of active) {
    const choices = category.required
      ? category.variants.length
      : category.variants.length + 1; // +1 for "None"
    if (product > Number.MAX_SAFE_INTEGER / choices) {
      return Number.MAX_SAFE_INTEGER;
    }
    product *= choices;
  }
  return product;
}

export function computeRarityBreakdown(
  categories: TraitCategory[],
  editions: GeneratedEdition[],
): RarityCategoryStat[] {
  const ordered = sortCategories(categories);
  const totalEditions = editions.length;

  return ordered.map((category) => {
    const normalized = normalizeCategoryWeights(category);
    const counts = new Map<string, number>();
    let noneCount = 0;

    for (const edition of editions) {
      const chosenName = edition.traitSelection[category.name];
      if (chosenName !== undefined) {
        counts.set(chosenName, (counts.get(chosenName) ?? 0) + 1);
      } else {
        noneCount += 1;
      }
    }

    const variants = normalized.map((item) => {
      const count = item.isNone ? noneCount : (counts.get(item.name) ?? 0);
      return {
        variantId: item.variantId,
        variantName: item.name,
        weight: item.weight,
        targetPct: item.pct,
        count,
        actualPct: totalEditions > 0 ? (count / totalEditions) * 100 : 0,
        ...(item.isNone ? { isNone: true } : {}),
      };
    });

    return {
      categoryId: category.id,
      categoryName: category.name,
      totalCount: totalEditions,
      variants,
    };
  });
}

export function generateCollectionEditions(params: {
  config: CollectionConfig;
  categories: TraitCategory[];
  exclusions: ExclusionRule[];
  seed: string;
  maxAttemptsPerEdition?: number;
}): GenerationResult {
  const {
    config,
    categories,
    exclusions,
    seed,
    maxAttemptsPerEdition = 250,
  } = params;

  const orderedActive = sortCategories(categories).filter(
    (c) => c.variants.length > 0,
  );
  const maxPossibleHint = estimateMaxCombinations(categories);

  if (orderedActive.length === 0 || maxPossibleHint === 0) {
    return {
      ok: false,
      reason: "no_traits",
      error: "Add at least one trait variant before generating a collection.",
      partialEditions: [],
      maxPossibleHint: 0,
    };
  }

  const targetSupply = Math.max(0, Math.floor(config.supply));
  if (targetSupply === 0) {
    return {
      ok: true,
      editions: [],
      rarity: computeRarityBreakdown(categories, []),
      maxPossibleHint,
    };
  }

  if (targetSupply > maxPossibleHint) {
    return {
      ok: false,
      reason: "insufficient_unique",
      error: `Requested supply (${targetSupply}) exceeds maximum unique combinations (${maxPossibleHint}).`,
      partialEditions: [],
      maxPossibleHint,
    };
  }

  // Precompute sampling weights per active category (optional categories include a "None" choice).
  const categorySamplers = orderedActive.map((category) => {
    const { effectiveWeights, noneWeight, hasNone } =
      buildCategorySamplingWeights(category);
    return {
      category,
      weights: hasNone ? [...effectiveWeights, noneWeight] : effectiveWeights,
      hasNone,
    };
  });

  const rng = createSeededRng(seed);
  const editions: GeneratedEdition[] = [];
  const seenDna = new Set<string>();
  const baseName = config.name.trim() || "Untitled Collection";
  const maxAttempts = Math.max(10, Math.floor(maxAttemptsPerEdition));

  let excludedHits = 0;

  while (editions.length < targetSupply) {
    let found = false;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const selectedIds: string[] = [];
      const dnaParts: string[] = [];
      const traitSelection: Record<string, string> = {};

      for (const sampler of categorySamplers) {
        const pickedIdx = pickWeightedIndex(sampler.weights, rng);
        if (sampler.hasNone && pickedIdx === sampler.category.variants.length) {
          dnaParts.push(`${sampler.category.id}=none`);
          continue;
        }
        const variant = sampler.category.variants[pickedIdx]!;
        selectedIds.push(variant.id);
        dnaParts.push(`${sampler.category.id}=${variant.id}`);
        traitSelection[sampler.category.name] = variant.name;
      }

      if (isSelectionExcluded(selectedIds, exclusions)) {
        excludedHits += 1;
        continue;
      }

      const dna = dnaParts.join("|");
      if (seenDna.has(dna)) {
        continue;
      }

      seenDna.add(dna);
      const editionNum = editions.length + 1;
      editions.push({
        edition: editionNum,
        name: `${baseName} #${editionNum}`,
        traitSelection,
        dna,
        imagePath: `images/${editionNum}.png`,
        manifestPath: `manifests/${editionNum}.json`,
      });
      found = true;
      break;
    }

    if (!found) {
      const reason =
        exclusions.length > 0 && excludedHits > 0
          ? "exhausted_by_exclusions"
          : "insufficient_unique";
      const detail =
        reason === "exhausted_by_exclusions"
          ? `Could only generate ${editions.length} of ${targetSupply} unique editions under current exclusion rules.`
          : `Could only generate ${editions.length} of ${targetSupply} unique editions before exhausting combinations.`;
      return {
        ok: false,
        reason,
        error: detail,
        partialEditions: editions,
        maxPossibleHint,
      };
    }
  }

  return {
    ok: true,
    editions,
    rarity: computeRarityBreakdown(categories, editions),
    maxPossibleHint,
  };
}
