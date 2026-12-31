import { describe, expect, it } from "vitest";
import {
  formatLaunchpadHash,
  parseLaunchpadHash,
  type DropSummary,
} from "@pylon-launchpad/shared";
import {
  clampBuyQuantity,
  computeClockOffsetMs,
  computeDropProgressPct,
  CREATOR_TOKENS_STORAGE_KEY,
  datetimeLocalUtcToIso,
  estimateWaveDurationSeconds,
  extractPositiveChainHeight,
  formatDropPriceLabel,
  formatDropPriceShort,
  formatSerialRanges,
  formatWaveDuration,
  getAdjustedNowMs,
  getCreatorToken,
  getDropCostSummary,
  getDropCountdownInfo,
  getDropEffectivePriceMicronoid,
  isCreatorWalletMatch,
  isFreeMintPrice,
  isoToDatetimeLocalValue,
  listManagedCollectionIds,
  removeCreatorToken,
  selectBatchWaveEditions,
  setCreatorToken,
} from "./drops";

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

function makeDrop(overrides: Partial<DropSummary> = {}): DropSummary {
  return {
    collectionId: "aa".repeat(32),
    creatorAddress: "o1creatoraddress1234567890",
    name: "Test Drop",
    collectionMetadataHash: "bb".repeat(32),
    totalSupply: 10,
    mintedCount: 10,
    listedCount: 8,
    soldCount: 2,
    remainingSupply: 8,
    mintPriceMicronoid: "1500000",
    allowlistEnabled: false,
    maxPerAddress: null,
    maxPerTx: 128,
    listingStrategy: "list_now",
    phase: "live",
    published: true,
    createdAt: "2026-12-30T00:00:00.000Z",
    updatedAt: "2026-12-30T00:00:00.000Z",
    ...overrides,
  };
}

