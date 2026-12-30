import { PARANOID_TIP_CHANGED_CODE } from "@pylon-launchpad/shared";
import {
  deriveAddress,
  deriveAddressFromMaster,
  fieldsAddress,
  init as initWasm,
  operationPages,
  operationReview,
  type HoldingView,
  type NativeClientPlan,
  type ProverClient,
} from "parano1d-prover-wasm";
import type { CallRpcFn } from "../launch/rpc.js";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AddressFormatError,
  BASE_FEE_MICRONOID,
  INPUT_FEE_MICRONOID,
  NATIVE_CREATION_TAG,
  OUTPUT_FEE_MICRONOID,
  PAGED_SPEND_END_BIT,
  PAGED_SPEND_START_BIT,
  TX_BODY_WIRE_SIZE,
  WALLET_MAX_INPUTS,
  beginProving,
  calculateBalanceFromSlots,
  closeWallet,
  computeMaxSendableMicronoid,
  decodeParanoidAddress,
  decodeTxPage,
  encodeParanoidAddress,
  encodeParanoidAddressFromFields,
  encodeTxPages,
  endProving,
  estimateConsensusFeeMicronoid,
  fetchAllNativeHoldings,
  fetchFeeEstimateDetailed,
  fetchSlotsByOwner,
  fetchVerifiedHoldings,
  generateQrMatrix,
  generateWallet,
  getSecretSnapshot,
  getWalletAuthParams,
  groupAndFilterVerifiedHoldings,
  isSpendableCoinSlot,
  isValidParanoidAddress,
  lockAndWipe,
  normalizeParanoidAddress,
  openWallet,
  prepareTransferOperation,
  provePreparedTransfer,
  renderQrSvg,
  selectSlotsLargestFirst,
  setActiveTab,
  submitAndPollTxIntent,
  submitTransferNft,
  switchAddressIndex,
  unlockWithSecret,
  validateAddressRemote,
  walletStore,
  type WalletSlot,
} from "./index.js";

const mockProverState = vi.hoisted(() => ({
  disposeCalls: 0,
  client: null as unknown as ProverClient,
}));

vi.mock("../prover.js", () => ({
  getProverClient: async () => mockProverState.client,
  disposeProverWorker: () => {
    mockProverState.disposeCalls += 1;
  },
}));

const EPOCH_ANCHOR = "aa".repeat(32);
const SECRET_HEX_A = "11".repeat(32);
const SECRET_HEX_B = "22".repeat(32);
const COL_A = "cc".repeat(32);
const COL_B = "dd".repeat(32);
const META_1 = "01".repeat(32);
const META_2 = "02".repeat(32);
const META_3 = "03".repeat(32);

let addrA = "";
let addrB = "";

beforeAll(async () => {
  await initWasm();
  addrA = deriveAddress(SECRET_HEX_A);
  addrB = deriveAddress(SECRET_HEX_B);
});

beforeEach(() => {
  mockProverState.disposeCalls = 0;
  mockProverState.client = {
    generateSecret: vi.fn(async () => new Uint8Array(32).fill(0x5a)),
    deriveAddress: vi.fn(async (s: Uint8Array | string) => deriveAddress(s)),
    deriveAddressFromMaster: vi.fn(async (m: Uint8Array | string, idx = 0) =>
      deriveAddressFromMaster(m, idx),
    ),
    operationPages: vi.fn(async (op) => operationPages(op)),
    operationReview: vi.fn(async (op) => operationReview(op)),
    proveOperation: vi.fn(async () => ({
      intent_kind: "spend" as const,
      txid: "ab".repeat(32),
      authority: addrA,
      authorized_intent_hex: "a30100",
      proving_ms: 42,
    })),
    prepareOperationFromMaster: vi.fn(async () => 7),
    beginPrepared: vi.fn(async () => ({
      pending_id: 9,
      job_bytes: new Uint8Array([1, 2, 3]),
    })),
    proveJob: vi.fn(async () => new Uint8Array([4, 5, 6])),
    finishPending: vi.fn(async () => new Uint8Array([0xa3, 0x01, 0x00])),
    dropHandle: vi.fn(async () => true),
    proveNativeIntent: vi.fn(async () => ({
      intent_id: "ef".repeat(32),
      plan_id: "fe".repeat(32),
      owner: addrA,
      intent_kind: "operation" as const,
      authorized_intent_hex: `4e4f49444e543231${"00".repeat(32)}`,
      authorization_bytes_len: 40,
      owner_authorization_version: 4,
      proving_ms: 55,
    })),
    proveNativeIntentFromMaster: vi.fn(async () => ({
      intent_id: "de".repeat(32),
      plan_id: "ed".repeat(32),
      owner: addrA,
      intent_kind: "operation" as const,
      authorized_intent_hex: `4e4f49444e543231${"11".repeat(32)}`,
      authorization_bytes_len: 40,
      owner_authorization_version: 4,
      proving_ms: 61,
    })),
  } as unknown as ProverClient;

  lockAndWipe();
  closeWallet();
  mockProverState.disposeCalls = 0;
});

