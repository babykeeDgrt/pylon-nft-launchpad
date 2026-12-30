import { mkdirSync } from "node:fs";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { expect, test, type Page } from "@playwright/test";
import type { ServerConfig } from "../../apps/server/dist/config.js";
import { MemoryDropsStore } from "../../apps/server/dist/drops-store.js";
import { startE2eMediaStub, type E2eMediaStub } from "./media-stub.js";
import { startE2eRpcStub, type E2eRpcStub } from "./rpc-stub.js";
import { startE2eAppServer, type E2eAppServer } from "./static-server.js";

const BRAIN_DIR =
  "/home/michael/.gemini/antigravity/brain/bf6a169b-2d7b-456a-b6b1-7737ca7e9b17";
const STUB_PYLON_API_KEY = "pyl_sk_e2e_wallet_secret_never_leak";

const COLLECTION_A = "11".repeat(32);
const COLLECTION_B = "22".repeat(32);

const META_HASH_A1 = "a1".repeat(32);
const META_HASH_A2 = "a2".repeat(32);
const META_HASH_B1 = "b1".repeat(32);
const META_HASH_A3_LISTED = "a3".repeat(32);

const IMG_HASH_A1 = "c1".repeat(32);
const IMG_HASH_A2 = "c2".repeat(32);
const IMG_HASH_B1 = "c3".repeat(32);
const IMG_HASH_A3_LISTED = "c4".repeat(32);

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc ^= bytes[i]!;
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makePixelAvatarPng(
  bg: [number, number, number, number],
  fg: [number, number, number, number],
): Buffer {
  const w = 32;
  const h = 32;
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = 1 + w * 4;
  const raw = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y += 1) {
    raw[y * stride] = 0;
    for (let x = 0; x < w; x += 1) {
      const px = y * stride + 1 + x * 4;
      const isCenter = x >= 8 && x < 24 && y >= 8 && y < 24;
      const c = isCenter ? fg : bg;
      raw[px] = c[0];
      raw[px + 1] = c[1];
      raw[px + 2] = c[2];
      raw[px + 3] = c[3];
    }
  }
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

async function assertNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(
    metrics.scrollWidth,
    `Horizontal overflow on ${label}: scrollWidth=${metrics.scrollWidth} innerWidth=${metrics.innerWidth}`,
  ).toBeLessThanOrEqual(metrics.innerWidth + 1);
}

async function assertAllVisibleImagesLoaded(page: Page, label: string): Promise<void> {
  const broken = await page.evaluate(() => {
    const imgs = Array.from(document.querySelectorAll("img"));
    return imgs
      .filter((img) => {
        const r = img.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && img.offsetParent !== null;
      })
      .filter((img) => !img.complete || img.naturalWidth === 0)
      .map((img) => ({ src: img.getAttribute("src") ?? "", alt: img.getAttribute("alt") ?? "" }));
  });
  expect(broken, `Broken images on ${label}`).toEqual([]);
}

const VIEWPORTS = [
  { width: 1280, height: 800 },
  { width: 768, height: 1024 },
  { width: 390, height: 844 },
];

