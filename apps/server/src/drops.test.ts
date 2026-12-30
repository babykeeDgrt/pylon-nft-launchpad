import { describe, expect, it, vi } from "vitest";
import {
  LISTING_MAX_ASK_MICRONOID,
  NFT_FEE_CREDIT_MICRONOID,
  type DropDetailResponse,
  type DropsListResponse,
  type ReserveEditionsResponse,
} from "@pylon-launchpad/shared";
import { createApp } from "./app.js";
import type { ServerConfig } from "./config.js";
import { MemoryDropsStore, SupabaseDropsStore } from "./drops-store.js";
import {
  NOIDAS21_KIND_NFT_COLLECTION,
  NOIDAS21_KIND_NFT_LISTING,
  NOIDAS21_KIND_NFT_LISTING_DEFINITION,
  decodeNoidas21Collection,
  decodeNoidas21ListingDefinition,
  decodeNoidas21ListingState,
  verifyConfirmedReceipt,
} from "./drops-sync.js";
import { SupabaseClient } from "./supabase.js";

const TEST_PYLON_KEY = "pyl_sk_drops_test_secret_never_leak";
const TEST_SB_SECRET = "sb_secret_drops_test_never_leak_9876";
const TEST_SB_PUB = "sb_publishable_drops_test_1234";
const TEST_SB_URL = "https://proj-test.supabase.co";
const TEST_MEDIA_ORIGIN = "https://tradedata.parano1d.org";

const COL_ID = "11".repeat(32);
const OTHER_COL_ID = "22".repeat(32);
const META_HASH = "aa".repeat(32);
const IMG_HASH = "bb".repeat(32);
const TXID_CREATE = "cc".repeat(32);
const TXID_BUY = "dd".repeat(32);
const TXID_BUY_2 = "df".repeat(32);
const TXID_LIST = "ee".repeat(32);
const TXID_CANCEL = "ff".repeat(32);
const TXID_LIST_2 = "fe".repeat(32);
const RECEIPT_HEX = "ab".repeat(32);
const CREATOR_ADDR = "o1creatoraddress000001";
const BUYER_A = "o1buyeraddress000000a";
const BUYER_B = "o1buyeraddress000000b";
const BLOCK_HASH = "99".repeat(32);

function encodeTestNoidas21Collection(params: {
  collectionId: string;
  maximumItems: bigint;
  issuedItems: bigint;
  metadataHash: string;
}): string {
  const buf = Buffer.alloc(140);
  Buffer.from("NOIDAS21", "ascii").copy(buf, 0);
  buf.writeUInt16LE(1, 8);
  buf.writeUInt16LE(NOIDAS21_KIND_NFT_COLLECTION, 10);
  Buffer.from(params.collectionId, "hex").copy(buf, 12);
  buf.writeBigUInt64LE(params.maximumItems, 76);
  buf.writeBigUInt64LE(params.issuedItems, 84);
  Buffer.from(params.metadataHash, "hex").copy(buf, 92);
  return buf.toString("hex");
}

function encodeTestNoidas21Listing(params: {
  collectionId: string;
  serial: number;
  askMicronoid: string;
  expiryHeight: number;
  metadataHash?: string;
}): { key: string; primary: Record<string, unknown>; related: unknown[] } {
  const state = Buffer.alloc(140);
  Buffer.from("NOIDAS21", "ascii").copy(state, 0);
  state.writeUInt16LE(1, 8);
  state.writeUInt16LE(NOIDAS21_KIND_NFT_LISTING, 10);
  Buffer.from("33".repeat(32), "hex").copy(state, 12); // listing_id
  Buffer.from(params.collectionId, "hex").copy(state, 44);
  state.writeBigUInt64LE(BigInt(params.serial), 76);
  state.writeBigUInt64LE(1n, 84); // generation
  state.writeBigUInt64LE(100n, 124); // registered_height

  const def = Buffer.alloc(140);
  Buffer.from("NOIDAS21", "ascii").copy(def, 0);
  def.writeUInt16LE(1, 8);
  def.writeUInt16LE(NOIDAS21_KIND_NFT_LISTING_DEFINITION, 10);
  Buffer.from(params.collectionId, "hex").copy(def, 12);
  Buffer.from(params.metadataHash ?? META_HASH, "hex").copy(def, 76);
  def.writeBigUInt64LE(BigInt(params.serial), 108);
  def.writeBigUInt64LE(1n, 116); // source_creation_id
  def.writeBigUInt64LE(BigInt(params.askMicronoid), 124);
  def.writeBigUInt64LE(BigInt(params.expiryHeight), 132);

  const serialBuf = Buffer.alloc(8);
  serialBuf.writeBigUInt64BE(BigInt(params.serial), 0);
  const key = Buffer.concat([Buffer.from([0x80, 0x01]), Buffer.from(params.collectionId, "hex"), serialBuf]).toString("hex");

  return {
    key,
    primary: {
      root: "44".repeat(32),
      kind: NOIDAS21_KIND_NFT_LISTING,
      opening_hex: state.toString("hex"),
      dependency_hex: def.toString("hex"),
      slot_index: 0,
      creation_id: "1",
      amount_micronoid: "100000",
      unlock_height: 0,
      reserved: false,
    },
    related: [],
  };
}

function makeNativeCreateCollection(params: {
  collectionId?: string;
  creator?: string;
  metadataHash?: string;
  totalSupply?: number;
} = {}) {
  return {
    operation: "create_collection",
    authority: params.creator ?? CREATOR_ADDR,
    token_inputs: [],
    token_outputs: [],
    nft_inputs: [],
    nft_outputs: [],
    noid_inputs: [],
    noid_outputs: [],
    reserves: [],
    created: [
      {
        kind: "collection",
        id: params.collectionId ?? COL_ID,
        metadata_hash: params.metadataHash ?? META_HASH,
        supply_or_maximum: String(params.totalSupply ?? 3),
      },
    ],
  };
}

function makeNativeBuyNft(params: {
  collectionId?: string;
  serial?: number;
  seller?: string;
  buyer?: string;
  askMicronoid?: string;
  expiryHeight?: number;
  metadataHash?: string;
  paymentAmount?: string;
  paymentOwner?: string;
} = {}) {
  const ask = params.askMicronoid ?? "1000000";
  const seller = params.seller ?? CREATOR_ADDR;
  const buyer = params.buyer ?? BUYER_A;
  const col = params.collectionId ?? COL_ID;
  const serial = params.serial ?? 1;
  const metaHash = params.metadataHash ?? "01".repeat(32);
  const expectedPay = (BigInt(ask) + NFT_FEE_CREDIT_MICRONOID).toString();
  return {
    operation: "buy_nft",
    authority: buyer,
    token_inputs: [],
    token_outputs: [],
    nft_inputs: [
      {
        collection_id: col,
        serial,
        owner: seller,
        metadata_hash: metaHash,
        unlock_height: 0,
        listed: true,
        ask_micronoid: Number(ask),
        expiry_height: params.expiryHeight ?? 500,
      },
    ],
    nft_outputs: [
      {
        collection_id: col,
        serial,
        owner: buyer,
        metadata_hash: metaHash,
        unlock_height: 0,
        listed: false,
        ask_micronoid: null,
        expiry_height: null,
      },
    ],
    noid_inputs: [],
    noid_outputs: [
      {
        owner: params.paymentOwner ?? seller,
        amount_micronoid: params.paymentAmount ?? expectedPay,
      },
    ],
    reserves: [],
    created: [],
  };
}