describe("bech32m Parano1d addresses", () => {
  it("round-trips WASM-derived addresses and matches fieldsAddress", () => {
    const decodedA = decodeParanoidAddress(addrA);
    expect(decodedA.byteLength).toBe(32);
    expect(encodeParanoidAddress(decodedA)).toBe(addrA);
    expect(isValidParanoidAddress(addrA)).toBe(true);
    expect(normalizeParanoidAddress(addrA.toUpperCase())).toBe(addrA);
    expect(normalizeParanoidAddress(`  ${addrA}  `)).toBe(addrA);

    const f0 = new Uint8Array(16).map((_, i) => i + 1);
    const f1 = new Uint8Array(16).map((_, i) => i + 17);
    expect(encodeParanoidAddressFromFields(f0, f1)).toBe(fieldsAddress(f0, f1));
  });

  it("rejects mixed case, bad checksum, wrong HRP, and wrong lengths", () => {
    const mixed = addrA.slice(0, 4).toUpperCase() + addrA.slice(4);
    expect(() => decodeParanoidAddress(mixed)).toThrow(AddressFormatError);

    const flippedLast =
      addrA.slice(0, -1) + (addrA.endsWith("q") ? "p" : "q");
    expect(() => decodeParanoidAddress(flippedLast)).toThrow(AddressFormatError);

    expect(isValidParanoidAddress("bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4")).toBe(
      false,
    );
    expect(isValidParanoidAddress("not-an-address")).toBe(false);
    expect(isValidParanoidAddress("")).toBe(false);
    expect(() => encodeParanoidAddress(new Uint8Array(31))).toThrow(AddressFormatError);
    expect(() => encodeParanoidAddressFromFields(new Uint8Array(15), new Uint8Array(16))).toThrow(
      AddressFormatError,
    );
  });
});