test.describe("Browser Wallet Drawer E2E (real WASM ZK PagedSpend + NOIDAS21 holdings + transfer_nft)", () => {
  let rpcStub: E2eRpcStub;
  let mediaStub: E2eMediaStub;
  let appServer: E2eAppServer;
  let dropsStore: MemoryDropsStore;

  test.beforeAll(async () => {
    mkdirSync(BRAIN_DIR, { recursive: true });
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

    // Seed two collections and NFT holdings + 1 listing for the fixture wallet.
    rpcStub.seedCollection({
      collection_id: COLLECTION_A,
      creator: rpcStub.fixtureAddress,
      maximum_items: "10",
      issued_items: "3",
      metadata_hash: "aa".repeat(32),
    });
    rpcStub.seedCollection({
      collection_id: COLLECTION_B,
      creator: rpcStub.fixtureAddress,
      maximum_items: "5",
      issued_items: "1",
      metadata_hash: "bb".repeat(32),
    });
    rpcStub.seedHolding({
      collection_id: COLLECTION_A,
      serial: "1",
      owner: rpcStub.fixtureAddress,
      metadata_hash: META_HASH_A1,
    });
    rpcStub.seedHolding({
      collection_id: COLLECTION_A,
      serial: "2",
      owner: rpcStub.fixtureAddress,
      metadata_hash: META_HASH_A2,
    });
    rpcStub.seedHolding({
      collection_id: COLLECTION_B,
      serial: "1",
      owner: rpcStub.fixtureAddress,
      metadata_hash: META_HASH_B1,
    });
    rpcStub.seedListing({
      collection_id: COLLECTION_A,
      serial: "3",
      seller: rpcStub.fixtureAddress,
      ask_micronoid: "5000000",
      expiry_height: 300_000,
      metadata_hash: META_HASH_A3_LISTED,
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

  test("generate, backup, lock/wipe, import, receive QR, send NOID (PagedSpend), NFT gallery, transfer_nft, and responsive checks", async ({
    page,
    context,
  }) => {
    const pageErrors: string[] = [];
    const unexpectedConsoleErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        unexpectedConsoleErrors.push(msg.text());
      }
    });

    // Grant clipboard permissions so Copy buttons verify real clipboard writes.
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);

    // Serve valid metadata JSON and PNG images for the seeded NFTs cleanly.
    const metadataFixtures: Record<string, { name: string; description: string; image: { hash: string; media_type: string; width: number; height: number; bytes: number } }> = {
      [META_HASH_A1]: {
        name: "SunnyBot #1",
        description: "Cheerful arcade bot.",
        image: { hash: IMG_HASH_A1, media_type: "image/png", width: 32, height: 32, bytes: 120 },
      },
      [META_HASH_A2]: {
        name: "SunnyBot #2",
        description: "Sky-blue visor edition.",
        image: { hash: IMG_HASH_A2, media_type: "image/png", width: 32, height: 32, bytes: 120 },
      },
      [META_HASH_B1]: {
        name: "NeonCube #1",
        description: "Purple studio relic.",
        image: { hash: IMG_HASH_B1, media_type: "image/png", width: 32, height: 32, bytes: 120 },
      },
      [META_HASH_A3_LISTED]: {
        name: "SunnyBot #3",
        description: "Listed edition.",
        image: { hash: IMG_HASH_A3_LISTED, media_type: "image/png", width: 32, height: 32, bytes: 120 },
      },
    };
    const imageFixtures: Record<string, Buffer> = {
      [IMG_HASH_A1]: makePixelAvatarPng([255, 253, 247, 255], [255, 90, 95, 255]),
      [IMG_HASH_A2]: makePixelAvatarPng([255, 253, 247, 255], [56, 189, 248, 255]),
      [IMG_HASH_B1]: makePixelAvatarPng([255, 248, 231, 255], [176, 38, 255, 255]),
      [IMG_HASH_A3_LISTED]: makePixelAvatarPng([255, 253, 247, 255], [250, 204, 21, 255]),
    };

    await page.route("**/api/media/metadata/*.json", async (route) => {
      const match = route.request().url().match(/\/metadata\/([0-9a-f]{64})\.json/i);
      const hash = match?.[1]?.toLowerCase() ?? "";
      const meta = metadataFixtures[hash];
      if (!meta) {
        await route.fulfill({ status: 404, contentType: "application/json", body: '{"error":"not found"}' });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ schema: 1, kind: "nft", ...meta }),
      });
    });

    await page.route("**/api/media/images/*.png", async (route) => {
      const match = route.request().url().match(/\/images\/([0-9a-f]{64})\.png/i);
      const hash = match?.[1]?.toLowerCase() ?? "";
      const png = imageFixtures[hash];
      if (!png) {
        await route.fulfill({ status: 404, contentType: "application/json", body: '{"error":"not found"}' });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "image/png",
        body: png,
      });
    });

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${appServer.baseUrl}/#/drops`, { waitUntil: "networkidle" });

    // 1. Open Wallet drawer from navbar button.
    await expect(page.getByTestId("wallet-nav-btn")).toBeVisible();
    await page.getByTestId("wallet-nav-btn").click();
    const drawer = page.getByTestId("wallet-drawer");
    await expect(drawer).toBeVisible();
    await expect(drawer).toHaveAttribute("aria-modal", "true");

    // Screenshot 1: Locked / Generate view
    await page.getByRole("tab", { name: /Generate New/i }).click();
    await expect(page.getByTestId("wallet-generate-btn")).toBeVisible();
    await page.screenshot({
      path: path.join(BRAIN_DIR, "wallet-locked-generate.png"),
      fullPage: false,
    });

    // 2. Generate a new wallet + verify one-time backup warning & copy/acknowledge flow.
    await page.getByTestId("wallet-generate-mode").selectOption("spend");
    await page.getByTestId("wallet-generate-btn").click();
    await expect(page.getByTestId("wallet-backup-panel")).toBeVisible();
    const generatedSecret = (await page.getByTestId("wallet-backup-secret").innerText()).trim();
    expect(generatedSecret).toMatch(/^[0-9a-f]{64}$/);
    await page.getByTestId("wallet-backup-copy-btn").click();
    await expect(page.getByTestId("wallet-backup-copy-btn")).toContainText(/Copied/i);
    await expect(page.getByTestId("wallet-backup-continue-btn")).toBeDisabled();
    await page.getByTestId("wallet-backup-confirm-checkbox").check();
    await expect(page.getByTestId("wallet-backup-continue-btn")).toBeEnabled();
    await page.getByTestId("wallet-backup-continue-btn").click();

    // Capture the real WASM-derived recipient address for Send NOID & Send NFT tests.
    await expect(page.getByTestId("wallet-receive-address")).toBeVisible();
    const recipientAddress = (await page.getByTestId("wallet-receive-address").innerText()).trim();
    expect(recipientAddress).toMatch(/^o1[a-z0-9]+$/);
    expect(recipientAddress).not.toBe(rpcStub.fixtureAddress);
    await expect(page.getByTestId("wallet-backup-secret")).toHaveCount(0);

    // 3. Lock & Wipe state, then import fixture wallet (spend mode) and check balance.
    await page.getByTestId("wallet-lock-btn").click();
    await expect(page.getByTestId("wallet-active-address")).toHaveCount(0);
    await page.getByRole("tab", { name: /Import Wallet/i }).click();
    await expect(page.getByTestId("wallet-import-secret")).toBeVisible();

    await page.getByTestId("wallet-import-mode").selectOption("spend");
    await page.getByTestId("wallet-import-secret").fill(rpcStub.fixtureSecretHex);
    await page.getByTestId("wallet-import-btn").click();

    await expect(page.getByTestId("wallet-active-address")).toBeVisible();
    await expect(page.getByTestId("wallet-balance")).toContainText(/250/, { timeout: 15_000 });
    await expect(page.getByTestId("wallet-import-secret")).toHaveCount(0);

    // 4. Receive tab: full o1... address, Copy button, crisp inline SVG QR.
    await page.getByTestId("wallet-tab-receive").click();
    await expect(page.getByTestId("wallet-receive-address")).toHaveText(rpcStub.fixtureAddress);
    const qrSvg = page.getByTestId("wallet-qr-svg");
    await expect(qrSvg).toBeVisible();
    const qrPathD = await qrSvg.locator("path").first().getAttribute("d");
    expect((qrPathD ?? "").length).toBeGreaterThan(100);
    await page.getByTestId("wallet-copy-address-btn").click();
    await expect(page.getByTestId("wallet-copy-address-btn")).toContainText(/Copied/i);

    // Screenshot 2: Receive QR
    await page.screenshot({
      path: path.join(BRAIN_DIR, "wallet-receive-qr.png"),
      fullPage: false,
    });

    // Responsive check on Receive tab at 1280x800, 768x1024, 390x844
    for (const vp of VIEWPORTS) {
      await page.setViewportSize(vp);
      await page.waitForTimeout(100);
      await assertNoHorizontalOverflow(page, `Wallet Receive ${vp.width}x${vp.height}`);
    }
    await page.setViewportSize({ width: 1280, height: 800 });

    // 5. Send NOID tab: invalid address error, valid recipient + amount, Review step, Prove & Send.
    await page.getByTestId("wallet-tab-send").click();
    await page.getByTestId("wallet-send-recipient").fill("not-a-valid-address");
    await page.getByTestId("wallet-send-recipient").blur();
    await expect(page.getByTestId("wallet-send-recipient-error")).toBeVisible();

    await page.getByTestId("wallet-send-recipient").fill(recipientAddress);
    await page.getByTestId("wallet-send-recipient").blur();
    await expect(page.getByTestId("wallet-send-recipient-error")).toHaveCount(0);

    await page.getByTestId("wallet-send-amount").fill("10");
    await page.getByTestId("wallet-send-review-btn").click();
    const sendReview = page.getByTestId("wallet-send-review");
    await expect(sendReview).toBeVisible();
    await expect(sendReview).toContainText(/Fee/i);
    await expect(sendReview).toContainText(/Change/i);

    // Screenshot 3: Send Review
    await page.screenshot({
      path: path.join(BRAIN_DIR, "wallet-send-review.png"),
      fullPage: false,
    });

    await page.getByTestId("wallet-send-confirm-btn").click();
    await expect(page.getByTestId("wallet-send-result")).toBeVisible({ timeout: 90_000 });
    const sendTxid = (await page.getByTestId("wallet-send-txid").innerText()).trim();
    expect(sendTxid).toMatch(/^[0-9a-f]{64}$/);

    // Verify stub slots were deducted for sender and credited to recipient.
    const senderSlotsAfter = rpcStub.getSlots(rpcStub.fixtureAddress);
    const recipientSlotsAfter = rpcStub.getSlots(recipientAddress);
    expect(recipientSlotsAfter.length).toBeGreaterThan(0);
    expect(recipientSlotsAfter.reduce((sum, s) => sum + BigInt(s.value), 0n)).toBe(10_000_000n);
    expect(senderSlotsAfter.reduce((sum, s) => sum + BigInt(s.value), 0n)).toBeLessThan(240_000_000n);

    // 6. NFTs tab: gallery displays verified NFTs grouped by collection, filter pills/search work.
    await page.getByTestId("wallet-tab-nfts").click();
    await expect(page.getByTestId("wallet-nft-card").first()).toBeVisible({ timeout: 20_000 });
    // 3 owned NFTs + 1 listed NFT (wait: listings may be merged or shown separately — verify >= 3)
    const initialCardCount = await page.getByTestId("wallet-nft-card").count();
    expect(initialCardCount).toBeGreaterThanOrEqual(3);

    // Verify images loaded cleanly in NFT gallery
    await assertAllVisibleImagesLoaded(page, "Wallet NFTs gallery");

    // Screenshot 4: NFTs Gallery
    await page.screenshot({
      path: path.join(BRAIN_DIR, "wallet-nfts-gallery.png"),
      fullPage: false,
    });

    // Responsive check on NFTs Gallery at 1280x800, 768x1024, 390x844
    for (const vp of VIEWPORTS) {
      await page.setViewportSize(vp);
      await page.waitForTimeout(100);
      await assertNoHorizontalOverflow(page, `Wallet NFTs ${vp.width}x${vp.height}`);
      await assertAllVisibleImagesLoaded(page, `Wallet NFTs ${vp.width}x${vp.height}`);
    }
    await page.setViewportSize({ width: 1280, height: 800 });

    // Filter pills & search
    await page.getByTestId("wallet-nfts-filter-listed").click();
    await expect(page.getByTestId("wallet-nft-card")).toHaveCount(1);
    await page.getByTestId("wallet-nfts-filter-collections").click();
    await expect(page.getByTestId("wallet-collection-card")).toHaveCount(2);
    await page.getByTestId("wallet-nfts-filter-all").click();
    await page.getByTestId("wallet-nfts-search").fill("NeonCube");
    await expect(page.getByTestId("wallet-nft-card")).toHaveCount(1);
    await page.getByTestId("wallet-nfts-search").fill("");
    await expect(page.getByTestId("wallet-nft-card")).toHaveCount(initialCardCount);

    // 7. Send NFT (transfer_nft): inspect card, enter recipient, review, prove & submit, confirmation + gallery refresh.
    await page.getByTestId("wallet-nft-card").filter({ hasText: "SunnyBot #1" }).click();
    await expect(page.getByTestId("wallet-nft-detail")).toBeVisible();
    await page.getByTestId("wallet-nft-recipient").fill(recipientAddress);
    await page.getByTestId("wallet-nft-review-btn").click();
    await expect(page.getByTestId("wallet-nft-review")).toBeVisible();
    await page.getByTestId("wallet-nft-send-btn").click();
    await expect(page.getByTestId("wallet-nft-send-result")).toBeVisible({ timeout: 90_000 });
    const nftTxid = (await page.getByTestId("wallet-nft-send-txid").innerText()).trim();
    expect(nftTxid).toMatch(/^[0-9a-f]{64}$/);

    // Verify transfer_nft updated stub state and gallery refreshed (SunnyBot #1 removed from sender).
    await expect(page.getByTestId("wallet-nft-card").filter({ hasText: "SunnyBot #1" })).toHaveCount(0, {
      timeout: 15_000,
    });

    // 8. Lock & Wipe clears secret/balance/holdings from UI.
    await page.getByTestId("wallet-lock-btn").click();
    await expect(page.getByTestId("wallet-active-address")).toHaveCount(0);
    await expect(page.getByTestId("wallet-balance")).toHaveCount(0);
    await expect(page.getByTestId("wallet-nft-card")).toHaveCount(0);
    await page.getByRole("tab", { name: /Import Wallet/i }).click();
    await expect(page.getByTestId("wallet-import-secret")).toBeVisible();

    // 9. Verify zero secret leakage in localStorage/sessionStorage or network requests.
    const secretLower = rpcStub.fixtureSecretHex.toLowerCase();
    for (const req of appServer.apiRequests) {
      expect(req.rawBody.toLowerCase()).not.toContain(secretLower);
    }
    for (const req of rpcStub.requests) {
      expect(req.rawBody.toLowerCase()).not.toContain(secretLower);
    }
    const storageAudit = await page.evaluate((forbidden) => {
      const entries: Record<string, string> = {};
      for (let i = 0; i < window.localStorage.length; i += 1) {
        const k = window.localStorage.key(i)!;
        entries[k] = window.localStorage.getItem(k) ?? "";
      }
      return {
        containsSecret: JSON.stringify(entries).toLowerCase().includes(forbidden),
        sessionLen: window.sessionStorage.length,
      };
    }, secretLower);
    expect(storageAudit.containsSecret).toBe(false);
    expect(storageAudit.sessionLen).toBe(0);

    expect(pageErrors).toEqual([]);
    expect(unexpectedConsoleErrors).toEqual([]);
  });
});
