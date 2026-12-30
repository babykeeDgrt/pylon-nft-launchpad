import { describe, expect, it } from "vitest";
import {
  DEFAULT_DROP_RESERVATION_TTL_SECONDS,
  ESTIMATED_BLOCK_TIME_SECONDS,
  LISTING_MAX_ASK_MICRONOID,
  MAX_DROP_ALLOWLIST_ENTRIES,
  MIN_LISTING_PRICE_MICRONOID,
  NFT_BATCH_LIMIT,
  NFT_FEE_CREDIT_MICRONOID,
  SHARED_RPC_ALLOWLIST,
  computeDropCostBreakdown,
  computeRarityRanks,
  computeTraitSummaries,
  deriveDropPhase,
  formatCountdown,
  formatLaunchpadHash,
  formatNoidCompact,
  isValidParano1dAddress,
  parseAllowlistText,
  parseLaunchpadHash,
  validateDropConfig,
  validateDropMetadata,
} from "./index.js";

const COL_ID = "a".repeat(64);
const ADDR_1 = "o1qqqqqqqqqqqq1111";
const ADDR_2 = "o1qqqqqqqqqqqq2222";
const ADDR_3 = "o1qqqqqqqqqqqq3333";

describe("drops protocol constants", () => {
  it("exposes verified v2.1.0 fee credit, price bounds, and shared RPC allowlist", () => {
    expect(NFT_FEE_CREDIT_MICRONOID).toBe(100_000n);
    expect(MIN_LISTING_PRICE_MICRONOID).toBe(1n);
    expect(LISTING_MAX_ASK_MICRONOID).toBe(9_223_372_036_854_775_807n - 200_000n);
    expect(DEFAULT_DROP_RESERVATION_TTL_SECONDS).toBe(120);
    expect(ESTIMATED_BLOCK_TIME_SECONDS).toBe(10);
    expect(MAX_DROP_ALLOWLIST_ENTRIES).toBe(10_000);
    expect(SHARED_RPC_ALLOWLIST).toContain("paranoid_getNativeCatalog");
    expect(SHARED_RPC_ALLOWLIST).toContain("paranoid_getNativeHoldings");
    expect(SHARED_RPC_ALLOWLIST).toContain("paranoid_getChainInfo");
    expect(SHARED_RPC_ALLOWLIST).toContain("paranoid_getHeaderByHeight");
    expect(SHARED_RPC_ALLOWLIST).toContain("paranoid_getContractProtocol");
    expect(SHARED_RPC_ALLOWLIST).toContain("paranoid_getNativeProtocol");
    expect(SHARED_RPC_ALLOWLIST).toContain("paranoid_verifyReceipt");
    expect(SHARED_RPC_ALLOWLIST).toContain("paranoid_prepareNativeIntent");
    expect(SHARED_RPC_ALLOWLIST).toContain("paranoid_submitTxIntent");
    expect(SHARED_RPC_ALLOWLIST).not.toContain("paranoid_submitBlock");
  });
});

