/**
 * Deterministic 32-bit FNV-1a hash of a seed string.
 */
export function hashSeedToUint32(seed: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Deterministic Mulberry32 PRNG returning floats in `[0, 1)`.
 */
export function createSeededRng(seed: string): () => number {
  let state = hashSeedToUint32(seed) || 0x6d2b79f5;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * Pick an index proportionally to non-negative weights using the provided RNG.
 * Falls back to uniform selection when all weights are <= 0.
 */
export function pickWeightedIndex(weights: number[], rng: () => number): number {
  if (weights.length === 0) {
    return -1;
  }

  let total = 0;
  for (const w of weights) {
    if (Number.isFinite(w) && w > 0) {
      total += w;
    }
  }

  const r = Math.min(Math.max(rng(), 0), 0.999999999999);
  if (total <= 0) {
    return Math.min(weights.length - 1, Math.floor(r * weights.length));
  }

  let threshold = r * total;
  for (let i = 0; i < weights.length; i += 1) {
    const w = weights[i]!;
    if (!Number.isFinite(w) || w <= 0) {
      continue;
    }
    threshold -= w;
    if (threshold < 0) {
      return i;
    }
  }

  for (let i = weights.length - 1; i >= 0; i -= 1) {
    if (Number.isFinite(weights[i]!) && weights[i]! > 0) {
      return i;
    }
  }
  return weights.length - 1;
}