describe("Tx8x2 323-byte wire encoder & WASM cross-check", () => {
  it("encodes a single-page spend verified by parano1d-prover-wasm", () => {
    const fee = estimateConsensusFeeMicronoid(1, 2);
    expect(fee).toBe(BASE_FEE_MICRONOID + INPUT_FEE_MICRONOID + OUTPUT_FEE_MICRONOID * 2n);

    const encoded = encodeTxPages({
      epoch_anchor: EPOCH_ANCHOR,
      input_owner: addrA,
      fee_micronoid: fee,
      inputs: [{ slot_index: 12, amount_micronoid: 1_000_000n, creation_id: 7n }],
      outputs: [
        { slot_index: 900, amount_micronoid: 400_000n, owner: addrB },
        { slot_index: 901, amount_micronoid: 1_000_000n - 400_000n - fee, owner: addrA },
      ],
    });

    expect(encoded.pageCount).toBe(1);
    expect(encoded.totalBytes).toBe(TX_BODY_WIRE_SIZE);

    const page = decodeTxPage(encoded.pagesBytes[0]!);
    expect(page.epochAnchorHex).toBe(EPOCH_ANCHOR);
    expect(page.feeMicronoid).toBe(fee);
    expect(page.validityBitmap).toBe(
      (1 << 0) | (1 << 8) | (1 << 9) | PAGED_SPEND_START_BIT | PAGED_SPEND_END_BIT,
    );
    expect(page.isCoinbase).toBe(false);
    expect(page.inputs[0]).toEqual({
      slot_index: 12,
      amount_micronoid: 1_000_000n,
      creation_id: 7n,
    });
    // Dead inputs zeroed
    for (let i = 1; i < 8; i += 1) {
      expect(page.inputs[i]).toEqual({
        slot_index: 0,
        amount_micronoid: 0n,
        creation_id: 0n,
      });
    }

    const op = { pages_hex: encoded.pagesHex };
    const pagesResult = operationPages(op);
    expect(pagesResult.page_count).toBe(1);
    expect(pagesResult.total_bytes).toBe(TX_BODY_WIRE_SIZE);

    const review = operationReview(op);
    expect(review.kind).toBe("payment");
    expect(review.authority).toBe(addrA);
    expect(review.fee_micronoid).toBe(fee.toString(10));
    expect(review.inputs).toBe(1);
    expect(review.outputs).toHaveLength(2);
    expect(review.outputs[0]?.address).toBe(addrB);
    expect(review.outputs[0]?.amount_micronoid).toBe("400000");
    expect(review.outputs[1]?.address).toBe(addrA);
  });

  it("encodes multi-page spends (10 inputs, 3 outputs → 2 pages) matching WASM", () => {
    const inputs = Array.from({ length: 10 }, (_, i) => ({
      slot_index: 100 + i,
      amount_micronoid: 50_000n,
      creation_id: BigInt(10 + i),
    }));
    const fee = estimateConsensusFeeMicronoid(10, 3);
    const totalIn = 500_000n;
    const outputs = [
      { slot_index: 5000, amount_micronoid: 200_000n, owner: addrB },
      { slot_index: 5001, amount_micronoid: 150_000n, owner: addrB },
      { slot_index: 5002, amount_micronoid: totalIn - 350_000n - fee, owner: addrA },
    ];

    const encoded = encodeTxPages({
      epoch_anchor: EPOCH_ANCHOR,
      input_owner: addrA,
      fee_micronoid: fee,
      inputs,
      outputs,
    });

    expect(encoded.pageCount).toBe(2);
    expect(encoded.totalBytes).toBe(TX_BODY_WIRE_SIZE * 2);

    const p0 = decodeTxPage(encoded.pagesBytes[0]!);
    const p1 = decodeTxPage(encoded.pagesBytes[1]!);

    // Page 0 has START, not END, and carries the full fee
    expect(Boolean(p0.validityBitmap & PAGED_SPEND_START_BIT)).toBe(true);
    expect(Boolean(p0.validityBitmap & PAGED_SPEND_END_BIT)).toBe(false);
    expect(p0.feeMicronoid).toBe(fee);

    // Page 1 has END, not START, and fee MUST be 0
    expect(Boolean(p1.validityBitmap & PAGED_SPEND_START_BIT)).toBe(false);
    expect(Boolean(p1.validityBitmap & PAGED_SPEND_END_BIT)).toBe(true);
    expect(p1.feeMicronoid).toBe(0n);

    const op = { pages_hex: encoded.pagesHex };
    const pagesResult = operationPages(op);
    expect(pagesResult.page_count).toBe(2);
    const review = operationReview(op);
    expect(review.inputs).toBe(10);
    expect(review.outputs).toHaveLength(3);
    expect(review.fee_micronoid).toBe(fee.toString(10));
  });

  it("rejects duplicate slots, input/output overlap, balance mismatch, and empty inputs", () => {
    expect(() =>
      encodeTxPages({
        epoch_anchor: EPOCH_ANCHOR,
        input_owner: addrA,
        fee_micronoid: 6500n,
        inputs: [],
        outputs: [{ slot_index: 5, amount_micronoid: 1n, owner: addrB }],
      }),
    ).toThrow(/at least 1 live input/i);

    expect(() =>
      encodeTxPages({
        epoch_anchor: EPOCH_ANCHOR,
        input_owner: addrA,
        fee_micronoid: 5000n,
        inputs: [
          { slot_index: 1, amount_micronoid: 10000n, creation_id: 1n },
          { slot_index: 1, amount_micronoid: 10000n, creation_id: 2n },
        ],
        outputs: [{ slot_index: 9, amount_micronoid: 15000n, owner: addrB }],
      }),
    ).toThrow(/duplicate input/i);

    expect(() =>
      encodeTxPages({
        epoch_anchor: EPOCH_ANCHOR,
        input_owner: addrA,
        fee_micronoid: 5000n,
        inputs: [{ slot_index: 7, amount_micronoid: 20000n, creation_id: 1n }],
        outputs: [{ slot_index: 7, amount_micronoid: 15000n, owner: addrB }],
      }),
    ).toThrow(/overlap/i);

    expect(() =>
      encodeTxPages({
        epoch_anchor: EPOCH_ANCHOR,
        input_owner: addrA,
        fee_micronoid: 5000n,
        inputs: [{ slot_index: 7, amount_micronoid: 20000n, creation_id: 1n }],
        outputs: [{ slot_index: 8, amount_micronoid: 14999n, owner: addrB }],
      }),
    ).toThrow(/balance mismatch/i);
  });
});

