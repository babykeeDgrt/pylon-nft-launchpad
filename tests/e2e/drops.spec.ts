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
