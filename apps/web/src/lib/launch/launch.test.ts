import {
  NFT_BATCH_LIMIT,
  PARANO1D_PROTOCOL_VERSION,
  PARANOID_TIP_CHANGED_CODE,
  PYLON_RPC_ERROR_CODES,
} from "@pylon-launchpad/shared";
import { unzipSync } from "fflate";
import type { NativeClientPlan, ProveResult } from "parano1d-prover-wasm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GeneratedAssetPack } from "../generator/types.js";
import {
  RpcClientError,
  assertNoSecretFields,
  buildLaunchQueueSteps,
  buildLocalBackupZip,
  buildMediaPublishPayload,
  bytesToHexLower,
  canonicalNativeRequest,
  chunkMetadataHashes,
  clearLaunchSession,
  constructAndVerifyReceipt,
  fetchChainStatus,
  formatMicronoidToNoid,
  loadLatestLaunchSession,
  parseNoidToMicronoid,
  parseSecretHexToBytes,
  publishMediaItem,
  resetInMemorySessionStoreForTests,
  retryPendingPublishes,
  runLaunchQueue,
  saveLaunchSession,
  toProverOperationPlan,
  validateAddressIndexInput,
  wipeBytes,
  type LaunchSessionSnapshot,
  type MediaAssetBytes,
  type MediaPublishRecord,
  type WalletCredentials,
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

const VALID_SECRET_HEX = "ab".repeat(32);
const HASH_COL = "11".repeat(32);
const HASH_NFT_1 = "22".repeat(32);
const HASH_NFT_2 = "33".repeat(32);
const VALID_INTENT_HEX = `4e4f49444e543231${"00".repeat(32)}`;
const MOCK_RECEIPT_BYTES = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
const MOCK_RECEIPT_HEX = bytesToHexLower(MOCK_RECEIPT_BYTES);

const MOCK_WALLET: WalletCredentials = {
  mode: "master",
  secret: new Uint8Array(32).fill(0xab),
  addressIndex: 0,
  address: "o1qqqqqqqqqqqqqqqqqqqq",
};

function makeMockPlan(
  request: NativeClientPlan["review"]["request"],
  collectionId: string | null = "col_123",
): NativeClientPlan {
  return {
    schema_version: 1,
    plan_id: "a".repeat(64),
    intent_id: "b".repeat(64),
    owner: MOCK_WALLET.address,
    candidate_height: 280_001,
    parent_header_hex: "0".repeat(424),
    chain_id: "c".repeat(64),
    epoch_anchor: "d".repeat(64),
    owner_authorization_version: 4,
    intent_kind: "operation",
    unsigned_intent_hex: VALID_INTENT_HEX,
    review: {
      parent_hash: "e".repeat(64),
      state_root: "f".repeat(64),
      request,
      fee_micronoid: "100000",
      fee_limit_micronoid: "150000",
      noid_debit_micronoid: "100000",
      noid_credit_micronoid: "0",
      reserve_deposit_micronoid: null,
      initial_buy_cost_micronoid: null,
      redemption_micronoid: null,
      quoted_output: null,
      minimum_output: null,
      valid_until: null,
      asset_id: null,
      collection_id: collectionId,
      serial: null,
      last_serial: null,
      input_count: 1,
      output_count: 1,
      pending_quote: null,
    },
  };
}

function makeMockProveResult(plan: NativeClientPlan): ProveResult {
  return {
    intent_id: plan.intent_id,
    plan_id: plan.plan_id,
    owner: plan.owner,
    intent_kind: "operation",
    authorized_intent_hex: VALID_INTENT_HEX,
    authorization_bytes_len: 128,
    owner_authorization_version: 4,
    proving_ms: 42,
  };
}

beforeEach(() => {
  resetInMemorySessionStoreForTests();
});

describe("wallet helpers", () => {
  it("parses/wipes secret bytes and validates NOID amounts & address index", () => {
    const bytes = parseSecretHexToBytes(`0x${VALID_SECRET_HEX}`);
    expect(bytes.byteLength).toBe(32);
    wipeBytes(bytes);
    expect(bytes.every((b) => b === 0)).toBe(true);

    expect(() => parseSecretHexToBytes("super-secret")).toThrow();
    try {
      parseSecretHexToBytes("super-secret");
    } catch (err) {
      expect(String(err)).not.toContain("super-secret");
    }

    expect(parseNoidToMicronoid("2.5")).toBe("2500000");
    expect(formatMicronoidToNoid("2500000")).toBe("2.5");
    expect(() => parseNoidToMicronoid("0")).toThrow();
    expect(validateAddressIndexInput(99_999)).toBe(99_999);
    expect(() => validateAddressIndexInput(100_000)).toThrow();
  });
});

describe("persistence & strict secret guard", () => {
  it("saves/loads sessions safely and rejects any forbidden secret field", async () => {
    const snapshot: LaunchSessionSnapshot = {
      id: "sess-1",
      collectionName: "Bots",
      collectionMetadataHash: HASH_COL,
      editions: [
        {
          edition: 1,
          name: "Bot #1",
          metadataHash: HASH_NFT_1,
          imageHash: "44".repeat(32),
          manifestBytes: new TextEncoder().encode("{}\n"),
          imageBytes: makeMinimalPng(64, 64, 1),
        },
      ],
      steps: [],
      receipts: [],
      publishQueue: [],
      savedAt: "2026-12-29T00:00:00.000Z",
      updatedAt: "2026-12-29T00:00:00.000Z",
    };

    await saveLaunchSession(snapshot);
    const loaded = await loadLatestLaunchSession();
    expect(loaded).not.toBeNull();
    expect(loaded?.collectionName).toBe("Bots");
    expect(loaded?.editions[0]!.imageBytes).toEqual(snapshot.editions[0]!.imageBytes);

    // Reject secret keys recursively
    expect(() => assertNoSecretFields({ walletCredentials: { ok: true } })).toThrow(/secret/i);
    expect(() => assertNoSecretFields({ nested: [{ mnemonic: "words" }] })).toThrow(/mnemonic/i);
    await expect(
      saveLaunchSession({
        ...snapshot,
        // @ts-expect-error testing runtime secret guard
        spendSecret: "deadbeef",
      }),
    ).rejects.toThrow(/spendSecret/);

    await clearLaunchSession();
    expect(await loadLatestLaunchSession()).toBeNull();
  });
});

describe("rpc helpers & receipt construction", () => {
  it("preserves field order, clamps batch size <= 128, and fetches chain status", async () => {
    const createReq = canonicalNativeRequest({
      metadata_hash: HASH_COL,
      maximum_items: "10",
      action: "create_collection",
    });
    expect(Object.keys(createReq)).toEqual(["action", "maximum_items", "metadata_hash"]);
    const opPlan = toProverOperationPlan(makeMockPlan(createReq));
    expect(opPlan.maximum_fee_micronoid).toBe("150000");

    const batches = chunkMetadataHashes(Array.from({ length: 260 }, () => HASH_NFT_1), 500);
    expect(batches.map((b) => b.length)).toEqual([NFT_BATCH_LIMIT, NFT_BATCH_LIMIT, 4]);

    const status = await fetchChainStatus(async (method) => {
      if (method === "paranoid_getChainInfo") return { height: 280_000, best_hash: "a".repeat(64) } as never;
      if (method === "paranoid_getNativeProtocol") return { active_at_next_block: true, runtime_available: true, nft_batch_limit: 128 } as never;
      return 5 as never;
    });
    expect(status.peerCount).toBe(5);
    expect(status.nftBatchLimit).toBe(128);
  });

  it("constructs and verifies receipts with reorg-safe header-by-hash linkage and strict checks", async () => {
    const txid = "aa".repeat(32);
    const blockHash = "bb".repeat(32);
    const parentHash = "dd".repeat(32);
    // 212-byte raw header whose bytes 0..32 carry expectedPrevHash = parentHash
    const rawBlockHeaderHex = `${parentHash}${"00".repeat(180)}`;
    const rawParentHeaderHex = "11".repeat(212);
    const buildReceipt = vi.fn(async () => MOCK_RECEIPT_BYTES);
    const headerFromRpc = vi.fn(async () => new Uint8Array(212));
    const headerByHashCalls: string[] = [];

    const ok = await constructAndVerifyReceipt({
      txid,
      stepKind: "mint_nfts",
      metadataHashes: [HASH_NFT_1, HASH_NFT_2],
      authorizedIntentBytes: new Uint8Array([1, 2, 3]),
      prover: { buildReceipt, headerFromRpc },
      callRpcFn: async (method, params) => {
        if (method === "paranoid_getTx") {
          return { tx_hash: txid, height: 100, block_hash: blockHash, tx_position: 1 } as never;
        }
        if (method === "paranoid_getHeaderByHash") {
          const h = params![0] as string;
          headerByHashCalls.push(h);
          if (h === blockHash) return rawBlockHeaderHex as never;
          if (h === parentHash) return rawParentHeaderHex as never;
          throw new Error(`Unexpected hash ${h}`);
        }
        if (method === "paranoid_getBlockDetails") {
          return {
            header: { hash: blockHash, prev_hash: parentHash, height: 100 },
            retained: {
              transactions: [
                { txid: "cc".repeat(32), position: 0 },
                { txid, position: 1 },
              ],
            },
          } as never;
        }
        if (method === "paranoid_verifyReceipt") {
          return {
            merkle_valid: true,
            canonical: true,
            confirmed: true,
            error: null,
            authenticated_summary: {
              txid,
              claimed_height: 100,
              confirmed_unix: 1_700_000_000,
              tx_index: 1,
              tx_count: 2,
              fee_micronoid: 100_000,
              inputs: [],
              outputs: [],
            },
          } as never;
        }
        throw new Error(`Unexpected ${method}`);
      },
    });

    expect(ok.verified).toBe(true);
    expect(ok.receiptHex).toBe(MOCK_RECEIPT_HEX);
    expect(ok.checkedHeight).toBe(100);
    expect(ok.txIndex).toBe(1);
    expect(ok.txCount).toBe(2);
    expect(headerByHashCalls).toEqual([blockHash, parentHash]);
    expect(buildReceipt).toHaveBeenCalledTimes(1);

    // Reject if canonical === false
    await expect(
      constructAndVerifyReceipt({
        txid,
        stepKind: "create_collection",
        metadataHashes: [HASH_COL],
        authorizedIntentBytes: new Uint8Array([1, 2, 3]),
        prover: { buildReceipt, headerFromRpc },
        callRpcFn: async (method, params) => {
          if (method === "paranoid_getTx") {
            return { tx_hash: txid, height: 100, block_hash: blockHash, tx_position: 0 } as never;
          }
          if (method === "paranoid_getHeaderByHash") {
            return (params![0] === blockHash ? rawBlockHeaderHex : rawParentHeaderHex) as never;
          }
          if (method === "paranoid_getBlockDetails") {
            return { header: { hash: blockHash }, retained: { transactions: [{ txid, position: 0 }] } } as never;
          }
          return { merkle_valid: true, canonical: false, confirmed: true, error: "reorged" } as never;
        },
      }),
    ).rejects.toThrow(/canonical=false/);

    // Reject if verify.error !== null even when booleans are all true
    await expect(
      constructAndVerifyReceipt({
        txid,
        stepKind: "create_collection",
        metadataHashes: [HASH_COL],
        authorizedIntentBytes: new Uint8Array([1, 2, 3]),
        prover: { buildReceipt, headerFromRpc },
        callRpcFn: async (method, params) => {
          if (method === "paranoid_getTx") {
            return { tx_hash: txid, height: 100, block_hash: blockHash, tx_position: 0 } as never;
          }
          if (method === "paranoid_getHeaderByHash") {
            return (params![0] === blockHash ? rawBlockHeaderHex : rawParentHeaderHex) as never;
          }
          if (method === "paranoid_getBlockDetails") {
            return { header: { hash: blockHash }, retained: { transactions: [{ txid, position: 0 }] } } as never;
          }
          return { merkle_valid: true, canonical: true, confirmed: true, error: "non-null error" } as never;
        },
      }),
    ).rejects.toThrow(/non-null error/);

    // Reject on reorg mismatch (blockDetails.header.hash !== txInfo.block_hash)
    await expect(
      constructAndVerifyReceipt({
        txid,
        stepKind: "create_collection",
        metadataHashes: [HASH_COL],
        authorizedIntentBytes: new Uint8Array([1, 2, 3]),
        prover: { buildReceipt, headerFromRpc },
        callRpcFn: async (method, params) => {
          if (method === "paranoid_getTx") {
            return { tx_hash: txid, height: 100, block_hash: blockHash, tx_position: 0 } as never;
          }
          if (method === "paranoid_getHeaderByHash") {
            return (params![0] === blockHash ? rawBlockHeaderHex : rawParentHeaderHex) as never;
          }
          return {
            header: { hash: "ff".repeat(32) },
            retained: { transactions: [{ txid, position: 0 }] },
          } as never;
        },
      }),
    ).rejects.toThrow(/Reorg mismatch/);

    // Reject if transactions[tx_position] !== tx_hash
    await expect(
      constructAndVerifyReceipt({
        txid,
        stepKind: "create_collection",
        metadataHashes: [HASH_COL],
        authorizedIntentBytes: new Uint8Array([1, 2, 3]),
        prover: { buildReceipt, headerFromRpc },
        callRpcFn: async (method, params) => {
          if (method === "paranoid_getTx") {
            return { tx_hash: txid, height: 100, block_hash: blockHash, tx_position: 0 } as never;
          }
          if (method === "paranoid_getHeaderByHash") {
            return (params![0] === blockHash ? rawBlockHeaderHex : rawParentHeaderHex) as never;
          }
          return {
            header: { hash: blockHash },
            retained: { transactions: [{ txid: "ee".repeat(32), position: 0 }] },
          } as never;
        },
      }),
    ).rejects.toThrow(/Transaction mismatch at tx_position 0/);

    // Reject on parent-hash mismatch when JSON header objects are returned
    await expect(
      constructAndVerifyReceipt({
        txid,
        stepKind: "create_collection",
        metadataHashes: [HASH_COL],
        authorizedIntentBytes: new Uint8Array([1, 2, 3]),
        prover: { buildReceipt, headerFromRpc },
        callRpcFn: async (method, params) => {
          if (method === "paranoid_getTx") {
            return { tx_hash: txid, height: 100, block_hash: blockHash, tx_position: 0 } as never;
          }
          if (method === "paranoid_getHeaderByHash") {
            if (params![0] === blockHash) {
              return { hash: blockHash, prev_hash: parentHash, height: 100 } as never;
            }
            return { hash: "99".repeat(32), prev_hash: "88".repeat(32), height: 99 } as never;
          }
          return {
            header: { hash: blockHash },
            retained: { transactions: [{ txid, position: 0 }] },
          } as never;
        },
      }),
    ).rejects.toThrow(/Parent hash mismatch/);
  });

  it("uses upstream authenticated_summary fields and ignores legacy field names", async () => {
    const txid = "aa".repeat(32);
    const blockHash = "bb".repeat(32);
    const parentHash = "dd".repeat(32);
    const rawBlockHeaderHex = `${parentHash}${"00".repeat(180)}`;
    const rawParentHeaderHex = "11".repeat(212);
    const buildReceipt = vi.fn(async () => MOCK_RECEIPT_BYTES);
    const headerFromRpc = vi.fn(async () => new Uint8Array(212));

    // Reject if merkle_valid === false
    await expect(
      constructAndVerifyReceipt({
        txid,
        stepKind: "create_collection",
        metadataHashes: [HASH_COL],
        authorizedIntentBytes: new Uint8Array(),
        prover: { buildReceipt, headerFromRpc },
        prefetchedTx: {
          tx_hash: txid,
          height: 100,
          block_hash: blockHash,
          tx_position: 0,
          receipt_hex: MOCK_RECEIPT_HEX,
        },
        callRpcFn: async () =>
          ({ merkle_valid: false, canonical: true, confirmed: true, error: null }) as never,
      }),
    ).rejects.toThrow(/merkle_valid=false/);

    // Reject if confirmed === false
    await expect(
      constructAndVerifyReceipt({
        txid,
        stepKind: "create_collection",
        metadataHashes: [HASH_COL],
        authorizedIntentBytes: new Uint8Array(),
        prover: { buildReceipt, headerFromRpc },
        prefetchedTx: {
          tx_hash: txid,
          height: 100,
          block_hash: blockHash,
          tx_position: 0,
          receipt_hex: MOCK_RECEIPT_HEX,
        },
        callRpcFn: async () =>
          ({ merkle_valid: true, canonical: true, confirmed: false, error: null }) as never,
      }),
    ).rejects.toThrow(/confirmed=false/);

    // Reject if authenticated_summary.txid does not match requested txid
    await expect(
      constructAndVerifyReceipt({
        txid,
        stepKind: "create_collection",
        metadataHashes: [HASH_COL],
        authorizedIntentBytes: new Uint8Array(),
        prover: { buildReceipt, headerFromRpc },
        prefetchedTx: {
          tx_hash: txid,
          height: 100,
          block_hash: blockHash,
          tx_position: 0,
          receipt_hex: MOCK_RECEIPT_HEX,
        },
        callRpcFn: async () =>
          ({
            merkle_valid: true,
            canonical: true,
            confirmed: true,
            error: null,
            authenticated_summary: {
              txid: "ff".repeat(32),
              claimed_height: 100,
              tx_index: 0,
              tx_count: 1,
            },
          }) as never,
      }),
    ).rejects.toThrow(/txid mismatch/i);

    // Fallback receipt path uses upstream claimed_height, tx_index, and tx_count
    const fallbackUpstream = await constructAndVerifyReceipt({
      txid,
      stepKind: "mint_nfts",
      metadataHashes: [HASH_NFT_1],
      authorizedIntentBytes: new Uint8Array(),
      prover: { buildReceipt, headerFromRpc },
      prefetchedTx: {
        tx_hash: txid,
        height: 100,
        block_hash: blockHash,
        tx_position: 0,
        receipt_hex: MOCK_RECEIPT_HEX,
      },
      callRpcFn: async () =>
        ({
          merkle_valid: true,
          canonical: true,
          confirmed: true,
          error: null,
          authenticated_summary: {
            txid,
            claimed_height: 105,
            confirmed_unix: 1_700_000_000,
            tx_index: 2,
            tx_count: 4,
            fee_micronoid: 100_000,
            inputs: [],
            outputs: [],
          },
        }) as never,
    });
    expect(fallbackUpstream.checkedHeight).toBe(105);
    expect(fallbackUpstream.txIndex).toBe(2);
    expect(fallbackUpstream.txCount).toBe(4);

    // Fallback receipt path ignores legacy authenticated_summary fields (height, tx_position, tx_hash, block_hash)
    const fallbackLegacy = await constructAndVerifyReceipt({
      txid,
      stepKind: "mint_nfts",
      metadataHashes: [HASH_NFT_1],
      authorizedIntentBytes: new Uint8Array(),
      prover: { buildReceipt, headerFromRpc },
      prefetchedTx: {
        tx_hash: txid,
        height: 100,
        block_hash: blockHash,
        tx_position: 0,
        receipt_hex: MOCK_RECEIPT_HEX,
      },
      callRpcFn: async () =>
        ({
          merkle_valid: true,
          canonical: true,
          confirmed: true,
          error: null,
          authenticated_summary: {
            tx_hash: "ff".repeat(32),
            height: 999,
            block_hash: "ee".repeat(32),
            tx_position: 7,
          },
        }) as never,
    });
    expect(fallbackLegacy.checkedHeight).toBe(100);
    expect(fallbackLegacy.txIndex).toBe(0);
    expect(fallbackLegacy.txCount).toBe(1);

    // Main receipt path reads claimed_height and ignores legacy height/tx_hash
    const mainUpstream = await constructAndVerifyReceipt({
      txid,
      stepKind: "create_collection",
      metadataHashes: [HASH_COL],
      authorizedIntentBytes: new Uint8Array([1, 2, 3]),
      prover: { buildReceipt, headerFromRpc },
      callRpcFn: async (method, params) => {
        if (method === "paranoid_getTx") {
          return { tx_hash: txid, height: 100, block_hash: blockHash, tx_position: 0 } as never;
        }
        if (method === "paranoid_getHeaderByHash") {
          return (params![0] === blockHash ? rawBlockHeaderHex : rawParentHeaderHex) as never;
        }
        if (method === "paranoid_getBlockDetails") {
          return { header: { hash: blockHash }, retained: { transactions: [{ txid, position: 0 }] } } as never;
        }
        return {
          merkle_valid: true,
          canonical: true,
          confirmed: true,
          error: null,
          authenticated_summary: {
            txid,
            claimed_height: 108,
            tx_index: 0,
            tx_count: 1,
          },
        } as never;
      },
    });
    expect(mainUpstream.checkedHeight).toBe(108);

    const mainLegacy = await constructAndVerifyReceipt({
      txid,
      stepKind: "create_collection",
      metadataHashes: [HASH_COL],
      authorizedIntentBytes: new Uint8Array([1, 2, 3]),
      prover: { buildReceipt, headerFromRpc },
      callRpcFn: async (method, params) => {
        if (method === "paranoid_getTx") {
          return { tx_hash: txid, height: 100, block_hash: blockHash, tx_position: 0 } as never;
        }
        if (method === "paranoid_getHeaderByHash") {
          return (params![0] === blockHash ? rawBlockHeaderHex : rawParentHeaderHex) as never;
        }
        if (method === "paranoid_getBlockDetails") {
          return { header: { hash: blockHash }, retained: { transactions: [{ txid, position: 0 }] } } as never;
        }
        return {
          merkle_valid: true,
          canonical: true,
          confirmed: true,
          error: null,
          authenticated_summary: {
            tx_hash: "ff".repeat(32),
            height: 999,
            block_hash: "ee".repeat(32),
            tx_position: 7,
          },
        } as never;
      },
    });
    expect(mainLegacy.checkedHeight).toBe(100);
    expect(mainLegacy.txIndex).toBe(0);
    expect(mainLegacy.txCount).toBe(1);
  });
});

describe("media publish, retries, idempotency, and backup zip", () => {
  it("builds strict schema-1 payloads, retries transient 503, and treats 409 as deduplicated", async () => {
    const manifestBytes = new TextEncoder().encode('{"schema":1,"kind":"collection","name":"Bots"}\n');
    const payload = buildMediaPublishPayload({
      metadataHash: HASH_COL.toUpperCase(),
      manifestBytes,
      receiptHex: `0x${MOCK_RECEIPT_HEX.toUpperCase()}`,
    });
    expect(Object.keys(payload)).toEqual([
      "schema",
      "metadata_hash",
      "manifest_hex",
      "receipt_hex",
    ]);
    expect(payload.metadata_hash).toBe(HASH_COL);
    expect(payload.receipt_hex).toBe(MOCK_RECEIPT_HEX);

    const baseRecord: MediaPublishRecord = {
      id: "pub-1",
      kind: "collection",
      metadataHash: HASH_COL,
      txid: "aa".repeat(32),
      receiptHex: MOCK_RECEIPT_HEX,
      status: "pending",
      attempts: 0,
      metadataUrl: `/api/media/metadata/${HASH_COL}.json`,
    };

    let callCount = 0;
    const retried = await publishMediaItem({
      record: baseRecord,
      manifestBytes,
      maxRetries: 2,
      baseDelayMs: 0,
      publishFn: async () => {
        callCount += 1;
        if (callCount === 1) {
          return { status: 503, ok: false, retryable: true, error: "temporarily unavailable" };
        }
        return { status: 200, ok: true, body: { checked_height: 120 } };
      },
    });
    expect(retried.status).toBe("published");
    expect(retried.attempts).toBe(2);
    expect(retried.checkedHeight).toBe(120);

    const dedup = await publishMediaItem({
      record: baseRecord,
      manifestBytes,
      publishFn: async () => ({ status: 409, ok: false, body: { status: "already_published" } }),
    });
    expect(dedup.status).toBe("published");
    expect(dedup.deduplicated).toBe(true);

    // retryPendingPublishes skips already-published items
    const pubSpy = vi.fn(async () => ({ status: 200, ok: true }));
    const assets: Record<string, MediaAssetBytes> = {
      [HASH_COL]: { manifestBytes },
      [HASH_NFT_1]: { manifestBytes },
    };
    const resumed = await retryPendingPublishes({
      records: [
        { ...baseRecord, id: "done", status: "published" },
        { ...baseRecord, id: "todo", metadataHash: HASH_NFT_1, status: "failed" },
      ],
      assetsByHash: assets,
      publishFn: pubSpy,
    });
    expect(pubSpy).toHaveBeenCalledTimes(1);
    expect(resumed.every((r) => r.status === "published")).toBe(true);
  });

  it("exports a local backup zip containing images, manifests, summary, receipts, and publish queue", () => {
    const png1 = makeMinimalPng(64, 64, 1);
    const man1 = new TextEncoder().encode('{"schema":1,"kind":"nft","name":"Bot #1"}\n');
    const pack: GeneratedAssetPack = {
      summary: {
        format: "pylon-asset-pack",
        version: 1,
        protocolVersion: PARANO1D_PROTOCOL_VERSION,
        collection: {
          name: "Bots",
          supply: 1,
          seed: "s",
          mode: "pixel",
          width: 64,
          height: 64,
        },
        editions: [],
        rarity: [],
      },
      editions: [
        {
          edition: 1,
          name: "Bot #1",
          imagePath: "images/1.png",
          manifestPath: "manifests/1.json",
          imageBytes: png1,
          imageWidth: 64,
          imageHeight: 64,
          imageHash: "44".repeat(32),
          manifest: { schema: 1, kind: "nft", name: "Bot #1" },
          manifestBytes: man1,
          metadataHash: HASH_NFT_1,
          traitSelection: {},
        },
      ],
    };
    const txid = "aa".repeat(32);
    const zip = buildLocalBackupZip({
      pack,
      collectionId: "col_1",
      receipts: [
        {
          txid,
          stepKind: "create_collection",
          receiptHex: MOCK_RECEIPT_HEX,
          checkedHeight: 100,
          txIndex: 0,
          txCount: 1,
          verified: true,
          metadataHashes: [HASH_COL],
        },
      ],
      publishQueue: [],
    });
    const unzipped = unzipSync(zip);
    expect(Object.keys(unzipped)).toContain("images/1.png");
    expect(Object.keys(unzipped)).toContain("manifests/1.json");
    expect(Object.keys(unzipped)).toContain("collection-summary.json");
    expect(Object.keys(unzipped)).toContain(`receipts/${txid}.hex`);
    expect(Object.keys(unzipped)).toContain("publish-queue.json");
  });
});

describe("save-first launch queue state machine", () => {
  it("persists strictly BEFORE broadcasting, shares mint_nfts receipt across batch, and keeps confirmed tx when publish fails", async () => {
    const steps = buildLaunchQueueSteps({
      collectionName: "Bots",
      collectionMetadataHash: HASH_COL,
      editionMetadataHashes: [HASH_NFT_1, HASH_NFT_2],
      totalSupply: 2,
      batchSize: 128,
    });

    const events: string[] = [];
    const persistedIntentHexes: Record<string, string | undefined> = {};
    const publishCalls: Array<{ hash: string; receipt: string }> = [];
    const headerByHashCalls: string[] = [];
    let submitCount = 0;

    const result = await runLaunchQueue({
      steps,
      prover: {
        proveNativeIntent: vi.fn(async (_s, op) => makeMockProveResult(op.native_plan)),
        proveNativeIntentFromMaster: vi.fn(async (_s, _i, op) => makeMockProveResult(op.native_plan)),
        buildReceipt: vi.fn(async () => MOCK_RECEIPT_BYTES),
        headerFromRpc: vi.fn(async () => new Uint8Array(212)),
      },
      wallet: MOCK_WALLET,
      pollIntervalMs: 0,
      publishBaseDelayMs: 0,
      publishMaxRetries: 0,
      mediaAssetsByHash: {
        [HASH_COL]: {
          manifestBytes: new TextEncoder().encode('{"schema":1,"kind":"collection","name":"Bots"}\n'),
        },
        [HASH_NFT_1]: {
          manifestBytes: new TextEncoder().encode('{"schema":1,"kind":"nft","name":"Bot #1"}\n'),
          imageBytes: makeMinimalPng(64, 64, 1),
          imageHash: "44".repeat(32),
          editionId: 1,
        },
        [HASH_NFT_2]: {
          manifestBytes: new TextEncoder().encode('{"schema":1,"kind":"nft","name":"Bot #2"}\n'),
          imageBytes: makeMinimalPng(64, 64, 2),
          imageHash: "55".repeat(32),
          editionId: 2,
        },
      },
      onPersistSession: (snap) => {
        events.push("persist");
        for (const s of snap.steps) {
          if (s.authorizedIntentHex && !persistedIntentHexes[s.id]) {
            persistedIntentHexes[s.id] = s.authorizedIntentHex;
          }
        }
      },
      publishFn: async (payload) => {
        publishCalls.push({ hash: payload.metadata_hash, receipt: payload.receipt_hex });
        // Fail NFT #2 publish to prove confirmed on-chain tx is NOT rolled back or re-broadcast
        if (payload.metadata_hash === HASH_NFT_2) {
          return { status: 500, ok: false, error: "media service down" };
        }
        return { status: 200, ok: true, body: { checked_height: 280_002 } };
      },
      callRpcFn: async (method, params) => {
        if (method === "paranoid_getNativeProtocol") {
          return { active_at_next_block: true, runtime_available: true } as never;
        }
        if (method === "paranoid_prepareNativeIntent") {
          return makeMockPlan(params![1] as NativeClientPlan["review"]["request"], "col_ok") as never;
        }
        if (method === "paranoid_submitTxIntent") {
          submitCount += 1;
          // Verify authorizedIntentHex was already persisted before broadcast!
          const stepId = submitCount === 1 ? "step-create-collection" : "step-mint-batch-1";
          expect(persistedIntentHexes[stepId]).toBe(VALID_INTENT_HEX);
          events.push(`submit:${submitCount}`);
          return `${submitCount}`.padStart(64, "0") as never;
        }
        if (method === "paranoid_getTx") {
          return {
            tx_hash: params![0] as string,
            height: 280_002,
            block_hash: "bb".repeat(32),
            tx_position: 0,
            confirmed: true,
            confirmations: 1,
            collection_id: "col_ok",
          } as never;
        }
        if (method === "paranoid_getHeaderByHash") {
          headerByHashCalls.push(params![0] as string);
          return `${"dd".repeat(32)}${"00".repeat(180)}` as never;
        }
        if (method === "paranoid_getBlockDetails") {
          return {
            header: { hash: "bb".repeat(32) },
            retained: { transactions: [{ txid: `${submitCount}`.padStart(64, "0"), position: 0 }] },
          } as never;
        }
        if (method === "paranoid_verifyReceipt") {
          return { merkle_valid: true, canonical: true, confirmed: true, error: null } as never;
        }
        throw new Error(`Unexpected ${method}`);
      },
    });

    // Save-first: persist MUST happen immediately BEFORE submit:1 and submit:2
    expect(events[events.indexOf("submit:1") - 1]).toBe("persist");
    expect(events[events.indexOf("submit:2") - 1]).toBe("persist");
    expect(result.steps[0]!.authorizedIntentHex).toBe(VALID_INTENT_HEX);
    expect(result.steps[1]!.authorizedIntentHex).toBe(VALID_INTENT_HEX);
    // Block + parent hash fetched for both create_collection and mint_nfts
    expect(headerByHashCalls.length).toBe(4);

    // Both on-chain txs remain confirmed even though NFT #2 media publish failed!
    expect(result.ok).toBe(true);
    expect(result.completedCount).toBe(2);
    expect(result.steps.every((s) => s.status === "confirmed")).toBe(true);
    expect(result.receipts.length).toBe(2);

    // Both NFTs in the mint_nfts batch share the exact same receipt_hex!
    const nftPublishes = publishCalls.filter((c) => c.hash !== HASH_COL);
    expect(nftPublishes.length).toBe(2);
    expect(nftPublishes[0]!.receipt).toBe(MOCK_RECEIPT_HEX);
    expect(nftPublishes[1]!.receipt).toBe(MOCK_RECEIPT_HEX);

    expect(result.publishQueue.find((p) => p.metadataHash === HASH_NFT_1)?.status).toBe("published");
    expect(result.publishQueue.find((p) => p.metadataHash === HASH_NFT_2)?.status).toBe("failed");
  });

  it("auto-retries HTTP 200 -32041 TipChanged and never retries HTTP 403 -32094", async () => {
    const steps = buildLaunchQueueSteps({
      collectionName: "Bots",
      collectionMetadataHash: HASH_COL,
      editionMetadataHashes: [],
      totalSupply: 1,
    });

    let prepareCalls = 0;
    const tipRes = await runLaunchQueue({
      steps,
      prover: {
        proveNativeIntent: vi.fn(async (_s, op) => makeMockProveResult(op.native_plan)),
        proveNativeIntentFromMaster: vi.fn(async (_s, _i, op) => makeMockProveResult(op.native_plan)),
      },
      wallet: MOCK_WALLET,
      pollIntervalMs: 0,
      callRpcFn: async (method, params) => {
        if (method === "paranoid_getNativeProtocol") return { active_at_next_block: true, runtime_available: true } as never;
        if (method === "paranoid_prepareNativeIntent") {
          prepareCalls += 1;
          if (prepareCalls === 1) {
            throw new RpcClientError({
              kind: "tip_changed",
              httpStatus: 200,
              code: PARANOID_TIP_CHANGED_CODE,
              message: "State changed",
            });
          }
          return makeMockPlan(params![1] as NativeClientPlan["review"]["request"], "col_tip") as never;
        }
        if (method === "paranoid_submitTxIntent") return "1".repeat(64) as never;
        return { confirmed: true, confirmations: 1, collection_id: "col_tip" } as never;
      },
    });
    expect(tipRes.ok).toBe(true);
    expect(tipRes.steps[0]!.retries).toBe(1);

    let gatewayCalls = 0;
    const gwRes = await runLaunchQueue({
      steps,
      prover: { proveNativeIntent: vi.fn(), proveNativeIntentFromMaster: vi.fn() },
      wallet: MOCK_WALLET,
      callRpcFn: async (method) => {
        if (method === "paranoid_getNativeProtocol") return { active_at_next_block: true, runtime_available: true } as never;
        gatewayCalls += 1;
        throw new RpcClientError({
          kind: "pylon_gateway",
          httpStatus: 403,
          code: PYLON_RPC_ERROR_CODES.ORIGIN_DENIED,
          message: "Origin denied",
          pylonErrorKey: "ORIGIN_DENIED",
        });
      },
    });
    expect(gwRes.ok).toBe(false);
    expect(gatewayCalls).toBe(1);
    expect(gwRes.steps[0]!.errorKind).toBe("pylon_gateway");
    expect(gwRes.steps[0]!.lastErrorCode).toBe(-32094);
  });
});