function makeNativeListNft(params: {
  collectionId?: string;
  serial?: number;
  seller?: string;
  askMicronoid?: string;
  expiryHeight?: number;
  metadataHash?: string;
} = {}) {
  const ask = params.askMicronoid ?? "2000000";
  const seller = params.seller ?? CREATOR_ADDR;
  const col = params.collectionId ?? COL_ID;
  const serial = params.serial ?? 3;
  const metaHash = params.metadataHash ?? "03".repeat(32);
  return {
    operation: "list_nft",
    authority: seller,
    token_inputs: [],
    token_outputs: [],
    nft_inputs: [
      {
        collection_id: col,
        serial,
        owner: seller,
        metadata_hash: metaHash,
        unlock_height: 0,
        listed: false,
        ask_micronoid: null,
        expiry_height: null,
      },
    ],
    nft_outputs: [
      {
        collection_id: col,
        serial,
        owner: seller,
        metadata_hash: metaHash,
        unlock_height: 0,
        listed: true,
        ask_micronoid: Number(ask),
        expiry_height: params.expiryHeight ?? 500,
      },
    ],
    noid_inputs: [],
    noid_outputs: [],
    reserves: [],
    created: [],
  };
}

function makeNativeCancelListing(params: {
  collectionId?: string;
  serial?: number;
  seller?: string;
  askMicronoid?: string;
  expiryHeight?: number;
  metadataHash?: string;
} = {}) {
  const ask = params.askMicronoid ?? "1000000";
  const seller = params.seller ?? CREATOR_ADDR;
  const col = params.collectionId ?? COL_ID;
  const serial = params.serial ?? 1;
  const metaHash = params.metadataHash ?? "01".repeat(32);
  return {
    operation: "cancel_listing",
    authority: seller,
    token_inputs: [],
    token_outputs: [],
    nft_inputs: [
      {
        collection_id: col,
        serial,
        owner: seller,
        metadata_hash: metaHash,
        unlock_height: 0,
        listed: true,
        ask_micronoid: Number(ask),
        expiry_height: params.expiryHeight ?? 500,
      },
    ],
    nft_outputs: [
      {
        collection_id: col,
        serial,
        owner: seller,
        metadata_hash: metaHash,
        unlock_height: 0,
        listed: false,
        ask_micronoid: null,
        expiry_height: null,
      },
    ],
    noid_inputs: [],
    noid_outputs: [],
    reserves: [],
    created: [],
  };
}

function makeConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    port: 3001,
    pylonRpcUrl: "https://api.pylon.example/v1/rpc",
    pylonApiKey: TEST_PYLON_KEY,
    mediaUrl: `${TEST_MEDIA_ORIGIN}/`,
    mediaOrigin: TEST_MEDIA_ORIGIN,
    mediaConfigError: null,
    allowedWebOrigin: "http://localhost:5173",
    rpcTimeoutMs: 5_000,
    supabaseUrl: "",
    supabasePublishableKey: "",
    supabaseSecretKey: "",
    ...overrides,
  };
}

