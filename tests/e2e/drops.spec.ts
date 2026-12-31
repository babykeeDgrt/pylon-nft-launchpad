import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import type { ServerConfig } from "../../apps/server/dist/config.js";
import {
  MemoryDropsStore,
  recomputeEditionRarityAndSave,
} from "../../apps/server/dist/drops-store.js";
import { startE2eMediaStub, type E2eMediaStub } from "./media-stub.js";
import { startE2eRpcStub, type E2eRpcStub } from "./rpc-stub.js";
import { startE2eAppServer, type E2eAppServer } from "./static-server.js";

const BRAIN_DIR = "/tmp/pylon-sunny-ui";
const ARTIFACT_DIR = "/home/michael/.gemini/antigravity/brain/4355f578-12cb-4e3f-b459-eb023f93bdf3";
const STUB_PYLON_API_KEY = "pyl_sk_e2e_drops_secret_never_leak";
const CREATOR_TOKEN = "pyl_ct_e2e_creator_manage_token_0123456789";

function sha256Hex(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

const UPCOMING_ID = "a".repeat(64);
const ALLOWLIST_ID = "b".repeat(64);
const COMPLETED_ID = "c".repeat(64);

test.describe("Pylon Drops Launchpad E2E (Supabase-backed API via MemoryDropsStore + real WASM ZK proving)", () => {
  let rpcStub: E2eRpcStub;
  let mediaStub: E2eMediaStub;
  let appServer: E2eAppServer;
  let dropsStore: MemoryDropsStore;

  test.beforeAll(async () => {
    mkdirSync(BRAIN_DIR, { recursive: true });
    mkdirSync(ARTIFACT_DIR, { recursive: true });
    rpcStub = await startE2eRpcStub({
      apiKey: STUB_PYLON_API_KEY,
      skipTipChangedInjection: true,
    });
    mediaStub = await startE2eMediaStub({
      verifyReceipt: rpcStub.verifyReceipt,
      getReceiptMetadataHashes: rpcStub.getReceiptMetadataHashes,
      simulateTransient503Count: 0,
    });
    dropsStore = new MemoryDropsStore();

    const nowMs = Date.now();
    const liveId = rpcStub.fixtureCollectionId;
    const creatorTokenHash = sha256Hex(CREATOR_TOKEN);

    // Seed on-chain stub state for the Live drop (4 minted: #1 sold, #2/#3/#4 listed).
    rpcStub.seedCollection({
      collection_id: liveId,
      creator: rpcStub.fixtureAddress,
      maximum_items: "4",
      issued_items: "4",
      metadata_hash: "1".repeat(64),
    });
    for (const serial of ["2", "3", "4"]) {
      rpcStub.seedListing({
        collection_id: liveId,
        serial,
        seller: rpcStub.fixtureAddress,
        ask_micronoid: "1",
        expiry_height: 300_000,
        metadata_hash: serial.repeat(64),
      });
    }

    // 1. Live Free Mint drop (1 micronoid = 0.000001 NOID min + 0.1 NOID fee credit)
    await dropsStore.createDrop({
      collectionId: liveId,
      creatorAddress: rpcStub.fixtureAddress,
      creatorTokenHash,
      name: "Web-Slingers Drop",
      description: "Live non-custodial Free Mint pixel hero drop on parano1d v2.1.0.",
      website: "https://example.com/webslingers",
      coverImageHash: null,
      collectionMetadataHash: "1".repeat(64),
      totalSupply: 4,
      mintedCount: 4,
      listedCount: 3,
      soldCount: 1,
      mintPriceMicronoid: "1",
      allowlistEnabled: false,
      allowlistStartAt: null,
      allowlistPriceMicronoid: null,
      startAt: new Date(nowMs - 30 * 60_000).toISOString(),
      endAt: new Date(nowMs + 24 * 60 * 60_000).toISOString(),
      startHeight: null,
      endHeight: null,
      maxPerAddress: 2,
      maxPerTx: 2,
      listingStrategy: "list_now",
      proofReceiptTxid: "9".repeat(64),
      published: true,
      syncedAt: new Date(nowMs).toISOString(),
    });
    await recomputeEditionRarityAndSave(dropsStore, liveId, [
      {
        collectionId: liveId,
        serial: 1,
        name: "Web-Slingers #1",
        metadataHash: "11".repeat(32),
        imageHash: null,
        attributes: [
          { trait_type: "Suit", value: "Classic Red" },
          { trait_type: "Eyes", value: "White Lenses" },
        ],
        status: "sold",
        buyerAddress: "o1previousbuyer000000000000000000000",
        soldPriceMicronoid: "1",
        soldAt: new Date(nowMs - 10 * 60_000).toISOString(),
      },
      {
        collectionId: liveId,
        serial: 2,
        name: "Web-Slingers #2",
        metadataHash: "22".repeat(32),
        imageHash: null,
        attributes: [
          { trait_type: "Suit", value: "Classic Red" },
          { trait_type: "Eyes", value: "Cyber Cyan" },
        ],
        status: "listed",
        askMicronoid: "1",
        listingExpiryHeight: 300_000,
      },
      {
        collectionId: liveId,
        serial: 3,
        name: "Web-Slingers #3",
        metadataHash: "33".repeat(32),
        imageHash: null,
        attributes: [
          { trait_type: "Suit", value: "Symbiote Black" },
          { trait_type: "Eyes", value: "White Lenses" },
        ],
        status: "listed",
        askMicronoid: "1",
        listingExpiryHeight: 300_000,
      },
      {
        collectionId: liveId,
        serial: 4,
        name: "Web-Slingers #4",
        metadataHash: "44".repeat(32),
        imageHash: null,
        attributes: [
          { trait_type: "Suit", value: "Symbiote Black" },
          { trait_type: "Eyes", value: "Cyber Cyan" },
        ],
        status: "listed",
        askMicronoid: "1",
        listingExpiryHeight: 300_000,
      },
    ]);
    await dropsStore.addActivity({
      collectionId: liveId,
      type: "sold",
      serial: 1,
      actorAddress: "o1previousbuyer000000000000000000000",
      priceMicronoid: "1",
    });

    // 2. Upcoming drop with countdown (+2h 15m)
    await dropsStore.createDrop({
      collectionId: UPCOMING_ID,
      creatorAddress: rpcStub.fixtureAddress,
      creatorTokenHash,
      name: "Nightfall Guardians",
      description: "Upcoming collection with server-synced countdown.",
      website: null,
      coverImageHash: null,
      collectionMetadataHash: "5".repeat(64),
      totalSupply: 10,
      mintedCount: 10,
      listedCount: 0,
      soldCount: 0,
      mintPriceMicronoid: "2500000",
      allowlistEnabled: false,
      allowlistStartAt: null,
      allowlistPriceMicronoid: null,
      startAt: new Date(nowMs + 135 * 60_000).toISOString(),
      endAt: new Date(nowMs + 48 * 60 * 60_000).toISOString(),
      startHeight: null,
      endHeight: null,
      maxPerAddress: null,
      maxPerTx: 128,
      listingStrategy: "list_when_live",
      proofReceiptTxid: "8".repeat(64),
      published: true,
      syncedAt: new Date(nowMs).toISOString(),
    });

    // 3. Allowlist phase drop
    await dropsStore.createDrop({
      collectionId: ALLOWLIST_ID,
      creatorAddress: rpcStub.fixtureAddress,
      creatorTokenHash,
      name: "Founders Key",
      description: "Early access allowlist window.",
      website: null,
      coverImageHash: null,
      collectionMetadataHash: "6".repeat(64),
      totalSupply: 5,
      mintedCount: 5,
      listedCount: 5,
      soldCount: 0,
      mintPriceMicronoid: "5000000",
      allowlistEnabled: true,
      allowlistStartAt: new Date(nowMs - 5 * 60_000).toISOString(),
      allowlistPriceMicronoid: "1000000",
      startAt: new Date(nowMs + 60 * 60_000).toISOString(),
      endAt: new Date(nowMs + 72 * 60 * 60_000).toISOString(),
      startHeight: null,
      endHeight: null,
      maxPerAddress: 2,
      maxPerTx: 2,
      listingStrategy: "list_now",
      proofReceiptTxid: "7".repeat(64),
      published: true,
      syncedAt: new Date(nowMs).toISOString(),
    });
    await dropsStore.replaceAllowlist(ALLOWLIST_ID, [
      {
        collectionId: ALLOWLIST_ID,
        address: rpcStub.fixtureAddress,
        maxAllocation: 2,
      },
    ]);

    // 4. Completed drop (2 / 2 sold)
    await dropsStore.createDrop({
      collectionId: COMPLETED_ID,
      creatorAddress: rpcStub.fixtureAddress,
      creatorTokenHash,
      name: "Genesis Relics",
      description: "Sold-out inaugural drop.",
      website: null,
      coverImageHash: null,
      collectionMetadataHash: "7".repeat(64),
      totalSupply: 2,
      mintedCount: 2,
      listedCount: 0,
      soldCount: 2,
      mintPriceMicronoid: "1000000",
      allowlistEnabled: false,
      allowlistStartAt: null,
      allowlistPriceMicronoid: null,
      startAt: new Date(nowMs - 24 * 60 * 60_000).toISOString(),
      endAt: null,
      startHeight: null,
      endHeight: null,
      maxPerAddress: null,
      maxPerTx: 128,
      listingStrategy: "list_now",
      proofReceiptTxid: "6".repeat(64),
      published: true,
      syncedAt: new Date(nowMs).toISOString(),
    });

    const config: ServerConfig = {
      port: 0,
      pylonRpcUrl: rpcStub.url,
      pylonApiKey: STUB_PYLON_API_KEY,
      mediaUrl: mediaStub.baseUrl,
      mediaOrigin: mediaStub.origin,
      mediaConfigError: null,
      allowedWebOrigin: "",
      rpcTimeoutMs: 15_000,
      supabaseUrl: null,
      supabasePublishableKey: null,
      supabaseSecretKey: null,
    };
    appServer = await startE2eAppServer(config, { dropsStore });
  });

  test.afterAll(async () => {
    await appServer?.close();
    await mediaStub?.close();
    await rpcStub?.close();
  });

  test("directory phases, countdowns, Free Mint + 0.1 NOID breakdown, allowlist check, Web Worker buy_nft, creator cancel, LaunchView Free Mint preset, and desktop/mobile screenshots", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    // Stub external Google Fonts so offline/slow egress does not stall loads or emit net::ERR_TIMED_OUT.
    await page.route(/https:\/\/fonts\.(googleapis|gstatic)\.com\//, (route) =>
      route.fulfill({ status: 200, contentType: "text/css", body: "" }),
    );

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${appServer.baseUrl}/#/drops`, { waitUntil: "networkidle" });
    await expect(page.getByText("Server Health")).toHaveCount(0);

    // 1. Directory shows all 4 seeded drops with distinct phase tabs
    const dir = page.getByTestId("drops-directory");
    await expect(dir).toBeVisible();
    await expect(page.getByTestId("drop-card")).toHaveCount(4);
    await expect(page.locator(`[data-collection-id="${rpcStub.fixtureCollectionId}"]`)).toHaveAttribute(
      "data-drop-phase",
      "live",
    );
    await expect(page.locator(`[data-collection-id="${UPCOMING_ID}"]`)).toHaveAttribute(
      "data-drop-phase",
      "upcoming",
    );
    await expect(page.locator(`[data-collection-id="${ALLOWLIST_ID}"]`)).toHaveAttribute(
      "data-drop-phase",
      "allowlist",
    );
    await expect(page.locator(`[data-collection-id="${COMPLETED_ID}"]`)).toHaveAttribute(
      "data-drop-phase",
      "completed",
    );

    // Confirm Free Mint label & +0.1 NOID fee credit disclosure on Live card
    const liveCard = page.locator(`[data-collection-id="${rpcStub.fixtureCollectionId}"]`);
    await expect(liveCard).toContainText(/Free Mint/i);
    await expect(liveCard).toContainText(/0\.1 NOID/i);

    // Confirm ticking countdown on Upcoming card
    const upcomingCountdown = page
      .locator(`[data-collection-id="${UPCOMING_ID}"]`)
      .getByTestId("drop-card-countdown");
    await expect(upcomingCountdown).toBeVisible();
    const t1 = (await upcomingCountdown.innerText()).trim();
    await page.waitForTimeout(1_200);
    const t2 = (await upcomingCountdown.innerText()).trim();
    expect(t1.length).toBeGreaterThan(0);
    expect(t2).not.toBe(t1);

    // Desktop directory screenshot
    await page.screenshot({
      path: path.join(BRAIN_DIR, "drops-directory-desktop.png"),
      fullPage: true,
    });

    // Mobile directory screenshot (390x844)
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(150);
    await page.screenshot({
      path: path.join(BRAIN_DIR, "drops-directory-mobile.png"),
      fullPage: true,
    });
    await page.setViewportSize({ width: 1280, height: 800 });

    // Filter tabs work cleanly
    await page.getByTestId("drops-phase-tab-upcoming").click();
    await expect(page.getByTestId("drop-card")).toHaveCount(1);
    await page.getByTestId("drops-phase-tab-allowlist").click();
    await expect(page.getByTestId("drop-card")).toHaveCount(1);
    await page.getByTestId("drops-phase-tab-all").click();
    await expect(page.getByTestId("drop-card")).toHaveCount(4);

    // 2. Check Allowlist eligibility on Allowlist drop
    await page
      .locator(`[data-collection-id="${ALLOWLIST_ID}"]`)
      .getByTestId("drop-card-open-btn")
      .click();
    await expect(page.getByTestId("drop-detail-view")).toBeVisible();
    await expect(page.getByTestId("drop-detail-phase")).toContainText(/allowlist/i);
    await page.getByTestId("drop-eligibility-input").fill(rpcStub.fixtureAddress);
    await page.getByTestId("drop-eligibility-btn").click();
    await expect(page.getByTestId("drop-eligibility-result")).toContainText(/allowlist|eligible/i);

    await page.getByTestId("drop-back-btn").click();
    await expect(page.getByTestId("drops-directory")).toBeVisible();

    // 3. Open Live Free Mint drop detail
    await page
      .locator(`[data-collection-id="${rpcStub.fixtureCollectionId}"]`)
      .getByTestId("drop-card-open-btn")
      .click();
    await expect(page.getByTestId("drop-detail-view")).toBeVisible();
    await expect(page.getByTestId("drop-detail-name")).toHaveText("Web-Slingers Drop");
    await expect(page.getByTestId("drop-detail-progress-text")).toContainText("1 / 4");
    await expect(page.getByTestId("drop-cost-breakdown")).toContainText("0.000001");
    await expect(page.getByTestId("drop-cost-breakdown")).toContainText("0.1");
    await expect(page.getByTestId("drop-cost-breakdown")).toContainText("0.100001");

    // Trait filter narrows edition cards
    const traitFilters = page.getByTestId("drop-trait-filters");
    await expect(traitFilters).toBeVisible();
    await traitFilters.getByRole("button", { name: /Symbiote Black/i }).click();
    await expect(page.getByTestId("drop-edition-card")).toHaveCount(2);
    await traitFilters.getByRole("button", { name: /Symbiote Black/i }).click();
    await expect(page.getByTestId("drop-edition-card")).toHaveCount(4);

    // Desktop detail screenshot
    await page.screenshot({
      path: path.join(BRAIN_DIR, "drops-detail-desktop.png"),
      fullPage: true,
    });

    // Mobile detail screenshot
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(150);
    await page.screenshot({
      path: path.join(BRAIN_DIR, "drops-detail-mobile.png"),
      fullPage: true,
    });
    await page.setViewportSize({ width: 1280, height: 800 });

    // 4. Non-custodial buyer checkout (real WASM ZK buy_nft proof in Web Worker)
    await page.getByTestId("drop-wallet-mode").selectOption("spend");
    await page.getByTestId("drop-secret-input").fill(rpcStub.fixtureSecretHex);
    await page.getByTestId("drop-unlock-btn").click();
    await expect(page.getByTestId("drop-wallet-address")).toHaveText(rpcStub.fixtureAddress);
    await expect(page.getByTestId("drop-secret-input")).toHaveValue("");

    await page.getByTestId("drop-buy-quantity").fill("1");
    await expect(page.getByTestId("drop-checkout-total")).toContainText("0.100001");

    const submitCountBeforeBuy = rpcStub.requests.filter(
      (r) => r.method === "paranoid_submitTxIntent",
    ).length;

    // Clicking Buy opens the explicit approval modal with real drop/wallet/price info.
    await page.getByTestId("drop-buy-submit-btn").click();
    const buyModal = page.getByTestId("drop-buy-approval-modal");
    await expect(buyModal).toBeVisible();
    await expect(buyModal).toContainText("Confirm Drop Purchase");
    await expect(buyModal).toContainText("Web-Slingers Drop");
    await expect(buyModal).toContainText("1 NFT");
    await expect(buyModal.locator(`[title="${rpcStub.fixtureAddress}"]`)).toBeVisible();
    await expect(buyModal).toContainText("0.100001 NOID");
    await expect(buyModal).toContainText("Paid on-chain (calculated on prove)");
    await expect(page.getByTestId("drop-buy-approve-confirm-btn")).toHaveText(/Prove & Buy/);

    // Zero horizontal overflow at 1280x800 and 390x844 while Drop Buy modal is open.
    for (const vp of [
      { width: 1280, height: 800 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(vp);
      await page.waitForTimeout(100);
      const overflow = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      expect(
        overflow.scrollWidth,
        `Drop Buy modal horizontal overflow at ${vp.width}x${vp.height}`,
      ).toBeLessThanOrEqual(overflow.innerWidth + 1);
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(100);
    await page.screenshot({ path: path.join(ARTIFACT_DIR, "drop-buy-modal-desktop.png") });

    // Cancel closes the modal WITHOUT broadcasting any tx.
    await page.getByTestId("drop-buy-approve-cancel-btn").click();
    await expect(buyModal).toBeHidden();
    expect(
      rpcStub.requests.filter((r) => r.method === "paranoid_submitTxIntent").length,
    ).toBe(submitCountBeforeBuy);

    // Escape closes the idle modal WITHOUT broadcasting any tx.
    await page.getByTestId("drop-buy-submit-btn").click();
    await expect(buyModal).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(buyModal).toBeHidden();
    expect(
      rpcStub.requests.filter((r) => r.method === "paranoid_submitTxIntent").length,
    ).toBe(submitCountBeforeBuy);

    // Reopen and confirm via Prove & Buy; modal locks while proving and shows Done on completion.
    await page.getByTestId("drop-buy-submit-btn").click();
    await expect(buyModal).toBeVisible();
    await page.getByTestId("drop-buy-approve-confirm-btn").click();
    await expect(buyModal).toHaveAttribute("aria-busy", "true", { timeout: 5_000 });
    await expect(page.getByTestId("drop-buy-approve-cancel-btn")).toBeDisabled();
    await expect(page.getByTestId("drop-buy-approve-confirm-btn")).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(buyModal).toBeVisible();

    await expect(buyModal).toContainText("Purchase confirmed!", { timeout: 90_000 });
    await expect(buyModal).toContainText(/Edition #2 · tx [0-9a-f]{64}/);
    await page.getByTestId("drop-buy-approve-cancel-btn").click();
    await expect(buyModal).toBeHidden();

    // Wait for progress bar to advance from 1 / 4 -> 2 / 4 after real confirmation & confirm-purchase
    await expect(page.getByTestId("drop-detail-progress-text")).toContainText("2 / 4", {
      timeout: 90_000,
    });
    await expect(page.locator('[data-testid="drop-edition-card"][data-serial="2"]')).toHaveAttribute(
      "data-edition-status",
      "sold",
    );

    // 5. Creator Manager flow: unlock with creator manage token & cancel listing on #3
    await page.getByTestId("drop-creator-token-input").fill(CREATOR_TOKEN);
    await page.getByTestId("drop-creator-token-save-btn").click();
    const cancelBtn = page.getByTestId("drop-creator-cancel-3");
    await expect(cancelBtn).toBeVisible();
    await cancelBtn.click();
    await expect(page.locator('[data-testid="drop-edition-card"][data-serial="3"]')).toHaveAttribute(
      "data-edition-status",
      "cancelled",
      { timeout: 90_000 },
    );

    // 6. Verify LaunchView Drops settings & Free Mint preset button
    await page.locator("header").getByRole("link", { name: /\+ Create/ }).click();
    await page.locator("#tab-launch").click();
    await page.getByTestId("launch-drops-enabled").check();
    await page.getByTestId("launch-drops-free-mint-btn").click();
    await expect(page.getByTestId("launch-drops-price")).toHaveValue("0.000001");
    await expect(page.getByTestId("launch-drops-cost-preview")).toContainText("0.100001");

    // 7. Security & secret hygiene audit
    const secretLower = rpcStub.fixtureSecretHex.toLowerCase();
    for (const req of appServer.apiRequests) {
      expect(req.rawBody.toLowerCase()).not.toContain(secretLower);
    }
    for (const req of rpcStub.requests) {
      expect(req.rawBody.toLowerCase()).not.toContain(secretLower);
    }
    for (const resp of appServer.apiResponses) {
      expect(resp.rawBody).not.toContain(STUB_PYLON_API_KEY);
      expect(resp.rawBody).not.toContain(secretLower);
      expect(resp.rawBody).not.toContain(sha256Hex(CREATOR_TOKEN));
    }

    const storageAudit = await page.evaluate((forbidden) => {
      const entries: Record<string, string> = {};
      for (let i = 0; i < window.localStorage.length; i += 1) {
        const k = window.localStorage.key(i)!;
        entries[k] = window.localStorage.getItem(k) ?? "";
      }
      return {
        keys: Object.keys(entries),
        containsSecret: JSON.stringify(entries).toLowerCase().includes(forbidden),
        sessionLen: window.sessionStorage.length,
      };
    }, secretLower);
    expect(storageAudit.containsSecret).toBe(false);
    expect(storageAudit.sessionLen).toBe(0);
    // Only pylon_drop_manage_tokens allowed (never wallet secrets)
    for (const k of storageAudit.keys) {
      expect(k).toBe("pylon_drop_manage_tokens");
    }

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });
});

const WAVE_DROP_ID = "d".repeat(64);
const WAVE_CREATOR_TOKEN = "pyl_ct_e2e_wave_manage_token_9876543210";
const WRONG_WALLET_SECRET = "7f3c9a1e5b8d2046c3e7f1a90b5d4286e1c93a7f502d8b4e6a1c9f3075d24e8b";
const E2E_WAVE_ARTIFACT_DIR =
  "/home/michael/.gemini/antigravity/brain/88bcd5bc-9930-4e3d-b0e9-a25f0a76cdd3";

test.describe("Creator Manager Batch Wave Listing E2E", () => {
  let rpcStub: E2eRpcStub;
  let mediaStub: E2eMediaStub;
  let appServer: E2eAppServer;
  let dropsStore: MemoryDropsStore;

  test.beforeAll(async () => {
    mkdirSync(E2E_WAVE_ARTIFACT_DIR, { recursive: true });
    rpcStub = await startE2eRpcStub({
      apiKey: STUB_PYLON_API_KEY,
      skipTipChangedInjection: true,
    });
    mediaStub = await startE2eMediaStub({
      verifyReceipt: rpcStub.verifyReceipt,
      getReceiptMetadataHashes: rpcStub.getReceiptMetadataHashes,
      simulateTransient503Count: 0,
    });
    dropsStore = new MemoryDropsStore();

    const nowMs = Date.now();
    const creatorTokenHash = sha256Hex(WAVE_CREATOR_TOKEN);

    // Seed on-chain state for a list_when_live drop with 6 minted editions:
    // #1 unlisted, #2 cancelled, #3 unlisted, #4 unlisted, #5 listed, #6 sold.
    rpcStub.seedCollection({
      collection_id: WAVE_DROP_ID,
      creator: rpcStub.fixtureAddress,
      maximum_items: "6",
      issued_items: "6",
      metadata_hash: "d".repeat(64),
    });
    for (const serial of ["1", "2", "3", "4"]) {
      rpcStub.seedHolding({
        collection_id: WAVE_DROP_ID,
        serial,
        owner: rpcStub.fixtureAddress,
        metadata_hash: `${serial}${serial}`.repeat(32),
      });
    }
    rpcStub.seedListing({
      collection_id: WAVE_DROP_ID,
      serial: "5",
      seller: rpcStub.fixtureAddress,
      ask_micronoid: "1500000",
      expiry_height: 300_000,
      metadata_hash: "55".repeat(32),
    });

    await dropsStore.createDrop({
      collectionId: WAVE_DROP_ID,
      creatorAddress: rpcStub.fixtureAddress,
      creatorTokenHash,
      name: "Batch Wave Robots",
      description: "Live list_when_live drop for batch wave listing E2E coverage.",
      website: "https://example.com/batchwave",
      coverImageHash: null,
      collectionMetadataHash: "d".repeat(64),
      totalSupply: 6,
      mintedCount: 6,
      listedCount: 1,
      soldCount: 1,
      mintPriceMicronoid: "1500000",
      allowlistEnabled: false,
      allowlistStartAt: null,
      allowlistPriceMicronoid: null,
      startAt: new Date(nowMs - 20 * 60_000).toISOString(),
      endAt: new Date(nowMs + 24 * 60 * 60_000).toISOString(),
      startHeight: null,
      endHeight: null,
      maxPerAddress: 6,
      maxPerTx: 6,
      listingStrategy: "list_when_live",
      proofReceiptTxid: "e".repeat(64),
      published: true,
      syncedAt: new Date(nowMs).toISOString(),
    });
    await recomputeEditionRarityAndSave(dropsStore, WAVE_DROP_ID, [
      {
        collectionId: WAVE_DROP_ID,
        serial: 1,
        name: "Wave Bot #1",
        metadataHash: "11".repeat(32),
        imageHash: null,
        attributes: [{ trait_type: "Chassis", value: "Cobalt" }],
        status: "unlisted",
      },
      {
        collectionId: WAVE_DROP_ID,
        serial: 2,
        name: "Wave Bot #2",
        metadataHash: "22".repeat(32),
        imageHash: null,
        attributes: [{ trait_type: "Chassis", value: "Amber" }],
        status: "cancelled",
      },
      {
        collectionId: WAVE_DROP_ID,
        serial: 3,
        name: "Wave Bot #3",
        metadataHash: "33".repeat(32),
        imageHash: null,
        attributes: [{ trait_type: "Chassis", value: "Cobalt" }],
        status: "unlisted",
      },
      {
        collectionId: WAVE_DROP_ID,
        serial: 4,
        name: "Wave Bot #4",
        metadataHash: "44".repeat(32),
        imageHash: null,
        attributes: [{ trait_type: "Chassis", value: "Mint" }],
        status: "unlisted",
      },
      {
        collectionId: WAVE_DROP_ID,
        serial: 5,
        name: "Wave Bot #5",
        metadataHash: "55".repeat(32),
        imageHash: null,
        attributes: [{ trait_type: "Chassis", value: "Mint" }],
        status: "listed",
        askMicronoid: "1500000",
        listingExpiryHeight: 300_000,
      },
      {
        collectionId: WAVE_DROP_ID,
        serial: 6,
        name: "Wave Bot #6",
        metadataHash: "66".repeat(32),
        imageHash: null,
        attributes: [{ trait_type: "Chassis", value: "Amber" }],
        status: "sold",
        buyerAddress: "o1previousbuyer000000000000000000000",
        soldPriceMicronoid: "1500000",
        soldAt: new Date(nowMs - 5 * 60_000).toISOString(),
      },
    ]);

    const config: ServerConfig = {
      port: 0,
      pylonRpcUrl: rpcStub.url,
      pylonApiKey: STUB_PYLON_API_KEY,
      mediaUrl: mediaStub.baseUrl,
      mediaOrigin: mediaStub.origin,
      mediaConfigError: null,
      allowedWebOrigin: "",
      rpcTimeoutMs: 15_000,
      supabaseUrl: null,
      supabasePublishableKey: null,
      supabaseSecretKey: null,
    };
    appServer = await startE2eAppServer(config, { dropsStore });
  });

  test.afterAll(async () => {
    await appServer?.close();
    await mediaStub?.close();
    await rpcStub?.close();
  });

  test("wrong-wallet guard, selection controls, unsaved draft isolation, sequential wave listing with single final refresh, and 1440x960 screenshots", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    await page.route(/https:\/\/fonts\.(googleapis|gstatic)\.com\//, (route) =>
      route.fulfill({ status: 200, contentType: "text/css", body: "" }),
    );

    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(`${appServer.baseUrl}/#/drops/${WAVE_DROP_ID}`, { waitUntil: "networkidle" });
    await expect(page.getByTestId("drop-detail-name")).toHaveText("Batch Wave Robots");

    // 1. Unlock Creator Manager with creator manage token.
    await page.getByTestId("drop-creator-token-input").fill(WAVE_CREATOR_TOKEN);
    await page.getByTestId("drop-creator-token-save-btn").click();
    const waveSection = page.getByTestId("drop-wave-section");
    await expect(waveSection).toBeVisible();

    // 2. Wrong-wallet guard blocks batch wave listing with a clear error.
    await page.getByTestId("drop-wallet-mode").selectOption("spend");
    await page.getByTestId("drop-secret-input").fill(WRONG_WALLET_SECRET);
    await page.getByTestId("drop-unlock-btn").click();
    await expect(page.getByTestId("drop-wallet-address")).toBeVisible();
    await expect(page.getByTestId("drop-wallet-address")).not.toHaveText(rpcStub.fixtureAddress);

    await page.getByTestId("drop-wave-open-btn").click();
    await expect(page.getByTestId("drop-wave-error")).toContainText(/creator wallet|mismatch|does not match/i);
    await expect(page.getByTestId("drop-wave-approval-modal")).toBeHidden();

    // 3. Single-edition list & cancel guards also block wrong wallet without broadcasting.
    const submitBeforeGuards = rpcStub.submittedIntents.length;
    await page.getByTestId("drop-creator-list-1").click();
    await expect(page.getByTestId("drop-detail-view")).toContainText(/creator wallet|does not match/i);
    await page.getByTestId("drop-creator-cancel-5").click();
    await expect(page.getByTestId("drop-detail-view")).toContainText(/creator wallet|does not match/i);
    expect(rpcStub.submittedIntents.length).toBe(submitBeforeGuards);

    // 4. Switch to real creator wallet.
    await page.getByTestId("drop-lock-btn").click();
    await page.getByTestId("drop-wallet-mode").selectOption("spend");
    await page.getByTestId("drop-secret-input").fill(rpcStub.fixtureSecretHex);
    await page.getByTestId("drop-unlock-btn").click();
    await expect(page.getByTestId("drop-wallet-address")).toHaveText(rpcStub.fixtureAddress);

    // 5. Unsaved Settings draft does NOT affect wave ask price (defaults to saved 1.5 NOID).
    await expect(page.getByTestId("drop-wave-price")).toHaveValue("1.5");
    await page.getByTestId("drop-manager-price").fill("99.99");
    await expect(page.getByTestId("drop-wave-price")).toHaveValue("1.5");

    // 6. Count presets + Include cancelled toggle + Serial range + explicit wave price + ETA preview.
    // Default excludes cancelled (#2): eligible are #1, #3, #4 (3 editions).
    await expect(page.getByTestId("drop-wave-preview")).toContainText("3 editions");
    await expect(page.getByTestId("drop-wave-range-preview")).toContainText("#1");
    await expect(page.getByTestId("drop-wave-eta")).toContainText(/ETA ~30s/i);

    await page.getByTestId("drop-wave-preset-10").click();
    await expect(page.getByTestId("drop-wave-count")).toHaveValue("10");
    await expect(page.getByTestId("drop-wave-preview")).toContainText("3 editions");

    await page.getByTestId("drop-wave-include-cancelled").check();
    await expect(page.getByTestId("drop-wave-preview")).toContainText("4 editions");
    await expect(page.getByTestId("drop-wave-range-preview")).toContainText("#1–#4");
    await expect(page.getByTestId("drop-wave-eta")).toContainText(/ETA ~40s/i);

    await page.getByTestId("drop-wave-preset-all").click();
    await expect(page.getByTestId("drop-wave-preview")).toContainText("4 editions");

    // Narrow with serial range 1..3 (includes #1 unlisted, #2 cancelled, #3 unlisted).
    await page.getByTestId("drop-wave-mode").selectOption("range");
    await page.getByTestId("drop-wave-start-serial").fill("1");
    await page.getByTestId("drop-wave-end-serial").fill("3");
    await expect(page.getByTestId("drop-wave-preview")).toContainText("3 editions");
    await expect(page.getByTestId("drop-wave-range-preview")).toContainText("#1–#3");
    await expect(page.getByTestId("drop-wave-eta")).toContainText(/ETA ~30s/i);

    // Explicit wave price distinct from both saved 1.5 NOID and unsaved draft 99.99 NOID.
    await page.getByTestId("drop-wave-price").fill("2.25");

    // Screenshot 1: Creator Manager with Batch Wave Listing controls (1440x960).
    await waveSection.scrollIntoViewIfNeeded();
    await page.waitForTimeout(120);
    await page.screenshot({
      path: path.join(E2E_WAVE_ARTIFACT_DIR, "batch-wave-controls.png"),
      fullPage: false,
    });

    // 7. Open TxApprovalModal review dialog before confirming.
    await page.getByTestId("drop-wave-open-btn").click();
    const waveModal = page.getByTestId("drop-wave-approval-modal");
    await expect(waveModal).toBeVisible();
    await expect(waveModal).toContainText("Review Wave Listing");
    await expect(waveModal).toContainText("Batch Wave Robots");
    await expect(waveModal).toContainText("#1–#3");
    await expect(waveModal).toContainText("2.25 NOID");
    await expect(waveModal).toContainText(/~30s/i);
    await expect(waveModal.locator(`[title="${rpcStub.fixtureAddress}"]`)).toBeVisible();

    // Screenshot 2: TxApprovalModal review dialog before confirming the wave (1440x960).
    await page.waitForTimeout(120);
    await page.screenshot({
      path: path.join(E2E_WAVE_ARTIFACT_DIR, "batch-wave-modal-review.png"),
      fullPage: false,
    });

    const chainInfoCallsBefore = rpcStub.requests.filter(
      (r) => r.method === "paranoid_getChainInfo",
    ).length;
    const isDetailGet = (r: { method: string; url: string }) =>
      r.method === "GET" && r.url.split("?")[0] === `/api/drops/${WAVE_DROP_ID}`;
    const isConfirmListingPost = (r: { method: string; url: string }) =>
      r.method === "POST" && r.url.split("?")[0] === `/api/drops/${WAVE_DROP_ID}/confirm-listing`;
    const apiIdxBeforeWave = appServer.apiRequests.length;
    const listIntentsBefore = rpcStub.submittedIntents.filter((i) => i.action === "list_nft").length;

    // 8. Confirm wave listing sequentially and verify progress updates & Stop button.
    await page.getByTestId("drop-wave-confirm-btn").click();
    await expect(waveModal).toHaveAttribute("aria-busy", "true", { timeout: 5_000 });
    await expect(page.getByTestId("drop-wave-stop-btn")).toBeVisible();
    await expect(page.getByTestId("drop-wave-stop-btn")).toBeEnabled();

    await expect(waveModal).toContainText("Listed 3 editions!", { timeout: 120_000 });
    await expect(waveModal).toContainText(/Edition #1 · tx [0-9a-f]{64}/);
    await expect(waveModal).toContainText(/Edition #2 · tx [0-9a-f]{64}/);
    await expect(waveModal).toContainText(/Edition #3 · tx [0-9a-f]{64}/);

    // Wait briefly to confirm only ONE final detail refresh ran (no per-edition thrashing).
    await page.waitForTimeout(400);
    const waveApiSlice = appServer.apiRequests.slice(apiIdxBeforeWave);
    const confirmIndices = waveApiSlice
      .map((r, idx) => (isConfirmListingPost(r) ? idx : -1))
      .filter((idx) => idx >= 0);
    expect(confirmIndices).toHaveLength(3);
    const firstConfirmIdx = confirmIndices[0]!;
    const lastConfirmIdx = confirmIndices[confirmIndices.length - 1]!;
    const getsDuringLoop = waveApiSlice
      .slice(firstConfirmIdx, lastConfirmIdx + 1)
      .filter(isDetailGet);
    expect(
      getsDuringLoop,
      `Expected zero detail GETs between confirm-listing calls; wave API sequence: ${waveApiSlice.map((r) => `${r.method} ${r.url}`).join(", ")}`,
    ).toHaveLength(0);
    const getsAfterLoop = waveApiSlice.slice(lastConfirmIdx + 1).filter(isDetailGet);
    expect(
      getsAfterLoop,
      `Expected 1 final detail GET after wave completion; wave API sequence: ${waveApiSlice.map((r) => `${r.method} ${r.url}`).join(", ")}`,
    ).toHaveLength(1);

    // Fresh paranoid_getChainInfo was called before computing expiryHeight.
    const chainInfoCallsAfter = rpcStub.requests.filter(
      (r) => r.method === "paranoid_getChainInfo",
    ).length;
    expect(chainInfoCallsAfter).toBeGreaterThan(chainInfoCallsBefore);

    // All 3 list_nft intents confirmed on-chain with distinct txids.
    const waveIntents = rpcStub.submittedIntents
      .slice(listIntentsBefore)
      .filter((i) => i.action === "list_nft" && i.collectionId === WAVE_DROP_ID);
    expect(waveIntents).toHaveLength(3);
    expect(new Set(waveIntents.map((i) => i.txid)).size).toBe(3);

    // Backend store updated #1, #2, #3 to listed at 2.25 NOID (2250000 micronoid); #4-#6 unchanged.
    const backendEditions = await dropsStore.getEditions(WAVE_DROP_ID);
    const bySerial = new Map(backendEditions.map((e) => [e.serial, e]));
    for (const serial of [1, 2, 3]) {
      expect(bySerial.get(serial)?.status).toBe("listed");
      expect(bySerial.get(serial)?.askMicronoid).toBe("2250000");
    }
    expect(bySerial.get(4)?.status).toBe("unlisted");
    expect(bySerial.get(5)?.status).toBe("listed");
    expect(bySerial.get(5)?.askMicronoid).toBe("1500000");
    expect(bySerial.get(6)?.status).toBe("sold");

    // Close modal and verify editions transitioned to listed on the page.
    await page.getByTestId("drop-wave-cancel-btn").click();
    await expect(waveModal).toBeHidden();
    for (const serial of [1, 2, 3]) {
      await expect(
        page.locator(`[data-testid="drop-edition-card"][data-serial="${serial}"]`),
      ).toHaveAttribute("data-edition-status", "listed");
    }
    await expect(
      page.locator('[data-testid="drop-edition-card"][data-serial="4"]'),
    ).toHaveAttribute("data-edition-status", "unlisted");
    await expect(
      page.locator('[data-testid="drop-edition-card"][data-serial="5"]'),
    ).toHaveAttribute("data-edition-status", "listed");
    await expect(
      page.locator('[data-testid="drop-edition-card"][data-serial="6"]'),
    ).toHaveAttribute("data-edition-status", "sold");

    // Screenshot 3: After the wave completes with editions listed (1440x960).
    await page.locator('[data-testid="drop-edition-card"][data-serial="1"]').scrollIntoViewIfNeeded();
    await page.waitForTimeout(120);
    await page.screenshot({
      path: path.join(E2E_WAVE_ARTIFACT_DIR, "batch-wave-completed.png"),
      fullPage: false,
    });

    // Secret hygiene check (neither creator nor wrong wallet secret leaked).
    const forbiddenSecrets = [
      rpcStub.fixtureSecretHex.toLowerCase(),
      WRONG_WALLET_SECRET.toLowerCase(),
    ];
    for (const req of appServer.apiRequests) {
      for (const s of forbiddenSecrets) expect(req.rawBody.toLowerCase()).not.toContain(s);
    }
    for (const req of rpcStub.requests) {
      for (const s of forbiddenSecrets) expect(req.rawBody.toLowerCase()).not.toContain(s);
    }

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test("distinguishes post-confirm confirm-listing failure with txid, Sync Chain hint, and Close & Sync Chain button", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    await page.route(/https:\/\/fonts\.(googleapis|gstatic)\.com\//, (route) =>
      route.fulfill({ status: 200, contentType: "text/css", body: "" }),
    );
    await page.route(`**/api/drops/${WAVE_DROP_ID}/confirm-listing`, (route) =>
      route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "Simulated confirm-listing outage" }),
      }),
    );

    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(`${appServer.baseUrl}/#/drops/${WAVE_DROP_ID}`, { waitUntil: "networkidle" });
    await page.getByTestId("drop-creator-token-input").fill(WAVE_CREATOR_TOKEN);
    await page.getByTestId("drop-creator-token-save-btn").click();
    await page.getByTestId("drop-wallet-mode").selectOption("spend");
    await page.getByTestId("drop-secret-input").fill(rpcStub.fixtureSecretHex);
    await page.getByTestId("drop-unlock-btn").click();
    await expect(page.getByTestId("drop-wallet-address")).toHaveText(rpcStub.fixtureAddress);

    // Select exactly 1 eligible edition so this test works independently of prior test state.
    await page.getByTestId("drop-wave-mode").selectOption("count");
    await page.getByTestId("drop-wave-count").fill("1");
    await expect(page.getByTestId("drop-wave-preview")).toContainText("1 edition");
    await expect(page.getByTestId("drop-wave-range-preview")).toContainText(/#[1-4]/);

    const intentsBefore = rpcStub.submittedIntents.length;
    await page.getByTestId("drop-wave-open-btn").click();
    const waveModal = page.getByTestId("drop-wave-approval-modal");
    await expect(waveModal).toBeVisible();
    await page.getByTestId("drop-wave-confirm-btn").click();

    // Error clearly distinguishes on-chain confirmation vs Launchpad confirm-listing pending.
    await expect(waveModal).toContainText("confirmed on-chain", { timeout: 90_000 });
    await expect(waveModal).toContainText("confirm-listing is pending");
    await expect(waveModal).toContainText("Simulated confirm-listing outage");
    await expect(waveModal).toContainText("Sync Chain");

    const latestTx = rpcStub.submittedIntents[rpcStub.submittedIntents.length - 1]!;
    expect(rpcStub.submittedIntents.length).toBe(intentsBefore + 1);
    await expect(waveModal).toContainText(latestTx.txid);

    // Confirm button becomes "Close & Sync Chain", triggers POST /sync, and closes cleanly without re-broadcasting.
    const isSyncPost = (r: { method: string; url: string }) =>
      r.method === "POST" && r.url.split("?")[0] === `/api/drops/${WAVE_DROP_ID}/sync`;
    const syncCallsBefore = appServer.apiRequests.filter(isSyncPost).length;
    await expect(page.getByTestId("drop-wave-confirm-btn")).toHaveText("Close & Sync Chain");
    const syncRespPromise = page.waitForResponse(
      (res) =>
        res.request().method() === "POST" &&
        new URL(res.url()).pathname === `/api/drops/${WAVE_DROP_ID}/sync`,
    );
    await page.getByTestId("drop-wave-confirm-btn").click();
    await expect(waveModal).toBeHidden();
    const syncResp = await syncRespPromise;
    expect(syncResp.status()).toBe(200);
    expect(appServer.apiRequests.filter(isSyncPost).length).toBe(syncCallsBefore + 1);
    await expect(page.getByTestId("drop-detail-view")).toContainText(
      "Synced collection and listing state from chain.",
    );
    expect(rpcStub.submittedIntents.length).toBe(intentsBefore + 1);

    expect(pageErrors).toEqual([]);
  });
});