describe("coin selection, fee/change, and MAX math", () => {
  const sampleSlots: WalletSlot[] = [
    { slot_index: 1, amount_micronoid: "100000", creation_id: "1" },
    { slot_index: 2, amount_micronoid: "500000", creation_id: "2" },
    { slot_index: 3, amount_micronoid: "250000", creation_id: "3" },
    // Native asset slot (MUST be skipped)
    { slot_index: 4, amount_micronoid: "9999999", creation_id: NATIVE_CREATION_TAG.toString(10) },
    // Reserved slot (MUST be skipped)
    { slot_index: 5, amount_micronoid: "8888888", creation_id: "5", reserved: true },
    // Locked slot at height 100 (MUST be skipped)
    { slot_index: 6, amount_micronoid: "7777777", creation_id: "6", unlock_height: 150 },
  ];

  it("excludes native, reserved, and timelocked slots", () => {
    expect(isSpendableCoinSlot(sampleSlots[0]!, 100)).toBe(true);
    expect(isSpendableCoinSlot(sampleSlots[3]!, 100)).toBe(false);
    expect(isSpendableCoinSlot(sampleSlots[4]!, 100)).toBe(false);
    expect(isSpendableCoinSlot(sampleSlots[5]!, 100)).toBe(false);
    expect(isSpendableCoinSlot(sampleSlots[5]!, 150)).toBe(true);

    const bal = calculateBalanceFromSlots(sampleSlots, 100);
    expect(bal.spendableBalanceMicronoid).toBe(850_000n);
  });

  it("selects largest-first and handles exact 1-output vs 2-output change", () => {
    // Largest slot is 500_000. Fee for (1, 1) = 5800. Exact send = 494_200.
    const exact = selectSlotsLargestFirst({
      slots: sampleSlots,
      sendAmountMicronoid: 494_200n,
      tipHeight: 100,
    });
    expect(exact.selected.map((s) => s.slot_index)).toEqual([2]);
    expect(exact.outputCount).toBe(1);
    expect(exact.changeMicronoid).toBe(0n);
    expect(exact.feeMicronoid).toBe(5_800n);

    // Send 400_000 → single slot 2 (500_000), 2 outputs, fee = 6500, change = 93_500.
    const withChange = selectSlotsLargestFirst({
      slots: sampleSlots,
      sendAmountMicronoid: 400_000n,
      tipHeight: 100,
    });
    expect(withChange.selected.map((s) => s.slot_index)).toEqual([2]);
    expect(withChange.outputCount).toBe(2);
    expect(withChange.feeMicronoid).toBe(6_500n);
    expect(withChange.changeMicronoid).toBe(93_500n);

    // Send 600_000 → slots 2 + 3 (750_000), 2 outputs, fee = 6600, change = 143_400.
    const multi = selectSlotsLargestFirst({
      slots: sampleSlots,
      sendAmountMicronoid: 600_000n,
      tipHeight: 100,
    });
    expect(multi.selected.map((s) => s.slot_index)).toEqual([2, 3]);
    expect(multi.feeMicronoid).toBe(6_600n);
    expect(multi.changeMicronoid).toBe(143_400n);
  });

  it("computes MAX sendable respecting 1-output fee and 504-input cap", () => {
    const max = computeMaxSendableMicronoid({ slots: sampleSlots, tipHeight: 100 });
    // 3 spendable inputs, 1 output → fee = 5000 + 300 + 700 = 6000
    expect(max.feeMicronoid).toBe(6_000n);
    expect(max.maxSendableMicronoid).toBe(850_000n - 6_000n);

    const manySlots: WalletSlot[] = Array.from({ length: 520 }, (_, i) => ({
      slot_index: i + 1,
      amount_micronoid: "10000",
      creation_id: String(i + 1),
    }));
    const capped = computeMaxSendableMicronoid({ slots: manySlots });
    expect(capped.selected).toHaveLength(WALLET_MAX_INPUTS);
  });

  it("prepares, proves (spend & master), and polls transfer end-to-end", async () => {
    const rpc = vi.fn(async (method: string, params?: unknown[]) => {
      if (method === "paranoid_estimateFeeDetailed") {
        const [nIn, nOut] = params as [number, number];
        const fee = estimateConsensusFeeMicronoid(nIn, nOut);
        return {
          consensus_min_micronoid: fee.toString(10),
          relay_min_micronoid: fee.toString(10),
          growth_price_micronoid: "0",
        };
      }
      if (method === "paranoid_getEpochAnchor") return EPOCH_ANCHOR;
      if (method === "paranoid_getSlotHints") return [2, 9001, 9002, 9003]; // includes overlap `2`!
      if (method === "paranoid_validateAddress") return { valid: true, address: addrB };
      if (method === "paranoid_submitTxIntent") return { txid: "ab".repeat(32) };
      if (method === "paranoid_getTx") {
        return { txid: "ab".repeat(32), height: 42, block_hash: "cd".repeat(32), confirmed: true };
      }
      throw new Error(`Unexpected RPC: ${method}`);
    }) as unknown as CallRpcFn;

    const feeEst = await fetchFeeEstimateDetailed(1, 2, rpc);
    expect(feeEst.feeMicronoid).toBe("6500");
    expect((await validateAddressRemote(addrB, rpc)).valid).toBe(true);
    expect((await validateAddressRemote("invalid", rpc)).valid).toBe(false);

    const prepared = await prepareTransferOperation({
      sender: addrA,
      recipient: addrB,
      amountMicronoid: 200_000n,
      slots: sampleSlots,
      tipHeight: 100,
      prover: mockProverState.client,
      callRpcFn: rpc,
    });
    expect(prepared.outputs.map((o) => o.slot_index)).toEqual([9001, 9002]); // skipped colliding slot 2
    expect(prepared.changeMicronoid).toBe("293500");

    const spendProved = await provePreparedTransfer({
      operation: prepared.operation,
      auth: { mode: "spend", secret: new Uint8Array(32).fill(0x11), addressIndex: 0, address: addrA },
      prover: mockProverState.client,
    });
    expect(spendProved.authorizedIntentHex).toBe("a30100");
    expect(mockProverState.client.proveOperation).toHaveBeenCalledTimes(1);

    const masterProved = await provePreparedTransfer({
      operation: prepared.operation,
      auth: { mode: "master", secret: new Uint8Array(32).fill(0x11), addressIndex: 3, address: addrA },
      prover: mockProverState.client,
    });
    expect(masterProved.authorizedIntentHex).toBe("a30100");
    expect(mockProverState.client.prepareOperationFromMaster).toHaveBeenCalledTimes(1);
    expect(mockProverState.client.beginPrepared).toHaveBeenCalledTimes(1);
    expect(mockProverState.client.proveJob).toHaveBeenCalledTimes(1);
    expect(mockProverState.client.finishPending).toHaveBeenCalledTimes(1);

    // Ensure handle is always dropped on master proving failure
    (mockProverState.client.proveJob as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error("prove failed"),
    );
    await expect(
      provePreparedTransfer({
        operation: prepared.operation,
        auth: { mode: "master", secret: new Uint8Array(32).fill(0x11), addressIndex: 0, address: addrA },
        prover: mockProverState.client,
      }),
    ).rejects.toThrow("prove failed");
    expect(mockProverState.client.dropHandle).toHaveBeenCalledWith(9);

    const submitted = await submitAndPollTxIntent({
      authorizedIntentHex: spendProved.authorizedIntentHex,
      provingMs: spendProved.provingMs,
      callRpcFn: rpc,
      pollIntervalMs: 0,
    });
    expect(submitted.confirmed).toBe(true);
    expect(submitted.height).toBe(42);
  });
});