function makeRpcMock(options: {
  height?: number;
  verifyValid?: boolean;
  verifyTxid?: string;
  verifyNative?: Record<string, unknown> | null;
  collections?: Array<{
    collection_id: string;
    issued_items: number | string;
    maximum_items: number | string;
    metadata_hash?: string;
  }>;
  listings?: Array<{
    collection_id: string;
    serial: number;
    ask_micronoid: string;
    expiry_height?: number;
    metadata_hash?: string;
  }>;
  pageSize?: number;
} = {}): typeof fetch {
  return vi.fn<typeof fetch>(async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      id?: number;
      method?: string;
      params?: unknown[];
    };
    const id = body.id ?? 1;
    const height = options.height ?? 100;

    switch (body.method) {
      case "paranoid_getChainInfo":
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id, result: { height } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      case "paranoid_verifyReceipt": {
        if (options.verifyValid === false) {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              result: { merkle_valid: false, canonical: false, confirmed: false, error: "bad proof" },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        const summary: Record<string, unknown> = {
          txid: options.verifyTxid ?? TXID_CREATE,
          claimed_height: height,
          confirmed_unix: 1_700_000_000,
          tx_index: 0,
          tx_count: 1,
          fee_micronoid: 100_000,
          inputs: [],
          outputs: [],
        };
        if (options.verifyNative !== null) {
          summary.native = options.verifyNative ?? makeNativeCreateCollection();
        }
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            result: {
              merkle_valid: true,
              canonical: true,
              confirmed: true,
              error: null,
              authenticated_summary: summary,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      case "paranoid_getNativeCatalog": {
        const kind = body.params?.[0] as "collections" | "nft_listings" | "markets";
        const cursor = body.params?.[1] as { after_key?: string } | null | undefined;
        const limit = Math.min(options.pageSize ?? 64, Number(body.params?.[2] ?? 64));

        const items =
          kind === "collections"
            ? (options.collections ?? []).map((col) => {
                const key = Buffer.concat([
                  Buffer.from([0x00, 0x04]),
                  Buffer.from(col.collection_id, "hex"),
                ]).toString("hex");
                return {
                  key,
                  primary: {
                    root: "55".repeat(32),
                    kind: NOIDAS21_KIND_NFT_COLLECTION,
                    opening_hex: encodeTestNoidas21Collection({
                      collectionId: col.collection_id,
                      maximumItems: BigInt(col.maximum_items),
                      issuedItems: BigInt(col.issued_items),
                      metadataHash: col.metadata_hash ?? META_HASH,
                    }),
                    dependency_hex: null,
                    slot_index: 0,
                    creation_id: "1",
                    amount_micronoid: "0",
                    unlock_height: 0,
                    reserved: false,
                  },
                  related: [],
                };
              })
            : kind === "nft_listings"
              ? (options.listings ?? []).map((lst) =>
                  encodeTestNoidas21Listing({
                    collectionId: lst.collection_id,
                    serial: lst.serial,
                    askMicronoid: lst.ask_micronoid,
                    expiryHeight: lst.expiry_height ?? 300_000,
                    metadataHash: lst.metadata_hash,
                  }),
                )
              : [];

        items.sort((a, b) => a.key.localeCompare(b.key));
        const afterKey = cursor?.after_key?.toLowerCase() ?? "";
        const filtered = afterKey ? items.filter((item) => item.key > afterKey) : items;
        const page = filtered.slice(0, limit);
        const next =
          filtered.length > limit && page.length > 0
            ? {
                kind,
                height,
                block_hash: BLOCK_HASH,
                after_key: page[page.length - 1]!.key,
              }
            : null;

        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            result: {
              kind,
              height,
              block_hash: BLOCK_HASH,
              state_root: "66".repeat(32),
              scanned: page.length,
              items: page,
              next,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      default:
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "not found" } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
    }
  });
}

function makeBaseRegisterPayload(overrides: Record<string, unknown> = {}) {
  return {
    collectionId: COL_ID,
    creatorAddress: CREATOR_ADDR,
    name: "Web-Slingers",
    description: "Official Launchpad drop",
    website: "https://example.com",
    coverImageHash: IMG_HASH,
    collectionMetadataHash: META_HASH,
    totalSupply: 3,
    mintedCount: 3,
    mintPriceMicronoid: "1000000",
    maxPerAddress: 2,
    maxPerTx: 2,
    proofReceiptHex: RECEIPT_HEX,
    editions: [
      {
        serial: 1,
        name: "Web-Slingers #1",
        metadataHash: "01".repeat(32),
        imageHash: IMG_HASH,
        status: "listed",
        askMicronoid: "1000000",
        attributes: [
          { trait_type: "Suit", value: "Classic Red" },
          { trait_type: "Eyes", value: "White" },
        ],
      },
      {
        serial: 2,
        name: "Web-Slingers #2",
        metadataHash: "02".repeat(32),
        imageHash: IMG_HASH,
        status: "listed",
        askMicronoid: "1000000",
        attributes: [
          { trait_type: "Suit", value: "Symbiote" },
          { trait_type: "Eyes", value: "Cyan" },
        ],
      },
      {
        serial: 3,
        name: "Web-Slingers #3",
        metadataHash: "03".repeat(32),
        imageHash: IMG_HASH,
        status: "unlisted",
        attributes: [
          { trait_type: "Suit", value: "Classic Red" },
          { trait_type: "Eyes", value: "White" },
        ],
      },
    ],
    ...overrides,
  };
}

describe("Drops API", () => {
  it("returns 503 when Drops registry is unconfigured", async () => {
    const app = createApp({ config: makeConfig(), fetchImpl: makeRpcMock() });
    const res = await app.request("/api/drops");
    expect(res.status).toBe(503);
    const health = (await (await app.request("/api/health")).json()) as { dropsConfigured: boolean };
    expect(health.dropsConfigured).toBe(false);
  });

  it("registers a drop, rejects zero price & unverified receipts, enforces creator token, and keeps creatorTokenHash private", async () => {
    const store = new MemoryDropsStore();
    const app = createApp({
      config: makeConfig(),
      fetchImpl: makeRpcMock({ verifyValid: true, verifyTxid: TXID_CREATE }),
      dropsStore: store,
    });

    const health = (await (await app.request("/api/health")).json()) as { dropsConfigured: boolean };
    expect(health.dropsConfigured).toBe(true);

    // Reject zero mint price mentioning 0.000001 NOID min
    const zeroRes = await app.request("/api/drops", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(makeBaseRegisterPayload({ mintPriceMicronoid: "0" })),
    });
    expect(zeroRes.status).toBe(400);
    expect(((await zeroRes.json()) as { error: string }).error).toContain("0.000001 NOID");

    // Reject spoofed/invalid receipt
    const badApp = createApp({
      config: makeConfig(),
      fetchImpl: makeRpcMock({ verifyValid: false }),
      dropsStore: store,
    });
    const spoofRes = await badApp.request("/api/drops", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(makeBaseRegisterPayload()),
    });
    expect(spoofRes.status).toBe(400);
    expect(((await spoofRes.json()) as { error: string }).error).toContain("receipt");

    // Accept valid free-mint preset (1 micronoid)
    const okRes = await app.request("/api/drops", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        makeBaseRegisterPayload({
          mintPriceMicronoid: "1",
          editions: [
            {
              serial: 1,
              metadataHash: "01".repeat(32),
              status: "listed",
              askMicronoid: "1",
              attributes: [{ trait_type: "Suit", value: "Classic Red" }],
            },
            {
              serial: 2,
              metadataHash: "02".repeat(32),
              status: "listed",
              askMicronoid: "1",
              attributes: [{ trait_type: "Suit", value: "Symbiote" }],
            },
            {
              serial: 3,
              metadataHash: "03".repeat(32),
              status: "unlisted",
              attributes: [{ trait_type: "Suit", value: "Classic Red" }],
            },
          ],
        }),
      ),
    });
    expect(okRes.status).toBe(201);
    const createdText = await okRes.text();
    expect(createdText).not.toContain("creatorTokenHash");
    expect(createdText).not.toContain(TEST_PYLON_KEY);
    const created = JSON.parse(createdText) as { drop: { collectionId: string; mintPriceMicronoid: string }; creatorToken: string };
    expect(created.drop.mintPriceMicronoid).toBe("1");
    expect(created.creatorToken).toMatch(/^[0-9a-f]{64}$/);

    // Duplicate registration rejected with 409
    const dupRes = await app.request("/api/drops", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(makeBaseRegisterPayload()),
    });
    expect(dupRes.status).toBe(409);

    // Public list & detail never expose creatorTokenHash
    const listRes = await app.request("/api/drops?phase=live&search=web");
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).not.toContain("creatorTokenHash");
    expect(listText).not.toContain(created.creatorToken);
    const list = JSON.parse(listText) as DropsListResponse;
    expect(list.items.length).toBe(1);
    expect(list.items[0]!.collectionId).toBe(COL_ID);

    const detailRes = await app.request(`/api/drops/${COL_ID}`);
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as DropDetailResponse;
    expect(detail.editions.length).toBe(3);
    // Symbiote (1/3) should rank #1 over Classic Red (2/3)
    const symbiote = detail.editions.find((e) => e.serial === 2);
    expect(symbiote?.rarityRank).toBe(1);
    expect(detail.traits[0]?.traitType).toBe("Suit");

    // Creator auth enforced on PATCH & allowlist
    expect(
      (await app.request(`/api/drops/${COL_ID}`, { method: "PATCH", body: JSON.stringify({ name: "Hack" }) })).status,
    ).toBe(401);
    expect(
      (
        await app.request(`/api/drops/${COL_ID}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json", "X-Creator-Token": "wrong" },
          body: JSON.stringify({ name: "Hack" }),
        })
      ).status,
    ).toBe(403);
    expect((await app.request(`/api/drops/${COL_ID}/allowlist`)).status).toBe(401);

    const patchRes = await app.request(`/api/drops/${COL_ID}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Creator-Token": created.creatorToken },
      body: JSON.stringify({ name: "Web-Slingers v2", maxPerAddress: null }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { drop: { name: string; maxPerAddress: number | null } };
    expect(patched.drop.name).toBe("Web-Slingers v2");
    expect(patched.drop.maxPerAddress).toBeNull();
  });

  it("enforces allowlist phase, privacy, concurrent reservation locking, and purchase/listing confirmations", async () => {
    const store = new MemoryDropsStore();
    const createAppWithRpc = (rpcOpts: Parameters<typeof makeRpcMock>[0]) =>
      createApp({
        config: makeConfig(),
        fetchImpl: makeRpcMock(rpcOpts),
        dropsStore: store,
      });

    const app = createAppWithRpc({
      verifyValid: true,
      verifyTxid: TXID_CREATE,
      verifyNative: makeNativeCreateCollection(),
    });
    const now = Date.now();
    const allowlistStart = new Date(now - 60_000).toISOString();
    const publicStart = new Date(now + 3_600_000).toISOString();

    const regRes = await app.request("/api/drops", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        makeBaseRegisterPayload({
          allowlistEnabled: true,
          allowlistStartAt: allowlistStart,
          startAt: publicStart,
          allowlistPriceMicronoid: "500000",
          maxPerAddress: 1,
          maxPerTx: 1,
          allowlist: [{ address: BUYER_A, maxAllocation: 1 }],
        }),
      ),
    });
    expect(regRes.status).toBe(201);
    const { creatorToken } = (await regRes.json()) as { creatorToken: string };

    // Buyer B is NOT on allowlist -> cannot reserve, eligibility shows false
    const eligB = (await (await app.request(`/api/drops/${COL_ID}?address=${BUYER_B}`)).json()) as DropDetailResponse;
    expect(eligB.drop.phase).toBe("allowlist");
    expect(eligB.eligibility?.isAllowlisted).toBe(false);
    expect(eligB.eligibility?.canBuyNow).toBe(false);
    expect(eligB.allowlistCount).toBe(1);

    const denyB = await app.request(`/api/drops/${COL_ID}/reserve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ buyerAddress: BUYER_B, quantity: 1 }),
    });
    expect(denyB.status).toBe(403);

    // Concurrent reservation race for Buyer A on serial #1 -> exactly ONE succeeds!
    const [r1, r2] = await Promise.all([
      app.request(`/api/drops/${COL_ID}/reserve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ buyerAddress: BUYER_A, serials: [1] }),
      }),
      app.request(`/api/drops/${COL_ID}/reserve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ buyerAddress: BUYER_A, serials: [1] }),
      }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 409]);

    const okReserve = (await (r1.status === 200 ? r1 : r2).json()) as ReserveEditionsResponse;
    expect(okReserve.serials).toEqual([1]);
    expect(okReserve.cost.askMicronoid).toBe("500000");
    expect(okReserve.cost.feeCreditMicronoid).toBe(NFT_FEE_CREDIT_MICRONOID.toString());
    expect(okReserve.cost.grandTotalMicronoid).toBe("600000");

    // Confirm purchase for serial #1 (listing consumed on-chain, exact native buy_nft summary)
    const buyApp = createAppWithRpc({
      verifyValid: true,
      verifyTxid: TXID_BUY,
      verifyNative: makeNativeBuyNft({
        collectionId: COL_ID,
        serial: 1,
        seller: CREATOR_ADDR,
        buyer: BUYER_A,
        askMicronoid: "500000",
        expiryHeight: 500,
      }),
      listings: [],
    });
    const confirmBuy = await buyApp.request(`/api/drops/${COL_ID}/confirm-purchase`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        buyerAddress: BUYER_A,
        serial: 1,
        txid: TXID_BUY,
        receiptHex: RECEIPT_HEX,
        reservationId: okReserve.reservationId,
        priceMicronoid: "500000",
      }),
    });
    expect(confirmBuy.status).toBe(200);
    const buyJson = (await confirmBuy.json()) as { drop: { soldCount: number }; edition: { status: string; buyerAddress: string } };
    expect(buyJson.drop.soldCount).toBe(1);
    expect(buyJson.edition.status).toBe("sold");
    expect(buyJson.edition.buyerAddress).toBe(BUYER_A);

    // Creator lists serial #3 via confirm-listing (matching live NOIDAS21 listing on-chain)
    const listApp = createAppWithRpc({
      verifyValid: true,
      verifyTxid: TXID_LIST,
      verifyNative: makeNativeListNft({
        collectionId: COL_ID,
        serial: 3,
        seller: CREATOR_ADDR,
        askMicronoid: "2000000",
        expiryHeight: 500,
      }),
      listings: [
        { collection_id: COL_ID, serial: 3, ask_micronoid: "2000000", expiry_height: 500 },
      ],
    });
    const confirmList = await listApp.request(`/api/drops/${COL_ID}/confirm-listing`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Creator-Token": creatorToken },
      body: JSON.stringify({
        action: "list",
        serial: 3,
        txid: TXID_LIST,
        receiptHex: RECEIPT_HEX,
        askMicronoid: "2000000",
        expiryHeight: 500,
      }),
    });
    expect(confirmList.status).toBe(200);
    const listJson = (await confirmList.json()) as { drop: { listedCount: number }; edition: { status: string; askMicronoid: string } };
    expect(listJson.edition.status).toBe("listed");
    expect(listJson.edition.askMicronoid).toBe("2000000");
    expect(listJson.drop.listedCount).toBe(2); // #2 + #3

    // Allowlist GET works only with creator token
    const alRes = await app.request(`/api/drops/${COL_ID}/allowlist`, {
      headers: { "X-Creator-Token": creatorToken },
    });
    expect(alRes.status).toBe(200);
    expect(((await alRes.json()) as { count: number }).count).toBe(1);

    // Release reservation route (plural /reservations/:id) validates buyerAddress
    const relRes = await app.request(
      `/api/drops/${COL_ID}/reservations/${okReserve.reservationId}?buyerAddress=${BUYER_A}`,
      { method: "DELETE" },
    );
    expect(relRes.status).toBe(200);
    expect(await relRes.json()).toEqual({ ok: true });
  });

  it("syncs ONLY registered Launchpad collections from NOIDAS21 chain catalog with object-cursor pagination", async () => {
    const store = new MemoryDropsStore();
    const rpcFetch = makeRpcMock({
      height: 280_010,
      verifyValid: true,
      verifyTxid: TXID_CREATE,
      verifyNative: makeNativeCreateCollection(),
      pageSize: 1, // Force multi-page object-cursor pagination
      collections: [
        { collection_id: OTHER_COL_ID, issued_items: 99, maximum_items: 100 },
        { collection_id: COL_ID, issued_items: 3, maximum_items: 3 },
      ],
      listings: [
        { collection_id: OTHER_COL_ID, serial: 1, ask_micronoid: "999999" },
        { collection_id: COL_ID, serial: 2, ask_micronoid: "1500000", expiry_height: 300_000 },
      ],
    });
    const app = createApp({ config: makeConfig(), fetchImpl: rpcFetch, dropsStore: store });

    await app.request("/api/drops", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(makeBaseRegisterPayload({ mintedCount: 1 })),
    });

    const syncRes = await app.request(`/api/drops/${COL_ID}/sync`, { method: "POST" });
    expect(syncRes.status).toBe(200);
    const syncJson = (await syncRes.json()) as {
      drop: { mintedCount: number; listedCount: number };
      currentHeight: number;
    };
    expect(syncJson.currentHeight).toBe(280_010);
    expect(syncJson.drop.mintedCount).toBe(3);
    // Serial #1 disappeared from on-chain listings -> reconciled to unlisted; #2 updated ask -> 1 listed
    expect(syncJson.drop.listedCount).toBe(1);

    const ed2 = await store.getEdition(COL_ID, 2);
    expect(ed2?.askMicronoid).toBe("1500000");
    expect(ed2?.listingExpiryHeight).toBe(300_000);

    // Confirm unrelated collection was NEVER imported into Launchpad Drops
    const listRes = (await (await app.request("/api/drops")).json()) as DropsListResponse;
    expect(listRes.items.map((d) => d.collectionId)).toEqual([COL_ID]);

    // Verify NOIDAS21 decoder helpers directly reject malformed magic/length
    const validColHex = encodeTestNoidas21Collection({
      collectionId: COL_ID,
      maximumItems: 10n,
      issuedItems: 4n,
      metadataHash: META_HASH,
    });
    expect(decodeNoidas21Collection(validColHex)).toEqual({
      collectionId: COL_ID,
      maximumItems: 10n,
      issuedItems: 4n,
      metadataHash: META_HASH,
    });
    expect(decodeNoidas21Collection("00".repeat(140))).toBeNull();

    const listingItem = encodeTestNoidas21Listing({
      collectionId: COL_ID,
      serial: 7,
      askMicronoid: "1234567",
      expiryHeight: 400_000,
    });
    expect(decodeNoidas21ListingState(String(listingItem.primary.opening_hex))?.serial).toBe(7n);
    expect(decodeNoidas21ListingDefinition(String(listingItem.primary.dependency_hex))).toMatchObject({
      collectionId: COL_ID,
      serial: 7n,
      askMicronoid: 1234567n,
      expiryHeight: 400_000n,
    });
  });

  it("SupabaseClient sends sb_secret apikey header cleanly, avoids Bearer for sb_secret, and scrubs secrets from errors", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const headers = new Headers(init?.headers);
      expect(String(input)).toContain(`${TEST_SB_URL}/rest/v1/drops`);
      expect(headers.get("apikey")).toBe(TEST_SB_SECRET);
      expect(headers.get("authorization")).toBeNull();
      expect(init?.redirect).toBe("manual");
      return new Response(
        JSON.stringify({ message: `db failure near ${TEST_SB_SECRET} at ${TEST_SB_URL}` }),
        { status: 500, headers: { "Content-Type": "application/json" } },
      );
    });

    const client = new SupabaseClient({
      url: TEST_SB_URL,
      secretKey: TEST_SB_SECRET,
      fetchImpl,
      secretsToScrub: [TEST_SB_PUB, TEST_PYLON_KEY],
    });
    const store = new SupabaseDropsStore(client);

    await expect(store.listDropRows()).rejects.toThrow(/\[redacted\]/);
    try {
      await store.listDropRows();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "";
      expect(msg).not.toContain(TEST_SB_SECRET);
      expect(msg).not.toContain(TEST_SB_URL);
    }

    // Health endpoint never leaks Supabase env values
    const app = createApp({
      config: makeConfig({
        supabaseUrl: TEST_SB_URL,
        supabasePublishableKey: TEST_SB_PUB,
        supabaseSecretKey: TEST_SB_SECRET,
      }),
      fetchImpl,
    });
    const healthText = await (await app.request("/api/health")).text();
    expect(healthText).not.toContain(TEST_SB_SECRET);
    expect(healthText).not.toContain(TEST_SB_PUB);
    expect(healthText).not.toContain(TEST_SB_URL);
    expect(JSON.parse(healthText).dropsConfigured).toBe(true);
  });

  it("handles CORS preflight for PATCH, PUT, DELETE, and X-Creator-Token", async () => {
    const app = createApp({
      config: makeConfig(),
      dropsStore: new MemoryDropsStore(),
    });
    const preflight = await app.request(`/api/drops/${COL_ID}`, {
      method: "OPTIONS",
      headers: {
        Origin: "http://localhost:5173",
        "Access-Control-Request-Method": "PATCH",
        "Access-Control-Request-Headers": "Content-Type, X-Creator-Token",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-methods")).toContain("PATCH");
    expect(preflight.headers.get("access-control-allow-methods")).toContain("DELETE");
    expect(preflight.headers.get("access-control-allow-headers")).toContain("X-Creator-Token");
  });

  it("enforces LISTING_MAX_ASK_MICRONOID on editions/confirm routes, clears reservations on cancel/buy, and enforces buyer match on idempotent replay", async () => {
    const store = new MemoryDropsStore();
    const overMaxAsk = (LISTING_MAX_ASK_MICRONOID + 1n).toString();
    const makeAppWithRpc = (rpcOpts: Parameters<typeof makeRpcMock>[0]) =>
      createApp({
        config: makeConfig(),
        fetchImpl: makeRpcMock(rpcOpts),
        dropsStore: store,
      });

    const app = makeAppWithRpc({
      verifyValid: true,
      verifyTxid: TXID_CREATE,
      verifyNative: makeNativeCreateCollection(),
    });

    // Reject over-max askMicronoid on registration editions
    const overEdRes = await app.request("/api/drops", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        makeBaseRegisterPayload({
          editions: [
            {
              serial: 1,
              metadataHash: "01".repeat(32),
              status: "listed",
              askMicronoid: overMaxAsk,
            },
          ],
        }),
      ),
    });
    expect(overEdRes.status).toBe(400);
    expect(((await overEdRes.json()) as { error: string }).error).toContain("askMicronoid");

    // Register valid drop
    const okRes = await app.request("/api/drops", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(makeBaseRegisterPayload()),
    });
    expect(okRes.status).toBe(201);
    const { creatorToken } = (await okRes.json()) as { creatorToken: string };

    // Reject over-max askMicronoid on confirm-listing
    const listApp = makeAppWithRpc({
      verifyValid: true,
      verifyTxid: TXID_LIST,
      verifyNative: makeNativeListNft({ serial: 3, askMicronoid: "2000000" }),
      listings: [{ collection_id: COL_ID, serial: 3, ask_micronoid: "2000000", expiry_height: 500 }],
    });
    const overListRes = await listApp.request(`/api/drops/${COL_ID}/confirm-listing`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Creator-Token": creatorToken },
      body: JSON.stringify({
        action: "list",
        serial: 3,
        txid: TXID_LIST,
        receiptHex: RECEIPT_HEX,
        askMicronoid: overMaxAsk,
      }),
    });
    expect(overListRes.status).toBe(400);

    // Buyer A reserves serial #1, then creator cancels serial #1 -> reservation cleared
    const resA = await app.request(`/api/drops/${COL_ID}/reserve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ buyerAddress: BUYER_A, serials: [1] }),
    });
    expect(resA.status).toBe(200);
    expect((await store.getActiveReservations(COL_ID, new Date().toISOString())).length).toBe(1);

    const cancelApp = makeAppWithRpc({
      verifyValid: true,
      verifyTxid: TXID_CANCEL,
      verifyNative: makeNativeCancelListing({ serial: 1, askMicronoid: "1000000" }),
      listings: [],
    });
    const cancelRes = await cancelApp.request(`/api/drops/${COL_ID}/confirm-listing`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Creator-Token": creatorToken },
      body: JSON.stringify({
        action: "cancel",
        serial: 1,
        txid: TXID_CANCEL,
        receiptHex: RECEIPT_HEX,
      }),
    });
    expect(cancelRes.status).toBe(200);
    expect((await store.getActiveReservations(COL_ID, new Date().toISOString())).length).toBe(0);

    // Buyer A reserves serial #2, Buyer B confirms on-chain buy -> clears Buyer A's reservation
    const resA2 = await app.request(`/api/drops/${COL_ID}/reserve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ buyerAddress: BUYER_A, serials: [2] }),
    });
    expect(resA2.status).toBe(200);

    const buyApp = makeAppWithRpc({
      verifyValid: true,
      verifyTxid: TXID_BUY,
      verifyNative: makeNativeBuyNft({
        collectionId: COL_ID,
        serial: 2,
        seller: CREATOR_ADDR,
        buyer: BUYER_B,
        askMicronoid: "1000000",
        metadataHash: "02".repeat(32),
      }),
      listings: [],
    });
    // Reject invalid/over-max priceMicronoid on confirm-purchase
    const badPriceBuy = await buyApp.request(`/api/drops/${COL_ID}/confirm-purchase`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        buyerAddress: BUYER_B,
        serial: 2,
        txid: TXID_BUY,
        receiptHex: RECEIPT_HEX,
        priceMicronoid: overMaxAsk,
      }),
    });
    expect(badPriceBuy.status).toBe(400);

    const buyOk = await buyApp.request(`/api/drops/${COL_ID}/confirm-purchase`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        buyerAddress: BUYER_B,
        serial: 2,
        txid: TXID_BUY,
        receiptHex: RECEIPT_HEX,
      }),
    });
    expect(buyOk.status).toBe(200);
    expect((await store.getActiveReservations(COL_ID, new Date().toISOString())).length).toBe(0);

    // Same txid + same buyer => idempotent 200
    const replaySame = await buyApp.request(`/api/drops/${COL_ID}/confirm-purchase`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        buyerAddress: BUYER_B,
        serial: 2,
        txid: TXID_BUY,
        receiptHex: RECEIPT_HEX,
      }),
    });
    expect(replaySame.status).toBe(200);

    // Same txid + different buyer => 400 (receipt buyer authority mismatch)
    const replayOther = await buyApp.request(`/api/drops/${COL_ID}/confirm-purchase`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        buyerAddress: BUYER_A,
        serial: 2,
        txid: TXID_BUY,
        receiptHex: RECEIPT_HEX,
      }),
    });
    expect(replayOther.status).toBe(400);

    // DELETE reservation with JSON body and no explicit Content-Length header
    const deleteRes = await app.request(`/api/drops/${COL_ID}/reservations/some-res-id`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ buyerAddress: BUYER_A }),
    });
    expect(deleteRes.status).toBe(200);
  });

  it("rejects spoofed, mismatched, stale, and replayed receipts on register, confirm-purchase, and confirm-listing without mutating editions", async () => {
    const store = new MemoryDropsStore();
    const makeAppWithRpc = (rpcOpts: Parameters<typeof makeRpcMock>[0]) =>
      createApp({
        config: makeConfig(),
        fetchImpl: makeRpcMock(rpcOpts),
        dropsStore: store,
      });

    // POST /api/drops rejects unrelated / non-create_collection receipts
    const badCreateApp = makeAppWithRpc({
      verifyValid: true,
      verifyTxid: TXID_CREATE,
      verifyNative: null,
    });
    expect(
      (
        await badCreateApp.request("/api/drops", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(makeBaseRegisterPayload()),
        })
      ).status,
    ).toBe(400);

    const wrongCreateColApp = makeAppWithRpc({
      verifyValid: true,
      verifyTxid: TXID_CREATE,
      verifyNative: makeNativeCreateCollection({ collectionId: OTHER_COL_ID }),
    });
    expect(
      (
        await wrongCreateColApp.request("/api/drops", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(makeBaseRegisterPayload()),
        })
      ).status,
    ).toBe(400);

    // Register valid drop
    const regApp = makeAppWithRpc({
      verifyValid: true,
      verifyTxid: TXID_CREATE,
      verifyNative: makeNativeCreateCollection(),
    });
    const regRes = await regApp.request("/api/drops", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(makeBaseRegisterPayload()),
    });
    expect(regRes.status).toBe(201);
    const { creatorToken } = (await regRes.json()) as { creatorToken: string };

    // Reserve serial #1 for Buyer A
    const resA = await regApp.request(`/api/drops/${COL_ID}/reserve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ buyerAddress: BUYER_A, serials: [1] }),
    });
    expect(resA.status).toBe(200);
    const reserveA = (await resA.json()) as ReserveEditionsResponse;

    const spoofBuyCases: Array<{
      label: string;
      rpc: Parameters<typeof makeRpcMock>[0];
      body: Record<string, unknown>;
      expectedStatus: number;
    }> = [
      {
        label: "plain NOID transfer (missing native)",
        rpc: { verifyValid: true, verifyTxid: TXID_BUY, verifyNative: null, listings: [] },
        body: { buyerAddress: BUYER_A, serial: 1, txid: TXID_BUY, receiptHex: RECEIPT_HEX },
        expectedStatus: 400,
      },
      {
        label: "wrong operation (list_nft submitted to confirm-purchase)",
        rpc: {
          verifyValid: true,
          verifyTxid: TXID_BUY,
          verifyNative: makeNativeListNft({ serial: 1, askMicronoid: "1000000" }),
          listings: [],
        },
        body: { buyerAddress: BUYER_A, serial: 1, txid: TXID_BUY, receiptHex: RECEIPT_HEX },
        expectedStatus: 400,
      },
      {
        label: "wrong collection_id",
        rpc: {
          verifyValid: true,
          verifyTxid: TXID_BUY,
          verifyNative: makeNativeBuyNft({ collectionId: OTHER_COL_ID, serial: 1, buyer: BUYER_A }),
          listings: [],
        },
        body: { buyerAddress: BUYER_A, serial: 1, txid: TXID_BUY, receiptHex: RECEIPT_HEX },
        expectedStatus: 400,
      },
      {
        label: "wrong serial",
        rpc: {
          verifyValid: true,
          verifyTxid: TXID_BUY,
          verifyNative: makeNativeBuyNft({ collectionId: COL_ID, serial: 2, buyer: BUYER_A }),
          listings: [],
        },
        body: { buyerAddress: BUYER_A, serial: 1, txid: TXID_BUY, receiptHex: RECEIPT_HEX },
        expectedStatus: 400,
      },
      {
        label: "wrong buyerAddress",
        rpc: {
          verifyValid: true,
          verifyTxid: TXID_BUY,
          verifyNative: makeNativeBuyNft({ collectionId: COL_ID, serial: 1, buyer: BUYER_B }),
          listings: [],
        },
        body: { buyerAddress: BUYER_A, serial: 1, txid: TXID_BUY, receiptHex: RECEIPT_HEX },
        expectedStatus: 400,
      },
      {
        label: "mismatched priceMicronoid",
        rpc: {
          verifyValid: true,
          verifyTxid: TXID_BUY,
          verifyNative: makeNativeBuyNft({ collectionId: COL_ID, serial: 1, buyer: BUYER_A, askMicronoid: "1000000" }),
          listings: [],
        },
        body: {
          buyerAddress: BUYER_A,
          serial: 1,
          txid: TXID_BUY,
          receiptHex: RECEIPT_HEX,
          priceMicronoid: "500000",
        },
        expectedStatus: 400,
      },
      {
        label: "missing/underpaid seller payment",
        rpc: {
          verifyValid: true,
          verifyTxid: TXID_BUY,
          verifyNative: makeNativeBuyNft({
            collectionId: COL_ID,
            serial: 1,
            buyer: BUYER_A,
            askMicronoid: "1000000",
            paymentAmount: "1000000", // missing 100_000 fee credit
          }),
          listings: [],
        },
        body: { buyerAddress: BUYER_A, serial: 1, txid: TXID_BUY, receiptHex: RECEIPT_HEX },
        expectedStatus: 400,
      },
      {
        label: "mismatched reservationId (wrong serial)",
        rpc: {
          verifyValid: true,
          verifyTxid: TXID_BUY_2,
          verifyNative: makeNativeBuyNft({ collectionId: COL_ID, serial: 2, buyer: BUYER_A }),
          listings: [],
        },
        body: {
          buyerAddress: BUYER_A,
          serial: 2,
          txid: TXID_BUY_2,
          receiptHex: RECEIPT_HEX,
          reservationId: reserveA.reservationId,
        },
        expectedStatus: 409,
      },
      {
        label: "unlisted edition purchase rejected",
        rpc: {
          verifyValid: true,
          verifyTxid: TXID_BUY_2,
          verifyNative: makeNativeBuyNft({ collectionId: COL_ID, serial: 3, buyer: BUYER_A }),
          listings: [],
        },
        body: { buyerAddress: BUYER_A, serial: 3, txid: TXID_BUY_2, receiptHex: RECEIPT_HEX },
        expectedStatus: 409,
      },
      {
        label: "listing still live on-chain",
        rpc: {
          verifyValid: true,
          verifyTxid: TXID_BUY,
          verifyNative: makeNativeBuyNft({ collectionId: COL_ID, serial: 1, buyer: BUYER_A }),
          listings: [{ collection_id: COL_ID, serial: 1, ask_micronoid: "1000000", expiry_height: 500 }],
        },
        body: { buyerAddress: BUYER_A, serial: 1, txid: TXID_BUY, receiptHex: RECEIPT_HEX },
        expectedStatus: 409,
      },
    ];

    for (const tc of spoofBuyCases) {
      const testApp = makeAppWithRpc(tc.rpc);
      const res = await testApp.request(`/api/drops/${COL_ID}/confirm-purchase`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(tc.body),
      });
      expect(res.status, tc.label).toBe(tc.expectedStatus);
    }

    // All editions MUST remain completely untouched!
    expect((await store.getEdition(COL_ID, 1))?.status).toBe("listed");
    expect((await store.getEdition(COL_ID, 2))?.status).toBe("listed");
    expect((await store.getEdition(COL_ID, 3))?.status).toBe("unlisted");

    // Settle serial #1 validly
    const validBuyApp = makeAppWithRpc({
      verifyValid: true,
      verifyTxid: TXID_BUY,
      verifyNative: makeNativeBuyNft({ collectionId: COL_ID, serial: 1, buyer: BUYER_A }),
      listings: [],
    });
    const settled = await validBuyApp.request(`/api/drops/${COL_ID}/confirm-purchase`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        buyerAddress: BUYER_A,
        serial: 1,
        txid: TXID_BUY,
        receiptHex: RECEIPT_HEX,
        reservationId: reserveA.reservationId,
      }),
    });
    expect(settled.status).toBe(200);

    // Replay SAME txid on serial #2 (even if node stub were tricked) -> 409!
    const replaySerialApp = makeAppWithRpc({
      verifyValid: true,
      verifyTxid: TXID_BUY,
      verifyNative: makeNativeBuyNft({ collectionId: COL_ID, serial: 2, buyer: BUYER_A }),
      listings: [],
    });
    const replayRes = await replaySerialApp.request(`/api/drops/${COL_ID}/confirm-purchase`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        buyerAddress: BUYER_A,
        serial: 2,
        txid: TXID_BUY,
        receiptHex: RECEIPT_HEX,
      }),
    });
    expect(replayRes.status).toBe(409);
    expect((await store.getEdition(COL_ID, 2))?.status).toBe("listed");

    // Spoofed confirm-listing checks
    const spoofListCases: Array<{
      label: string;
      rpc: Parameters<typeof makeRpcMock>[0];
      body: Record<string, unknown>;
      expectedStatus: number;
    }> = [
      {
        label: "wrong action (cancel_listing submitted to list)",
        rpc: {
          verifyValid: true,
          verifyTxid: TXID_LIST,
          verifyNative: makeNativeCancelListing({ serial: 3 }),
          listings: [],
        },
        body: { action: "list", serial: 3, txid: TXID_LIST, receiptHex: RECEIPT_HEX },
        expectedStatus: 400,
      },
      {
        label: "wrong askMicronoid vs on-chain receipt",
        rpc: {
          verifyValid: true,
          verifyTxid: TXID_LIST,
          verifyNative: makeNativeListNft({ serial: 3, askMicronoid: "2000000", expiryHeight: 500 }),
          listings: [{ collection_id: COL_ID, serial: 3, ask_micronoid: "2000000", expiry_height: 500 }],
        },
        body: {
          action: "list",
          serial: 3,
          txid: TXID_LIST,
          receiptHex: RECEIPT_HEX,
          askMicronoid: "1000000",
          expiryHeight: 500,
        },
        expectedStatus: 400,
      },
      {
        label: "stale list_nft receipt (not live on-chain)",
        rpc: {
          verifyValid: true,
          verifyTxid: TXID_LIST,
          verifyNative: makeNativeListNft({ serial: 3, askMicronoid: "2000000", expiryHeight: 500 }),
          listings: [],
        },
        body: { action: "list", serial: 3, txid: TXID_LIST, receiptHex: RECEIPT_HEX },
        expectedStatus: 409,
      },
      {
        label: "live listing ask mismatch",
        rpc: {
          verifyValid: true,
          verifyTxid: TXID_LIST,
          verifyNative: makeNativeListNft({ serial: 3, askMicronoid: "2000000", expiryHeight: 500 }),
          listings: [{ collection_id: COL_ID, serial: 3, ask_micronoid: "3000000", expiry_height: 500 }],
        },
        body: { action: "list", serial: 3, txid: TXID_LIST, receiptHex: RECEIPT_HEX },
        expectedStatus: 409,
      },
      {
        label: "wrong collection_id on list_nft",
        rpc: {
          verifyValid: true,
          verifyTxid: TXID_LIST,
          verifyNative: makeNativeListNft({ collectionId: OTHER_COL_ID, serial: 3 }),
          listings: [],
        },
        body: { action: "list", serial: 3, txid: TXID_LIST, receiptHex: RECEIPT_HEX },
        expectedStatus: 400,
      },
      {
        label: "wrong creator authority on list_nft",
        rpc: {
          verifyValid: true,
          verifyTxid: TXID_LIST,
          verifyNative: makeNativeListNft({ serial: 3, seller: BUYER_B }),
          listings: [],
        },
        body: { action: "list", serial: 3, txid: TXID_LIST, receiptHex: RECEIPT_HEX },
        expectedStatus: 400,
      },
      {
        label: "cancel_listing still live on-chain",
        rpc: {
          verifyValid: true,
          verifyTxid: TXID_CANCEL,
          verifyNative: makeNativeCancelListing({ serial: 2, askMicronoid: "1000000" }),
          listings: [{ collection_id: COL_ID, serial: 2, ask_micronoid: "1000000", expiry_height: 500 }],
        },
        body: { action: "cancel", serial: 2, txid: TXID_CANCEL, receiptHex: RECEIPT_HEX },
        expectedStatus: 409,
      },
      {
        label: "replayed buy txid submitted to confirm-listing",
        rpc: {
          verifyValid: true,
          verifyTxid: TXID_BUY,
          verifyNative: makeNativeListNft({ serial: 3, askMicronoid: "2000000", expiryHeight: 500 }),
          listings: [{ collection_id: COL_ID, serial: 3, ask_micronoid: "2000000", expiry_height: 500 }],
        },
        body: { action: "list", serial: 3, txid: TXID_BUY, receiptHex: RECEIPT_HEX },
        expectedStatus: 409,
      },
    ];

    for (const tc of spoofListCases) {
      const testApp = makeAppWithRpc(tc.rpc);
      const res = await testApp.request(`/api/drops/${COL_ID}/confirm-listing`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Creator-Token": creatorToken },
        body: JSON.stringify(tc.body),
      });
      expect(res.status, tc.label).toBe(tc.expectedStatus);
    }

    // Editions #2 and #3 remain untouched!
    expect((await store.getEdition(COL_ID, 2))?.status).toBe("listed");
    expect((await store.getEdition(COL_ID, 3))?.status).toBe("unlisted");

    // Valid list_nft succeeds and stores exact on-chain terms
    const okListApp = makeAppWithRpc({
      verifyValid: true,
      verifyTxid: TXID_LIST_2,
      verifyNative: makeNativeListNft({ serial: 3, askMicronoid: "2500000", expiryHeight: 600 }),
      listings: [{ collection_id: COL_ID, serial: 3, ask_micronoid: "2500000", expiry_height: 600 }],
    });
    const okList = await okListApp.request(`/api/drops/${COL_ID}/confirm-listing`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Creator-Token": creatorToken },
      body: JSON.stringify({ action: "list", serial: 3, txid: TXID_LIST_2, receiptHex: RECEIPT_HEX }),
    });
    expect(okList.status).toBe(200);
    expect((await store.getEdition(COL_ID, 3))?.askMicronoid).toBe("2500000");
    expect((await store.getEdition(COL_ID, 3))?.listingExpiryHeight).toBe(600);
  });

  it("handles multi-buy reservations (qty = 2 sharing one reservationId) sequentially without releasing pending serials", async () => {
    const store = new MemoryDropsStore();
    const makeAppWithRpc = (rpcOpts: Parameters<typeof makeRpcMock>[0]) =>
      createApp({
        config: makeConfig(),
        fetchImpl: makeRpcMock(rpcOpts),
        dropsStore: store,
      });

    const regApp = makeAppWithRpc({
      verifyValid: true,
      verifyTxid: TXID_CREATE,
      verifyNative: makeNativeCreateCollection(),
    });
    const regRes = await regApp.request("/api/drops", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(makeBaseRegisterPayload()),
    });
    expect(regRes.status).toBe(201);

    // Reserve serials #1 and #2 together under ONE reservationId
    const resMulti = await regApp.request(`/api/drops/${COL_ID}/reserve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ buyerAddress: BUYER_A, serials: [1, 2] }),
    });
    expect(resMulti.status).toBe(200);
    const multiReserve = (await resMulti.json()) as ReserveEditionsResponse;
    expect(multiReserve.serials).toEqual([1, 2]);

    // Confirm serial #1 first -> serial #2 MUST remain reserved under the same reservationId
    const buy1App = makeAppWithRpc({
      verifyValid: true,
      verifyTxid: TXID_BUY,
      verifyNative: makeNativeBuyNft({ collectionId: COL_ID, serial: 1, buyer: BUYER_A }),
      listings: [],
    });
    const buy1 = await buy1App.request(`/api/drops/${COL_ID}/confirm-purchase`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        buyerAddress: BUYER_A,
        serial: 1,
        txid: TXID_BUY,
        receiptHex: RECEIPT_HEX,
        reservationId: multiReserve.reservationId,
      }),
    });
    expect(buy1.status).toBe(200);

    const remaining = await store.getActiveReservations(COL_ID, new Date().toISOString());
    expect(remaining.length).toBe(1);
    expect(remaining[0]!.id).toBe(multiReserve.reservationId);
    expect(remaining[0]!.serial).toBe(2);

    // Confirm serial #2 with the SAME reservationId -> MUST succeed and clear remaining row
    const buy2App = makeAppWithRpc({
      verifyValid: true,
      verifyTxid: TXID_BUY_2,
      verifyNative: makeNativeBuyNft({
        collectionId: COL_ID,
        serial: 2,
        buyer: BUYER_A,
        metadataHash: "02".repeat(32),
      }),
      listings: [],
    });
    const buy2 = await buy2App.request(`/api/drops/${COL_ID}/confirm-purchase`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        buyerAddress: BUYER_A,
        serial: 2,
        txid: TXID_BUY_2,
        receiptHex: RECEIPT_HEX,
        reservationId: multiReserve.reservationId,
      }),
    });
    expect(buy2.status).toBe(200);
    expect((await store.getActiveReservations(COL_ID, new Date().toISOString())).length).toBe(0);
    expect((await store.getEdition(COL_ID, 1))?.status).toBe("sold");
    expect((await store.getEdition(COL_ID, 2))?.status).toBe("sold");
  });

  it("SupabaseDropsStore paginates getEditions beyond 1000 rows", async () => {
    let callCount = 0;
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      expect(url.searchParams.get("limit")).toBe("1000");
      callCount += 1;
      if (callCount === 1) {
        expect(url.searchParams.get("offset")).toBe("0");
        const page1 = Array.from({ length: 1000 }, (_, i) => ({
          collection_id: COL_ID,
          serial: i + 1,
          name: `Item #${i + 1}`,
          metadata_hash: META_HASH,
          image_hash: null,
          attributes: [],
          rarity_score: null,
          rarity_rank: null,
          status: "unlisted",
          owner_address: null,
          ask_micronoid: null,
          listing_expiry_height: null,
          listed_txid: null,
          sold_txid: null,
          buyer_address: null,
          sold_price_micronoid: null,
          sold_at: null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        }));
        return new Response(JSON.stringify(page1), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      expect(url.searchParams.get("offset")).toBe("1000");
      return new Response(
        JSON.stringify([
          {
            collection_id: COL_ID,
            serial: 1001,
            name: "Item #1001",
            metadata_hash: META_HASH,
            image_hash: null,
            attributes: [],
            rarity_score: null,
            rarity_rank: null,
            status: "unlisted",
            owner_address: null,
            ask_micronoid: null,
            listing_expiry_height: null,
            listed_txid: null,
            sold_txid: null,
            buyer_address: null,
            sold_price_micronoid: null,
            sold_at: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const store = new SupabaseDropsStore(
      new SupabaseClient({ url: TEST_SB_URL, secretKey: TEST_SB_SECRET, fetchImpl }),
    );
    const editions = await store.getEditions(COL_ID);
    expect(callCount).toBe(2);
    expect(editions.length).toBe(1001);
    expect(editions[1000]!.serial).toBe(1001);
  });

  it("verifyConfirmedReceipt enforces merkle_valid && canonical && confirmed && error == null and ignores legacy summary fields", async () => {
    const config = makeConfig();
    const makeVerifyFetch = (result: Record<string, unknown>) =>
      vi.fn<typeof fetch>(async () =>
        new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );

    // Rejects non-null error even when merkle_valid, canonical, and confirmed are all true
    const withError = await verifyConfirmedReceipt(
      config,
      makeVerifyFetch({
        merkle_valid: true,
        canonical: true,
        confirmed: true,
        error: "receipt proof mismatch",
        authenticated_summary: {
          txid: TXID_CREATE,
          claimed_height: 123,
          confirmed_unix: 1_700_000_000,
          tx_index: 0,
          tx_count: 1,
          fee_micronoid: 100_000,
          inputs: [],
          outputs: [],
          native: null,
        },
      }),
      RECEIPT_HEX,
    );
    expect(withError).toEqual({ ok: false, error: "receipt proof mismatch" });

    // Rejects legacy-only tx_hash when upstream txid is missing
    const legacyTxHashOnly = await verifyConfirmedReceipt(
      config,
      makeVerifyFetch({
        merkle_valid: true,
        canonical: true,
        confirmed: true,
        error: null,
        authenticated_summary: {
          tx_hash: TXID_CREATE,
          height: 456,
          tx_position: 2,
          block_hash: BLOCK_HASH,
        },
      }),
      RECEIPT_HEX,
    );
    expect(legacyTxHashOnly.ok).toBe(false);

    // Ignores legacy height when claimed_height is missing (does not fall back to summary.height)
    const legacyHeightOnly = await verifyConfirmedReceipt(
      config,
      makeVerifyFetch({
        merkle_valid: true,
        canonical: true,
        confirmed: true,
        error: null,
        authenticated_summary: {
          txid: TXID_CREATE,
          height: 456,
          tx_position: 2,
          block_hash: BLOCK_HASH,
          confirmed_unix: 1_700_000_000,
          tx_index: 0,
          tx_count: 1,
          fee_micronoid: 100_000,
          inputs: [],
          outputs: [],
          native: null,
        },
      }),
      RECEIPT_HEX,
    );
    expect(legacyHeightOnly).toEqual({ ok: true, txid: TXID_CREATE, height: null, native: null });

    // Accepts valid upstream ReceiptSummaryInfo fields
    const valid = await verifyConfirmedReceipt(
      config,
      makeVerifyFetch({
        merkle_valid: true,
        canonical: true,
        confirmed: true,
        error: null,
        authenticated_summary: {
          txid: TXID_CREATE,
          claimed_height: 789,
          confirmed_unix: 1_700_000_000,
          tx_index: 1,
          tx_count: 4,
          fee_micronoid: 100_000,
          inputs: [],
          outputs: [],
          native: null,
        },
      }),
      RECEIPT_HEX,
    );
    expect(valid).toEqual({ ok: true, txid: TXID_CREATE, height: 789, native: null });
  });
});