describe("validateDropConfig", () => {
  it("rejects zero mint price cleanly explaining the 0.000001 NOID minimum", () => {
    const res = validateDropConfig({ mintPriceMicronoid: "0" });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain("0.000001 NOID");
      expect(res.fieldErrors.mintPriceMicronoid).toContain("1 micronoid");
    }
  });

  it("accepts minimum 1 micronoid free-mint preset and defaults blank caps to unlimited / 128", () => {
    const res = validateDropConfig({
      mintPriceMicronoid: "1",
      maxPerAddress: "",
      maxPerTx: null,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.mintPriceMicronoid).toBe("1");
      expect(res.value.maxPerAddress).toBeNull();
      expect(res.value.maxPerTx).toBe(NFT_BATCH_LIMIT);
      expect(res.value.listingStrategy).toBe("list_now");
    }
  });

  it("clamps/validates maxPerTx in 1..128 and rejects invalid windows or prices", () => {
    expect(
      validateDropConfig({ mintPriceMicronoid: "1000000", maxPerTx: 129 }).ok,
    ).toBe(false);
    expect(
      validateDropConfig({ mintPriceMicronoid: "1000000", maxPerTx: 0 }).ok,
    ).toBe(false);
    expect(
      validateDropConfig({
        mintPriceMicronoid: (LISTING_MAX_ASK_MICRONOID + 1n).toString(),
      }).ok,
    ).toBe(false);
    expect(
      validateDropConfig({
        mintPriceMicronoid: "1000000",
        startAt: "2026-12-31T12:00:00Z",
        endAt: "2026-12-31T11:00:00Z",
      }).ok,
    ).toBe(false);
    expect(
      validateDropConfig({
        mintPriceMicronoid: "1000000",
        allowlistEnabled: true,
        allowlistStartAt: "2026-12-31T12:00:00Z",
        startAt: "2026-12-31T12:00:00Z",
      }).ok,
    ).toBe(false);
    expect(
      validateDropConfig({
        mintPriceMicronoid: "1000000",
        allowlistEnabled: true,
        allowlistStartAt: "2026-12-31T10:00:00Z",
        allowlistPriceMicronoid: "0",
        startAt: "2026-12-31T12:00:00Z",
      }).ok,
    ).toBe(false);
    expect(
      validateDropConfig({
        mintPriceMicronoid: "1000000",
        startHeight: 100,
        endHeight: 100,
      }).ok,
    ).toBe(false);

    const valid = validateDropConfig({
      mintPriceMicronoid: "2500000",
      maxPerAddress: 3,
      maxPerTx: 2,
      allowlistEnabled: true,
      allowlistStartAt: "2026-12-31T10:00:00Z",
      allowlistPriceMicronoid: "1500000",
      startAt: "2026-12-31T12:00:00Z",
      endAt: "2027-01-02T12:00:00Z",
      listingStrategy: "list_when_live",
    });
    expect(valid.ok).toBe(true);

    // Regression: Postgres microsecond timestamptz round-trip
    expect(
      validateDropConfig({
        mintPriceMicronoid: "1000000",
        startAt: "2026-12-31T12:00:00.123456+00:00",
      }).ok,
    ).toBe(true);

    // Regression: reject rolled-over invalid calendar dates (Feb 30)
    expect(
      validateDropConfig({
        mintPriceMicronoid: "1000000",
        startAt: "2026-02-30T12:00:00Z",
      }).ok,
    ).toBe(false);

    // Regression: reject endAt <= allowlistStartAt when public startAt is omitted
    const badAllowlistEnd = validateDropConfig({
      mintPriceMicronoid: "1000000",
      allowlistEnabled: true,
      allowlistStartAt: "2026-12-31T12:00:00Z",
      endAt: "2026-12-31T11:00:00Z",
    });
    expect(badAllowlistEnd.ok).toBe(false);
    if (!badAllowlistEnd.ok) {
      expect(badAllowlistEnd.fieldErrors.endAt).toContain("allowlist start time");
    }

    // Regression: non-string allowlistPriceMicronoid returns validation error (never throws TypeError)
    const badAlPriceType = validateDropConfig({
      mintPriceMicronoid: "1000000",
      allowlistPriceMicronoid: 12345 as unknown as string,
    });
    expect(badAlPriceType.ok).toBe(false);
    if (!badAlPriceType.ok) {
      expect(badAlPriceType.fieldErrors.allowlistPriceMicronoid).toContain("canonical decimal");
    }
  });

  it("validates drop metadata fields", () => {
    expect(
      validateDropMetadata({
        name: "Cyber Pylons",
        description: "Genesis drop",
        website: "https://example.com/drop",
        coverImageHash: COL_ID,
      }).ok,
    ).toBe(true);
    expect(
      validateDropMetadata({ name: "Bad", website: "http://example.com" }).ok,
    ).toBe(false);
    expect(
      validateDropMetadata({ name: "Bad", coverImageHash: "NOTHEX" }).ok,
    ).toBe(false);
  });
});