describe("holdings discovery, grouping, and transfer_nft", () => {
  it("paginates holdings and parses slots cleanly", async () => {
    const rpc = vi.fn(async (method: string, params?: unknown[]) => {
      if (method === "paranoid_getSlotsByOwner") {
        return [
          { slot_index: 1, amount: "1000000", creation_id: "1" },
          { slot_index: 2, amount_micronoid: "500000", creation_id: "2" },
        ];
      }
      if (method === "paranoid_getNativeHoldings") {
        const cursor = params?.[1];
        if (!cursor) {
          return {
            height: 10,
            block_hash: "aa".repeat(32),
            holdings: [{ primary: { opening_hex: "00", root: "r1", kind: 5, slot_index: 10, amount_micronoid: "100000", creation_id: "1" } }],
            next: { owner: addrA, height: 10, block_hash: "aa".repeat(32), after_root: "r1", from_slot: 10 },
          };
        }
        return {
          height: 10,
          block_hash: "aa".repeat(32),
          items: [{ primary: { opening_hex: "00", root: "r2", kind: 5, slot_index: 11, amount_micronoid: "100000", creation_id: "2" } }],
          next: null,
        };
      }
      throw new Error(`Unexpected RPC: ${method}`);
    }) as unknown as CallRpcFn;

    const slotsRes = await fetchSlotsByOwner(addrA, { callRpcFn: rpc });
    expect(slotsRes.balanceMicronoid).toBe(1_500_000n);

    const holdingsRes = await fetchAllNativeHoldings(addrA, { callRpcFn: rpc, limit: 1 });
    expect(holdingsRes.rawItems).toHaveLength(2);
    expect(rpc).toHaveBeenCalledWith("paranoid_getNativeHoldings", [addrA, null, 1]);
  });

  it("filters to nft/listing, merges listing state, and groups by collection_id", () => {
    const views: HoldingView[] = [
      {
        type: "nft",
        collection_id: COL_A,
        serial: "2",
        owner: addrA,
        metadata_hash: META_2,
        root: "r2",
        sequence: "2",
        unlock_height: "0",
        reserved: false,
      },
      {
        type: "nft",
        collection_id: COL_A,
        serial: "1",
        owner: addrA,
        metadata_hash: META_1,
        root: "r1",
        sequence: "1",
        unlock_height: "0",
        reserved: false,
      },
      {
        type: "listing",
        collection_id: COL_A,
        serial: "1",
        seller: addrA,
        ask_micronoid: "2500000",
        expiry_height: "999",
        metadata_hash: META_1,
        root: "l1",
        sequence: "3",
        unlock_height: "0",
        reserved: false,
      },
      {
        type: "nft",
        collection_id: COL_B,
        serial: "1",
        owner: addrA,
        metadata_hash: META_3,
        root: "r3",
        sequence: "4",
        unlock_height: "0",
        reserved: false,
      },
      // Non-NFT view (MUST be filtered out)
      {
        type: "token",
        asset_id: "ff".repeat(32),
        owner: addrA,
        units: "100",
        root: "t1",
        sequence: "5",
        unlock_height: "0",
        reserved: false,
      },
    ];

    const imgHash1 = "a1".repeat(32);
    const meta = new Map([
      [META_1, { name: "Sunny Bots #1", description: "First bot", image: imgHash1 }],
      [META_2, { name: "Sunny Bots #2" }],
    ]);

    const grouped = groupAndFilterVerifiedHoldings(views, meta);
    expect(grouped.nfts).toHaveLength(3);
    expect(grouped.listings).toHaveLength(1);
    expect(grouped.collections).toHaveLength(2);
    expect(grouped.collections[0]?.collectionId).toBe(COL_A);
    expect(grouped.collections[0]?.name).toBe("Sunny Bots");
    expect(grouped.collections[0]?.imageUrl).toBe(`/api/media/images/${imgHash1}.png`);
    expect(grouped.collections[0]?.listedCount).toBe(1);
    expect(grouped.collections[0]?.items[0]?.serial).toBe("1");
    expect(grouped.collections[0]?.items[0]?.imageUrl).toBe(`/api/media/images/${imgHash1}.png`);
    expect(grouped.collections[0]?.items[0]?.listed).toBe(true);
    expect(grouped.collections[0]?.items[0]?.askMicronoid).toBe("2500000");
    // Missing manifest image must NOT fall back to metadata hash URL
    expect(grouped.collections[0]?.items[1]?.imageUrl).toBe("");
    expect(grouped.collections[1]?.items[0]?.imageUrl).toBe("");
  });

  it("extracts image.hash from parano1d-media MediaManifest objects in fetchVerifiedHoldings", async () => {
    const imgHash = "b2".repeat(32);
    const nftView: HoldingView = {
      type: "nft",
      collection_id: COL_A,
      serial: "1",
      owner: addrA,
      metadata_hash: META_1,
      root: "r1",
      sequence: "1",
      unlock_height: "0",
      reserved: false,
    };
    const proverWithInspect = {
      ...mockProverState.client,
      inspectItems: vi.fn(async () => [nftView]),
    } as unknown as ProverClient;
    const rpc = vi.fn(async () => ({
      height: 10,
      block_hash: "aa".repeat(32),
      items: [
        {
          primary: {
            opening_hex: "00",
            root: "r1",
            kind: 5,
            slot_index: 10,
            amount_micronoid: "100000",
            creation_id: "1",
          },
        },
      ],
      next: null,
    })) as unknown as CallRpcFn;
    const fetchMock = vi.fn(async (url: string) => {
      expect(url).toBe(`/api/media/metadata/${META_1}.json`);
      return new Response(
        JSON.stringify({
          schema: 1,
          kind: "nft",
          name: "Manifest Bot #1",
          description: "Verified image hash",
          image: {
            hash: imgHash,
            media_type: "image/png",
            width: 512,
            height: 512,
            bytes: 1234,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const snap = await fetchVerifiedHoldings(addrA, {
      prover: proverWithInspect,
      callRpcFn: rpc,
      fetchImpl: fetchMock,
    });
    expect(snap.nfts).toHaveLength(1);
    expect(snap.nfts[0]?.imageUrl).toBe(`/api/media/images/${imgHash}.png`);
    expect(snap.collections[0]?.imageUrl).toBe(`/api/media/images/${imgHash}.png`);
  });

  it("retries transfer_nft on -32041 tip_changed up to 3 times", async () => {
    let submitAttempts = 0;
    const mockPlan: NativeClientPlan = {
      schema_version: 1,
      plan_id: "11".repeat(32),
      intent_id: "ef".repeat(32),
      owner: addrA,
      candidate_height: 10,
      parent_header_hex: "00".repeat(212),
      chain_id: "testnet",
      epoch_anchor: EPOCH_ANCHOR,
      owner_authorization_version: 4,
      intent_kind: "operation",
      unsigned_intent_hex: "00",
      review: {
        parent_hash: "22".repeat(32),
        state_root: "33".repeat(32),
        request: {
          action: "transfer_nft",
          collection_id: COL_A,
          serial: "1",
          recipient: addrB,
        },
        fee_micronoid: "100000",
        fee_limit_micronoid: "100000",
        noid_debit_micronoid: "100000",
        noid_credit_micronoid: "0",
        reserve_deposit_micronoid: null,
        initial_buy_cost_micronoid: null,
        redemption_micronoid: null,
        quoted_output: null,
        minimum_output: null,
        valid_until: null,
        asset_id: null,
        collection_id: COL_A,
        serial: "1",
        last_serial: null,
        input_count: 1,
        output_count: 1,
        pending_quote: null,
      },
    };

    const rpc = vi.fn(async (method: string) => {
      if (method === "paranoid_prepareNativeIntent") return mockPlan;
      if (method === "paranoid_submitTxIntent") {
        submitAttempts += 1;
        if (submitAttempts < 3) {
          throw { code: PARANOID_TIP_CHANGED_CODE, message: "tip changed" };
        }
        return { txid: "ef".repeat(32) };
      }
      if (method === "paranoid_getTx") {
        return { txid: "ef".repeat(32), height: 12, confirmed: true };
      }
      throw new Error(`Unexpected RPC: ${method}`);
    }) as unknown as CallRpcFn;

    const result = await submitTransferNft({
      collectionId: COL_A,
      serial: "1",
      recipient: addrB,
      auth: { mode: "spend", secret: new Uint8Array(32).fill(0x11), addressIndex: 0, address: addrA },
      prover: mockProverState.client,
      callRpcFn: rpc,
      pollIntervalMs: 0,
    });

    expect(result.confirmed).toBe(true);
    expect(result.attempts).toBe(3);
    expect(submitAttempts).toBe(3);
  });
});

describe("QR code generator", () => {
  it("generates a valid Version 4-M matrix and crisp SVG for an o1… address", () => {
    expect(addrA.length).toBeGreaterThanOrEqual(58);
    expect(addrA.length).toBeLessThanOrEqual(62);
    const matrix = generateQrMatrix(addrA);
    expect(matrix.version).toBe(4);
    expect(matrix.size).toBe(33);
    // Top-left finder corners must be dark
    expect(matrix.modules[0]?.[0]).toBe(true);
    expect(matrix.modules[6]?.[0]).toBe(true);
    expect(matrix.modules[0]?.[6]).toBe(true);
    expect(matrix.modules[1]?.[1]).toBe(false);
    // Dark module at (8, size - 8)
    expect(matrix.modules[matrix.size - 8]?.[8]).toBe(true);

    const svg = renderQrSvg(addrA, { size: 220, title: "Receive QR" });
    expect(svg).toContain('shape-rendering="crispEdges"');
    expect(svg).toContain('viewBox="0 0 41 41"');
    expect(svg).toContain('width="220" height="220"');
    expect(svg).toContain("<path ");
    expect(svg).toContain("</svg>");
    expect(svg).toContain("Receive QR");
  });

  it("throws on empty or oversized input", () => {
    expect(() => generateQrMatrix("")).toThrow();
    expect(() => generateQrMatrix("a".repeat(300))).toThrow();
  });
});

describe("wallet store state, guards, and lock/wipe invariants", () => {
  it("manages drawer state, unlock/generate, master index switching, and lockAndWipe", async () => {
    openWallet("send");
    expect(walletStore.open).toBe(true);
    expect(walletStore.activeTab).toBe("send");

    const backup = await generateWallet("master", 0);
    expect(backup.secretHex).toBe("5a".repeat(32));
    expect(backup.address).toBe(deriveAddressFromMaster("5a".repeat(32), 0));
    expect(walletStore.unlocked).toBe(true);
    expect(walletStore.mode).toBe("master");

    const idx1Addr = await switchAddressIndex(1);
    expect(idx1Addr).toBe(deriveAddressFromMaster("5a".repeat(32), 1));
    expect(walletStore.address).toBe(idx1Addr);
    expect(walletStore.addressIndex).toBe(1);

    // Defensive snapshots return copies without mutating internal state
    const snap = getSecretSnapshot();
    expect(snap).not.toBeNull();
    snap![0] = 0x00;
    const auth = getWalletAuthParams();
    expect(auth?.secret[0]).toBe(0x5a);
    auth!.secret.fill(0);

    // Proving guard blocks tab switching & HD index switching
    beginProving("Sending NOID…");
    expect(walletStore.isProving).toBe(true);
    setActiveTab("nfts");
    expect(walletStore.activeTab).toBe("send");
    await expect(switchAddressIndex(2)).rejects.toThrow(/proof is in progress/i);
    endProving();

    setActiveTab("nfts");
    expect(walletStore.activeTab).toBe("nfts");

    lockAndWipe();
    expect(walletStore.unlocked).toBe(false);
    expect(walletStore.address).toBeNull();
    expect(walletStore.balanceMicronoid).toBe(0n);
    expect(walletStore.slots).toEqual([]);
    expect(walletStore.nfts).toEqual([]);
    expect(getSecretSnapshot()).toBeNull();
    expect(getWalletAuthParams()).toBeNull();
    expect(mockProverState.disposeCalls).toBe(1);

    // Spend mode unlock works and blocks HD switching
    const info = await unlockWithSecret(SECRET_HEX_A, "spend");
    expect(info.address).toBe(addrA);
    await expect(switchAddressIndex(1)).rejects.toThrow(/master HD mode/i);
  });
});
