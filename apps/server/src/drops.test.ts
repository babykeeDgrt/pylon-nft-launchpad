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
const TXID_LIST = "ee".repeat(32);
const RECEIPT_HEX = "ab".repeat(32);
const CREATOR_ADDR = "o1creatoraddress000001";
const BUYER_A = "o1buyeraddress000000a";
const BUYER_B = "o1buyeraddress000000b";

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
  collections?: Array<Record<string, unknown>>;
  listings?: Array<Record<string, unknown>>;
} = {}): typeof fetch {
  return vi.fn<typeof fetch>(async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      id?: number;
      method?: string;
      params?: unknown[];
    };
    const id = body.id ?? 1;

    switch (body.method) {
      case "paranoid_getChainInfo":
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id, result: { height: options.height ?? 100 } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      case "paranoid_verifyReceipt":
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
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            result: {
              merkle_valid: true,
              canonical: true,
              confirmed: true,
              error: null,
              authenticated_summary: {
                txid: options.verifyTxid ?? TXID_CREATE,
                height: options.height ?? 100,
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      case "paranoid_getNativeCatalog": {
        const kind = body.params?.[0];
        const items =
          kind === "collections"
            ? (options.collections ?? [])
            : kind === "nft_listings"
              ? (options.listings ?? [])
              : [];
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            result: { height: options.height ?? 100, items, next: null },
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
    const createAppWithTxid = (txid: string) =>
      createApp({
        config: makeConfig(),
        fetchImpl: makeRpcMock({ verifyValid: true, verifyTxid: txid }),
        dropsStore: store,
      });

    const app = createAppWithTxid(TXID_CREATE);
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

    // Confirm purchase for serial #1
    const buyApp = createAppWithTxid(TXID_BUY);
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

    // Creator lists serial #3 via confirm-listing
    const listApp = createAppWithTxid(TXID_LIST);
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

  it("syncs ONLY registered Launchpad collections from chain catalog", async () => {
    const store = new MemoryDropsStore();
    const rpcFetch = makeRpcMock({
      height: 280_010,
      verifyValid: true,
      verifyTxid: TXID_CREATE,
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

    // Confirm unrelated collection was NEVER imported into Launchpad Drops
    const listRes = (await (await app.request("/api/drops")).json()) as DropsListResponse;
    expect(listRes.items.map((d) => d.collectionId)).toEqual([COL_ID]);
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
    const makeAppWithTxid = (txid: string) =>
      createApp({
        config: makeConfig(),
        fetchImpl: makeRpcMock({ verifyValid: true, verifyTxid: txid }),
        dropsStore: store,
      });

    const app = makeAppWithTxid(TXID_CREATE);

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
    const listApp = makeAppWithTxid(TXID_LIST);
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

    const cancelRes = await listApp.request(`/api/drops/${COL_ID}/confirm-listing`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Creator-Token": creatorToken },
      body: JSON.stringify({
        action: "cancel",
        serial: 1,
        txid: TXID_LIST,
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

    const buyApp = makeAppWithTxid(TXID_BUY);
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

    // Same txid + different buyer => 409 conflict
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
    expect(replayOther.status).toBe(409);

    // DELETE reservation with JSON body and no explicit Content-Length header
    const deleteRes = await app.request(`/api/drops/${COL_ID}/reservations/some-res-id`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ buyerAddress: BUYER_A }),
    });
    expect(deleteRes.status).toBe(200);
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
});