describe("deriveDropPhase", () => {
  const alStart = "2026-12-30T10:00:00.000Z";
  const pubStart = "2026-12-30T12:00:00.000Z";
  const end = "2026-12-30T14:00:00.000Z";

  it("handles all 5 phases and exact clock boundaries", () => {
    const base = {
      totalSupply: 10,
      soldCount: 2,
      allowlistEnabled: true,
      allowlistStartAt: alStart,
      startAt: pubStart,
      endAt: end,
    };

    expect(deriveDropPhase(base, Date.parse("2026-12-30T09:59:59.999Z"))).toBe("upcoming");
    expect(deriveDropPhase(base, Date.parse(alStart))).toBe("allowlist");
    expect(deriveDropPhase(base, Date.parse("2026-12-30T11:59:59.999Z"))).toBe("allowlist");
    expect(deriveDropPhase(base, Date.parse(pubStart))).toBe("live");
    expect(deriveDropPhase(base, Date.parse("2026-12-30T13:59:59.999Z"))).toBe("live");
    expect(deriveDropPhase(base, Date.parse(end))).toBe("ended");
    expect(
      deriveDropPhase({ ...base, soldCount: 10 }, Date.parse("2026-12-30T09:00:00.000Z")),
    ).toBe("completed");
  });

  it("handles block-height windows when currentHeight is provided", () => {
    const heightDrop = {
      totalSupply: 5,
      soldCount: 0,
      startHeight: 1000,
      endHeight: 1500,
    };
    expect(deriveDropPhase(heightDrop, Date.now(), 999)).toBe("upcoming");
    expect(deriveDropPhase(heightDrop, Date.now(), 1000)).toBe("live");
    expect(deriveDropPhase(heightDrop, Date.now(), 1500)).toBe("ended");
  });

  it("defaults to live when no window is configured and unsold supply remains", () => {
    expect(deriveDropPhase({ totalSupply: 5, soldCount: 1 }, Date.now())).toBe("live");
  });
});

describe("cost breakdown and formatting", () => {
  it("computes exact BigInt ask + 0.1 NOID NFT_FEE_CREDIT per serial", () => {
    const freeMin = computeDropCostBreakdown("1", 1);
    expect(freeMin).toEqual({
      askMicronoid: "1",
      feeCreditMicronoid: "100000",
      totalSellerPaymentMicronoid: "100001",
      quantity: 1,
      totalAskMicronoid: "1",
      totalFeeCreditMicronoid: "100000",
      grandTotalMicronoid: "100001",
    });

    const multi = computeDropCostBreakdown("2500000", 3);
    expect(multi.totalAskMicronoid).toBe("7500000");
    expect(multi.totalFeeCreditMicronoid).toBe("300000");
    expect(multi.grandTotalMicronoid).toBe("7800000");

    expect(() => computeDropCostBreakdown("0", 1)).toThrow();
    expect(formatNoidCompact(1n)).toBe("0.000001");
    expect(formatNoidCompact("100000")).toBe("0.1");
    expect(formatNoidCompact("2500000")).toBe("2.5");
    expect(formatNoidCompact("5000000")).toBe("5");
  });
});