describe("drops frontend helpers", () => {
  it("computes server clock skew offset and adjusted now", () => {
    const serverIso = "2026-12-30T02:00:30.000Z";
    const clientMs = Date.parse("2026-12-30T02:00:00.000Z");
    const offset = computeClockOffsetMs(serverIso, clientMs);
    expect(offset).toBe(30_000);
    expect(getAdjustedNowMs(offset, clientMs + 5_000)).toBe(Date.parse("2026-12-30T02:00:35.000Z"));
    expect(computeClockOffsetMs("invalid", clientMs)).toBe(0);
  });

  it("formats Free Mint minimum 1 micronoid and regular NOID prices", () => {
    expect(isFreeMintPrice("1")).toBe(true);
    expect(isFreeMintPrice("1000000")).toBe(false);
    expect(formatDropPriceLabel("1")).toBe("Free Mint (0.000001 NOID min)");
    expect(formatDropPriceShort("1")).toBe("Free Mint");
    expect(formatDropPriceLabel("2500000")).toBe("2.5 NOID");
    expect(formatDropPriceShort("1000000")).toBe("1 NOID");
  });

  it("computes exact v2.1.0 cost breakdown with +0.1 NOID fee credit", () => {
    const cost = getDropCostSummary("1", 3);
    expect(cost).toEqual({
      askMicronoid: "1",
      feeCreditMicronoid: "100000",
      totalSellerPaymentMicronoid: "100001",
      quantity: 3,
      totalAskMicronoid: "3",
      totalFeeCreditMicronoid: "300000",
      grandTotalMicronoid: "300003",
    });
    expect(getDropCostSummary("0", 1)).toBeNull();
  });

  it("picks allowlist price during allowlist phase", () => {
    const drop = makeDrop({
      phase: "allowlist",
      allowlistEnabled: true,
      allowlistPriceMicronoid: "1",
      mintPriceMicronoid: "2000000",
    });
    expect(getDropEffectivePriceMicronoid(drop)).toBe("1");
    expect(getDropEffectivePriceMicronoid({ ...drop, phase: "live" })).toBe("2000000");
  });

  it("derives countdown info across upcoming, allowlist, block height, live, and completed", () => {
    const now = Date.parse("2026-12-30T02:00:00.000Z");

    const upcomingAl = getDropCountdownInfo(
      makeDrop({
        phase: "upcoming",
        allowlistEnabled: true,
        allowlistStartAt: "2026-12-30T02:05:00.000Z",
        startAt: "2026-12-30T02:15:00.000Z",
      }),
      now,
    );
    expect(upcomingAl?.label).toBe("Allowlist starts in");
    expect(upcomingAl?.formatted).toBe("05:00");

    const upcomingHeight = getDropCountdownInfo(
      makeDrop({
        phase: "upcoming",
        startHeight: 280_010,
      }),
      now,
      280_000,
    );
    expect(upcomingHeight?.heightRemaining).toBe(10);
    expect(upcomingHeight?.formatted).toBe("~01:40");

    const allowlistPhase = getDropCountdownInfo(
      makeDrop({
        phase: "allowlist",
        allowlistEnabled: true,
        startAt: "2026-12-30T03:00:00.000Z",
      }),
      now,
    );
    expect(allowlistPhase?.label).toBe("Public mint in");
    expect(allowlistPhase?.formatted).toBe("01:00:00");

    const ending = getDropCountdownInfo(
      makeDrop({
        phase: "live",
        endAt: "2026-12-30T02:02:30.000Z",
      }),
      now,
    );
    expect(ending?.label).toBe("Ends in");
    expect(ending?.formatted).toBe("02:30");

    expect(getDropCountdownInfo(makeDrop({ phase: "completed" }), now)).toBeNull();
    expect(getDropCountdownInfo(makeDrop({ phase: "ended" }), now)).toBeNull();
  });

  it("clamps buy quantity to listed count, maxPerTx, and remainingAllowance", () => {
    expect(
      clampBuyQuantity({
        requested: 5,
        availableListed: 10,
        maxPerTx: 3,
        remainingAllowance: null,
      }),
    ).toEqual({ quantity: 3, maxAllowed: 3 });

    expect(
      clampBuyQuantity({
        requested: 4,
        availableListed: 10,
        maxPerTx: 128,
        remainingAllowance: 2,
      }),
    ).toEqual({ quantity: 2, maxAllowed: 2 });

    expect(
      clampBuyQuantity({
        requested: 1,
        availableListed: 4,
        maxPerTx: 10,
        remainingAllowance: 0,
      }),
    ).toEqual({ quantity: 0, maxAllowed: 0 });
  });

  it("computes progress percentages and datetime UTC round-trips", () => {
    expect(computeDropProgressPct(3, 6)).toBe(50);
    expect(computeDropProgressPct(9, 6)).toBe(100);
    expect(computeDropProgressPct(0, 0)).toBe(0);

    const iso = "2026-12-30T14:35:00.000Z";
    const localVal = isoToDatetimeLocalValue(iso);
    expect(localVal).toBe("2026-12-30T14:35");
    expect(datetimeLocalUtcToIso(localVal)).toBe(iso);
    expect(datetimeLocalUtcToIso("")).toBeNull();
  });

  it("stores and removes creator manage tokens cleanly without polluting empty storage", () => {
    const storage = makeMemoryStorage();
    const id = "cc".repeat(32);

    expect(getCreatorToken(id, storage)).toBeNull();
    expect(storage.length).toBe(0);

    setCreatorToken(id.toUpperCase(), "tok_secret_manage_123", storage);
    expect(storage.length).toBe(1);
    expect(storage.getItem(CREATOR_TOKENS_STORAGE_KEY)).toContain(id);
    expect(getCreatorToken(id, storage)).toBe("tok_secret_manage_123");
    expect(listManagedCollectionIds(storage)).toEqual([id]);

    removeCreatorToken(id, storage);
    expect(storage.length).toBe(0);
    expect(getCreatorToken(id, storage)).toBeNull();
  });

  it("round-trips Launchpad hash routing", () => {
    const id = "dd".repeat(32);
    expect(parseLaunchpadHash("")).toEqual({ stage: "drops" });
    expect(parseLaunchpadHash("#/drops")).toEqual({ stage: "drops" });
    expect(parseLaunchpadHash("#")).toEqual({ stage: "drops" });
    expect(parseLaunchpadHash("#/")).toEqual({ stage: "drops" });
    expect(parseLaunchpadHash("#/studio")).toEqual({ stage: "studio" });
    expect(parseLaunchpadHash(`#/drops/${id.toUpperCase()}`)).toEqual({
      stage: "drops",
      collectionId: id,
    });
    expect(formatLaunchpadHash({ stage: "drops", collectionId: id })).toBe(`#/drops/${id}`);
  });

  it("selects batch wave editions sorted ascending with cancelled toggle, deduplication, and edge cases", () => {
    const sample = [
      { serial: 5, status: "unlisted" as const },
      { serial: 2, status: "listed" as const },
      { serial: 4, status: "cancelled" as const },
      { serial: 1, status: "unlisted" as const },
      { serial: 3, status: "sold" as const },
      { serial: 5, status: "unlisted" as const }, // duplicate
      { serial: 6, status: "unlisted" as const },
      { serial: 0, status: "unlisted" as const }, // invalid serial
    ];

    const defaultWave = selectBatchWaveEditions(sample, { mode: "count", count: 2 });
    expect(defaultWave.serials).toEqual([1, 5]);
    expect(defaultWave.eligibleCount).toBe(3);
    expect(defaultWave.startSerial).toBe(1);
    expect(defaultWave.endSerial).toBe(5);
    expect(defaultWave.rangeLabel).toBe("#1, #5");
    expect(defaultWave.estimatedSeconds).toBe(20);
    expect(defaultWave.estimatedDuration).toBe("~20s");

    const allWithCancelled = selectBatchWaveEditions(sample, {
      mode: "count",
      count: "all",
      includeCancelled: true,
    });
    expect(allWithCancelled.serials).toEqual([1, 4, 5, 6]);
    expect(allWithCancelled.eligibleCount).toBe(4);
    expect(allWithCancelled.rangeLabel).toBe("#1, #4–#6");

    const emptyCount = selectBatchWaveEditions(sample, { mode: "count", count: "" });
    expect(emptyCount.serials).toEqual([1, 5, 6]);

    // 0, negative, NaN, and malformed inputs yield empty selection safely
    expect(selectBatchWaveEditions(sample, { mode: "count", count: 0 }).serials).toEqual([]);
    expect(selectBatchWaveEditions(sample, { mode: "count", count: -5 }).serials).toEqual([]);
    expect(selectBatchWaveEditions(sample, { mode: "count", count: Number.NaN }).serials).toEqual([]);
    expect(selectBatchWaveEditions(sample, { mode: "count", count: "10abc" }).serials).toEqual([]);
    expect(selectBatchWaveEditions([], { mode: "count", count: 10 }).serials).toEqual([]);
  });

  it("handles batch wave serial range mode and range clamping edge cases", () => {
    const sample = [
      { serial: 1, status: "unlisted" as const },
      { serial: 2, status: "unlisted" as const },
      { serial: 3, status: "cancelled" as const },
      { serial: 4, status: "listed" as const },
      { serial: 5, status: "unlisted" as const },
      { serial: 8, status: "unlisted" as const },
    ];

    expect(
      selectBatchWaveEditions(sample, {
        mode: "range",
        startSerial: 2,
        endSerial: 6,
      }).serials,
    ).toEqual([2, 5]);

    expect(
      selectBatchWaveEditions(sample, {
        mode: "range",
        startSerial: 2,
        endSerial: 6,
        includeCancelled: true,
      }).serials,
    ).toEqual([2, 3, 5]);

    // Clamp 0 or negative startSerial to 1; open-ended bounds work
    expect(
      selectBatchWaveEditions(sample, {
        mode: "range",
        startSerial: 0,
        endSerial: 5,
      }).serials,
    ).toEqual([1, 2, 5]);

    expect(
      selectBatchWaveEditions(sample, {
        mode: "range",
        startSerial: -3,
        endSerial: "",
      }).serials,
    ).toEqual([1, 2, 5, 8]);

    expect(
      selectBatchWaveEditions(sample, {
        mode: "range",
        startSerial: "",
        endSerial: 2,
      }).serials,
    ).toEqual([1, 2]);

    // Reversed range, non-positive endSerial, or invalid values return empty
    expect(
      selectBatchWaveEditions(sample, { mode: "range", startSerial: 6, endSerial: 2 }).serials,
    ).toEqual([]);
    expect(
      selectBatchWaveEditions(sample, { mode: "range", startSerial: 1, endSerial: 0 }).serials,
    ).toEqual([]);
    expect(
      selectBatchWaveEditions(sample, { mode: "range", startSerial: Number.NaN, endSerial: 5 })
        .serials,
    ).toEqual([]);
    expect(
      selectBatchWaveEditions(sample, { mode: "range", startSerial: "1", endSerial: "bad" }).serials,
    ).toEqual([]);
  });

  it("formats wave ETA durations and serial ranges compactly", () => {
    expect(estimateWaveDurationSeconds(0)).toBe(0);
    expect(estimateWaveDurationSeconds(-3)).toBe(0);
    expect(estimateWaveDurationSeconds(Number.NaN)).toBe(0);
    expect(estimateWaveDurationSeconds(12)).toBe(120);
    expect(estimateWaveDurationSeconds(50)).toBe(500);

    expect(formatWaveDuration(0)).toBe("0s");
    expect(formatWaveDuration(-10)).toBe("0s");
    expect(formatWaveDuration(30)).toBe("~30s");
    expect(formatWaveDuration(100)).toBe("~1m 40s");
    expect(formatWaveDuration(120)).toBe("~2m");
    expect(formatWaveDuration(500)).toBe("~8m 20s");
    expect(formatWaveDuration(3600)).toBe("~1h");
    expect(formatWaveDuration(3720)).toBe("~1h 2m");

    expect(formatSerialRanges([])).toBe("None");
    expect(formatSerialRanges([7])).toBe("#7");
    expect(formatSerialRanges([1, 2, 3, 4])).toBe("#1–#4");
    expect(formatSerialRanges([1, 2, 4, 6, 7, 9, 11])).toBe("#1–#2, #4, #6–#7, +2 more");
  });

  it("validates positive chain heights and case-insensitive creator wallet match", () => {
    expect(extractPositiveChainHeight({ height: 280_100 })).toBe(280_100);
    expect(extractPositiveChainHeight({ block_height: "42" })).toBe(42);
    expect(extractPositiveChainHeight({ blocks: 99 })).toBe(99);
    expect(extractPositiveChainHeight({ height: 0 })).toBeNull();
    expect(extractPositiveChainHeight({ height: -5 })).toBeNull();
    expect(extractPositiveChainHeight({ height: Number.NaN })).toBeNull();
    expect(extractPositiveChainHeight({ height: "0" })).toBeNull();
    expect(extractPositiveChainHeight({ height: 12.5 })).toBeNull();
    expect(extractPositiveChainHeight(null)).toBeNull();

    expect(isCreatorWalletMatch("o1Alice123", "o1alice123")).toBe(true);
    expect(isCreatorWalletMatch("o1bob", "o1alice123")).toBe(false);
    expect(isCreatorWalletMatch("", "o1alice123")).toBe(false);
    expect(isCreatorWalletMatch(null, "o1alice123")).toBe(false);
  });
});