describe("rarity ranking and trait summaries", () => {
  it("ranks rarest trait combinations #1 and handles missing traits cleanly", () => {
    const ranked = computeRarityRanks([
      {
        serial: 1,
        attributes: [
          { trait_type: "BG", value: "Blue" },
          { trait_type: "Hat", value: "Cap" },
        ],
      },
      {
        serial: 2,
        attributes: [
          { trait_type: "BG", value: "Blue" },
          { trait_type: "Hat", value: "Cap" },
        ],
      },
      {
        serial: 3,
        attributes: [
          { trait_type: "BG", value: "Blue" },
          { trait_type: "Hat", value: "Crown" },
        ],
      },
      {
        serial: 4,
        attributes: [],
      },
    ]);

    expect(ranked[2]!.rarityRank).toBe(1);
    expect(ranked[0]!.rarityRank).toBe(2);
    expect(ranked[1]!.rarityRank).toBe(3);
    expect(ranked[3]!.rarityRank).toBe(4);
    expect(ranked[3]!.rarityScore).toBe(0);

    const summaries = computeTraitSummaries(ranked);
    expect(summaries).toHaveLength(2);
    expect(summaries[0]!.traitType).toBe("BG");
    expect(summaries[0]!.values[0]).toEqual({
      value: "Blue",
      count: 3,
      percent: 75,
    });

    const noTraits = computeRarityRanks([{ serial: 1, attributes: [] }]);
    expect(noTraits[0]!.rarityScore).toBeNull();
    expect(noTraits[0]!.rarityRank).toBeNull();
  });
});

describe("allowlist CSV parsing, countdown, and hash routing", () => {
  it("parses newline/CSV allowlists, skips header/comments, deduplicates, and reports invalid lines", () => {
    const text = [
      "address,max_allocation",
      "# VIPs",
      `${ADDR_1},2`,
      ADDR_2,
      `${ADDR_1},5`,
      "0xbadaddress,1",
      `${ADDR_3},0`,
    ].join("\n");

    const res = parseAllowlistText(text);
    expect(res.entries).toEqual([
      { address: ADDR_1, maxAllocation: 2 },
      { address: ADDR_2, maxAllocation: null },
    ]);
    expect(res.duplicateCount).toBe(1);
    expect(res.invalidLines).toHaveLength(2);
    expect(isValidParano1dAddress(ADDR_1)).toBe(true);
    expect(isValidParano1dAddress("0x1234")).toBe(false);
  });

  it("formats countdown strings cleanly across days, hours, minutes, and zero", () => {
    const now = 1_000_000;
    expect(formatCountdown(now - 1000, now)).toBe("00:00");
    expect(formatCountdown(now, now)).toBe("00:00");
    expect(formatCountdown(now + 45_000, now)).toBe("00:45");
    expect(formatCountdown(now + 3_725_000, now)).toBe("01:02:05");
    expect(formatCountdown(now + 90_061_000, now)).toBe("1d 01h 01m 01s");
  });

  it("parses and formats launchpad hash routes", () => {
    expect(parseLaunchpadHash("")).toEqual({ stage: "drops" });
    expect(parseLaunchpadHash("#")).toEqual({ stage: "drops" });
    expect(parseLaunchpadHash("#/")).toEqual({ stage: "drops" });
    expect(parseLaunchpadHash("#/studio")).toEqual({ stage: "studio" });
    expect(parseLaunchpadHash("#/generate")).toEqual({ stage: "generate" });
    expect(parseLaunchpadHash("#/launch")).toEqual({ stage: "launch" });
    expect(parseLaunchpadHash("#/drops")).toEqual({ stage: "drops" });
    expect(parseLaunchpadHash(`#/drops/${COL_ID}`)).toEqual({
      stage: "drops",
      collectionId: COL_ID,
    });
    expect(parseLaunchpadHash(`#/drops/${COL_ID}/`)).toEqual({
      stage: "drops",
      collectionId: COL_ID,
    });
    expect(parseLaunchpadHash("#/drops/not-a-hash")).toEqual({ stage: "drops" });
    expect(parseLaunchpadHash("#/unknown")).toEqual({ stage: "drops" });
    expect(formatLaunchpadHash({ stage: "drops", collectionId: COL_ID })).toBe(
      `#/drops/${COL_ID}`,
    );
    expect(formatLaunchpadHash({ stage: "launch" })).toBe("#/launch");
  });
});
