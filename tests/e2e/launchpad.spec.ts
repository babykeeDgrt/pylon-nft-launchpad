import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { expect, test, type Locator } from "@playwright/test";
import { strFromU8, unzipSync } from "../../apps/web/node_modules/fflate/esm/index.mjs";
import { createApp } from "../../apps/server/dist/app.js";
import { loadConfig, loadDotEnvIfPresent, type ServerConfig } from "../../apps/server/dist/config.js";
import { parsePngDimensions } from "../../packages/shared/dist/index.js";
import { startE2eMediaStub, type E2eMediaStub } from "./media-stub.js";
import { startE2eRpcStub, type E2eRpcStub } from "./rpc-stub.js";
import { startE2eAppServer, type E2eAppServer } from "./static-server.js";

const SCREENSHOT_DIR = path.resolve(process.cwd(), "tests/e2e/screenshots");
const ARTIFACT_DIR = "/home/michael/.gemini/antigravity/brain/4355f578-12cb-4e3f-b459-eb023f93bdf3";
const STUB_PYLON_API_KEY = "pyl_sk_e2e_stub_secret_never_leak";
const HEX64_RE = /^[0-9a-f]{64}$/;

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

/**
 * Generates a real valid RGBA PNG with transparent margins so Chrome & Studio
 * import it cleanly without external fixture files.
 */
function makeSolidTransparentPng(
  width: number,
  height: number,
  rgba: [number, number, number, number],
): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter: none
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 4;
      const inCenter =
        x >= Math.floor(width * 0.25) &&
        x < Math.ceil(width * 0.75) &&
        y >= Math.floor(height * 0.25) &&
        y < Math.ceil(height * 0.75);
      if (inCenter) {
        raw[px] = rgba[0];
        raw[px + 1] = rgba[1];
        raw[px + 2] = rgba[2];
        raw[px + 3] = rgba[3];
      }
    }
  }

  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

async function drawStrokeOnCanvas(
  canvas: Locator,
  startRatio: [number, number],
  endRatio: [number, number],
): Promise<void> {
  const box = await canvas.boundingBox();
  if (!box) {
    throw new Error("studio-canvas boundingBox was null");
  }
  const x1 = box.x + box.width * startRatio[0];
  const y1 = box.y + box.height * startRatio[1];
  const x2 = box.x + box.width * endRatio[0];
  const y2 = box.y + box.height * endRatio[1];
  await canvas.page().mouse.move(x1, y1);
  await canvas.page().mouse.down();
  await canvas.page().mouse.move((x1 + x2) / 2, (y1 + y2) / 2, { steps: 6 });
  await canvas.page().mouse.move(x2, y2, { steps: 6 });
  await canvas.page().mouse.up();
}

test.describe("Pylon NFT Launchpad E2E (native parano1d-media + real WASM ZK proving)", () => {
  let rpcStub: E2eRpcStub;
  let mediaStub: E2eMediaStub;
  let appServer: E2eAppServer;

  test.beforeAll(async () => {
    mkdirSync(SCREENSHOT_DIR, { recursive: true });
    mkdirSync(ARTIFACT_DIR, { recursive: true });
    rpcStub = await startE2eRpcStub({ apiKey: STUB_PYLON_API_KEY });
    mediaStub = await startE2eMediaStub({
      verifyReceipt: rpcStub.verifyReceipt,
      getReceiptMetadataHashes: rpcStub.getReceiptMetadataHashes,
      simulateTransient503Count: 1,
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
    };
    appServer = await startE2eAppServer(config);
  });

  test.afterAll(async () => {
    await appServer?.close();
    await mediaStub?.close();
    await rpcStub?.close();
  });

  test("completes Studio -> Generate -> Launch with save-first IndexedDB, real ZK proofs, -32041 retry, receipt verify, and parano1d-media 503 retry", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    const unexpectedConsoleErrors: string[] = [];
    const expected503NetworkLines: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        const text = msg.text();
        if (text.includes("status of 503") || text.includes("503 (Service Unavailable)")) {
          expected503NetworkLines.push(text);
        } else {
          unexpectedConsoleErrors.push(text);
        }
      }
    });

    // Stub external Google Fonts so offline/slow egress does not stall loads or emit net::ERR_TIMED_OUT.
    await page.route(/https:\/\/fonts\.(googleapis|gstatic)\.com\//, (route) =>
      route.fulfill({ status: 200, contentType: "text/css", body: "" }),
    );
    await page.goto(appServer.baseUrl, { waitUntil: "networkidle" });

    // Default landing is Drops; diagnostics panels are gone.
    await expect(page.getByText("Server Health")).toHaveCount(0);
    await expect(page.getByText("Probe WASM Prover")).toHaveCount(0);
    await page.locator("header").getByRole("link", { name: /\+ Create/ }).click();
    await expect(page.locator("#tab-studio")).toHaveAttribute("aria-selected", "true");

    // --- STAGE 1: STUDIO ---
    const canvas = page.getByTestId("studio-canvas");
    await expect(canvas).toBeVisible();

    await page.getByTestId("studio-mode-freehand").click();
    await page.getByTestId("studio-color-input").fill("#f59e0b");
    await drawStrokeOnCanvas(canvas, [0.25, 0.3], [0.75, 0.7]);
    await expect(page.getByTestId("studio-undo")).toBeEnabled();

    await page.getByTestId("studio-mode-pixel").click();
    await page.getByTestId("studio-symmetry-toggle").click();
    const onionToggle = page.getByTestId("studio-onion-skin-toggle");
    if ((await onionToggle.getAttribute("aria-pressed")) !== "true") {
      await onionToggle.click();
    }
    await drawStrokeOnCanvas(canvas, [0.3, 0.4], [0.42, 0.55]);
    await page.getByTestId("studio-undo").click();
    await expect(page.getByTestId("studio-redo")).toBeEnabled();
    await page.getByTestId("studio-redo").click();

    await page.getByTestId("studio-add-category-input").fill("Aura");
    await page.getByTestId("studio-add-category-btn").click();
    await expect(page.locator('[data-category-name="Aura"]')).toBeVisible();

    const bodyPngA = makeSolidTransparentPng(32, 32, [24, 32, 64, 255]);
    const bodyPngB = makeSolidTransparentPng(32, 32, [64, 24, 32, 255]);
    const eyePngA = makeSolidTransparentPng(32, 32, [245, 158, 11, 255]);
    const eyePngB = makeSolidTransparentPng(32, 32, [56, 189, 248, 255]);

    await page.locator('[data-category-name="Body"]').click();
    await page.getByTestId("studio-import-png").setInputFiles([
      { name: "obsidian.png", mimeType: "image/png", buffer: bodyPngA },
      { name: "crimson.png", mimeType: "image/png", buffer: bodyPngB },
    ]);
    await expect(page.locator('[data-variant-name="obsidian"]')).toBeVisible();
    await expect(page.locator('[data-variant-name="crimson"]')).toBeVisible();

    await page.locator('[data-category-name="Eyes"]').click();
    await page.getByTestId("studio-import-png").setInputFiles([
      { name: "amber.png", mimeType: "image/png", buffer: eyePngA },
      { name: "cyan.png", mimeType: "image/png", buffer: eyePngB },
    ]);
    await expect(page.locator('[data-variant-name="amber"]')).toBeVisible();
    await expect(page.locator('[data-variant-name="cyan"]')).toBeVisible();

    // Export Studio .zip, clear project, re-import .zip, verify restoration.
    const studioZipDownloadPromise = page.waitForEvent("download");
    await page.getByTestId("studio-project-menu-btn").click();
    await page.getByTestId("studio-export-zip").click();
    const studioZipDownload = await studioZipDownloadPromise;
    const studioZipPath = await studioZipDownload.path();
    expect(studioZipPath).toBeTruthy();
    const studioZipBytes = readFileSync(studioZipPath!);
    expect(studioZipBytes.byteLength).toBeGreaterThan(200);

    await page.screenshot({ path: path.join(SCREENSHOT_DIR, "studio.png"), fullPage: true });

    await page.getByTestId("studio-project-menu-btn").click();
    await page.getByTestId("studio-clear-project").click();
    await expect(page.locator('[data-category-name="Aura"]')).toHaveCount(0);

    await page.getByTestId("studio-import-zip").setInputFiles({
      name: studioZipDownload.suggestedFilename() || "studio.zip",
      mimeType: "application/zip",
      buffer: studioZipBytes,
    });
    await expect(page.locator('[data-category-name="Aura"]')).toBeVisible();
    await expect(page.locator('[data-variant-name="obsidian"]')).toBeVisible();
    await expect(page.locator('[data-variant-name="cyan"]')).toBeVisible();

    // --- STAGE 2: GENERATE ---
    await page.locator("#tab-generate").click();
    await page.getByTestId("gen-name").fill("Pylon Genesis E2E");
    await page.getByTestId("gen-symbol").fill("PGEN");
    await page.getByTestId("gen-description").fill("Verified end-to-end launchpad drop.");
    await page.getByTestId("toggle-traits-in-description").check();
    await page.getByTestId("gen-supply").fill("4");
    await page.getByTestId("gen-seed").fill("pylon-e2e-seed-2026");

    await page.locator('[data-weight-variant="obsidian"]').fill("3");

    const excA = page.getByTestId("gen-exclusion-a");
    const excB = page.getByTestId("gen-exclusion-b");
    const obsidianVal = await excA
      .locator("option", { hasText: "Body: obsidian" })
      .getAttribute("value");
    const cyanVal = await excB
      .locator("option", { hasText: "Eyes: cyan" })
      .getAttribute("value");
    expect(obsidianVal).toBeTruthy();
    expect(cyanVal).toBeTruthy();
    await excA.selectOption(obsidianVal!);
    await excB.selectOption(cyanVal!);
    await page.getByTestId("gen-add-exclusion-btn").click();
    await expect(page.getByTestId("gen-exclusion-list")).toContainText("obsidian");
    await expect(page.getByTestId("gen-exclusion-list")).toContainText("cyan");

    await page.getByTestId("gen-generate-btn").click();
    await expect(page.getByTestId("gen-edition-card")).toHaveCount(4);
    await expect(page.getByTestId("gen-rarity-table")).toBeVisible();

    const cardsText = await page.getByTestId("gen-edition-card").allInnerTexts();
    for (const card of cardsText) {
      expect(card.includes("obsidian") && card.includes("cyan")).toBe(false);
    }

    // Export Asset Pack .zip, inspect PNG bounds + Traits: description, then re-import!
    const packDownloadPromise = page.waitForEvent("download");
    await page.getByTestId("gen-export-zip").click();
    const packDownload = await packDownloadPromise;
    const packPath = await packDownload.path();
    expect(packPath).toBeTruthy();
    const packBytes = readFileSync(packPath!);
    const packEntries = unzipSync(new Uint8Array(packBytes));

    const coverPng = packEntries["images/collection.png"];
    expect(coverPng).toBeDefined();
    const coverDims = parsePngDimensions(coverPng!);
    expect(coverDims).not.toBeNull();
    expect(coverDims!.width).toBeLessThanOrEqual(512);
    expect(coverDims!.height).toBeLessThanOrEqual(512);

    for (let i = 1; i <= 4; i += 1) {
      const edPng = packEntries[`images/${i}.png`];
      expect(edPng).toBeDefined();
      const edDims = parsePngDimensions(edPng!);
      expect(edDims).not.toBeNull();
      expect(edDims!.width).toBeLessThanOrEqual(2048);
      expect(edDims!.height).toBeLessThanOrEqual(2048);

      const edManifestRaw = strFromU8(packEntries[`manifests/${i}.json`]!);
      const edManifest = JSON.parse(edManifestRaw) as { description?: string; symbol?: string };
      expect(edManifest.symbol).toBeUndefined();
      expect(edManifest.description).toContain("Traits:");
    }

    await page.screenshot({ path: path.join(SCREENSHOT_DIR, "generate.png"), fullPage: true });

    await page.getByTestId("gen-import-zip").setInputFiles({
      name: packDownload.suggestedFilename() || "asset-pack.zip",
      mimeType: "application/zip",
      buffer: packBytes,
    });
    await expect(page.getByTestId("gen-edition-card")).toHaveCount(4);

    // --- STAGE 3: LAUNCH (native parano1d-media + IndexedDB + receipts) ---
    await page.getByTestId("gen-proceed-launch").click();

    const secretHex = rpcStub.fixtureSecretHex;
    await page.getByTestId("launch-wallet-mode").selectOption("spend");
    await page.getByTestId("launch-secret-input").fill(secretHex);
    await page.getByTestId("launch-unlock-btn").click();
    await expect(page.getByTestId("launch-derived-address")).toHaveText(rpcStub.fixtureAddress);
    await expect(page.getByTestId("launch-secret-input")).toHaveValue("");

    await page.getByTestId("launch-refresh-chain").click();
    await expect(page.getByTestId("launch-chain-status")).toContainText("279,999");
    await expect(page.getByTestId("launch-chain-status")).toContainText("128");

    await page.getByTestId("launch-list-enabled").check();
    await page.getByTestId("launch-list-price").fill("1.5");

    const submitCountBeforeLaunch = rpcStub.requests.filter(
      (r) => r.method === "paranoid_submitTxIntent",
    ).length;

    // Clicking Launch opens the approval modal with real collection/supply/wallet/planned steps.
    await page.getByTestId("launch-start-btn").click();
    const launchModal = page.getByTestId("launch-approval-modal");
    await expect(launchModal).toBeVisible();
    await expect(launchModal).toContainText("Confirm Collection Launch");
    await expect(launchModal).toContainText("Pylon Genesis E2E");
    await expect(launchModal).toContainText("4 editions");
    await expect(launchModal.locator(`[title="${rpcStub.fixtureAddress}"]`)).toBeVisible();
    await expect(launchModal).toContainText("Paid on-chain (calculated on prove)");
    await expect(launchModal).toContainText(/Create collection/i);
    await expect(launchModal).toContainText(/Mint batch/i);
    await expect(launchModal).toContainText(/List 4 NFTs|List 1 NFT/i);
    await expect(launchModal).toContainText(/Publish 5 manifests/i);
    await expect(page.getByTestId("launch-approve-confirm-btn")).toHaveText(/Prove & Launch/);

    // Zero horizontal overflow at 1280x800 and 390x844 while Launch modal is open.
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
        `Launch modal horizontal overflow at ${vp.width}x${vp.height}`,
      ).toBeLessThanOrEqual(overflow.innerWidth + 1);
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(100);
    await page.screenshot({ path: path.join(ARTIFACT_DIR, "launch-modal-desktop.png") });

    // Cancel closes the modal WITHOUT broadcasting any tx.
    await page.getByTestId("launch-approve-cancel-btn").click();
    await expect(launchModal).toBeHidden();
    expect(
      rpcStub.requests.filter((r) => r.method === "paranoid_submitTxIntent").length,
    ).toBe(submitCountBeforeLaunch);

    // Reopen and confirm via Prove & Launch; modal locks while running and shows Done on completion.
    await page.getByTestId("launch-start-btn").click();
    await expect(launchModal).toBeVisible();
    await page.getByTestId("launch-approve-confirm-btn").click();
    await expect(launchModal).toHaveAttribute("aria-busy", "true", { timeout: 5_000 });
    await expect(page.getByTestId("launch-approve-cancel-btn")).toBeDisabled();
    await expect(page.getByTestId("launch-approve-confirm-btn")).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(launchModal).toBeVisible();

    await expect(launchModal).toContainText("Collection launched!", { timeout: 150_000 });
    await page.getByTestId("launch-approve-cancel-btn").click();
    await expect(launchModal).toBeHidden();

    // Wait for full queue: create_collection -> mint_nfts (-32041 retry!) -> list_nft + media 503 retry!
    await expect(page.getByTestId("launch-handoff")).toBeVisible({ timeout: 150_000 });
    await expect(page.getByTestId("launch-collection-id")).toHaveText(rpcStub.fixtureCollectionId);
    await expect(page.getByTestId("launch-handoff")).toContainText(/published media\s*5\s*\/\s*5/i);
    await expect(page.getByTestId("launch-noidium-link")).toHaveAttribute(
      "href",
      "https://noidium.com/#/nfts",
    );

    const stepItems = page.getByTestId("launch-step-item");
    await expect(stepItems).toHaveCount(3);
    for (let i = 0; i < 3; i += 1) {
      await expect(stepItems.nth(i)).toHaveAttribute("data-step-status", "confirmed", {
        timeout: 90_000,
      });
    }

    // Confirm -32041 TipChanged auto-retry recovery on mint_nfts.
    expect(rpcStub.tipChangedInjections).toBe(1);
    expect(await page.locator('[data-step-kind="mint_nfts"]').innerText()).toContain(
      "-32041 retry ×1",
    );

    // Confirm all 3 submitted intents carried real ZK proofs (>= 10 KiB each).
    expect(rpcStub.submittedIntents).toHaveLength(3);
    for (const submitted of rpcStub.submittedIntents) {
      expect(submitted.byteLength).toBeGreaterThanOrEqual(10_000);
      expect(HEX64_RE.test(submitted.txid)).toBe(true);
    }

    // Confirm receipt verification badges rendered on create_collection and mint_nfts.
    const createStepText = await page.locator('[data-step-kind="create_collection"]').innerText();
    const mintStepText = await page.locator('[data-step-kind="mint_nfts"]').innerText();
    expect(createStepText.toLowerCase()).toContain("verified");
    expect(mintStepText.toLowerCase()).toContain("verified");

    // Confirm FULL client-side receipt assembly RPC pipeline ran (no receipt_hex shortcut!).
    const rpcMethodCounts = new Map<string, number>();
    for (const r of rpcStub.requests) {
      if (r.method) {
        rpcMethodCounts.set(r.method, (rpcMethodCounts.get(r.method) ?? 0) + 1);
      }
    }
    expect(rpcMethodCounts.get("paranoid_getTx") ?? 0).toBeGreaterThanOrEqual(3);
    expect(rpcMethodCounts.get("paranoid_getHeaderByHash") ?? 0).toBeGreaterThanOrEqual(4);
    expect(rpcMethodCounts.get("paranoid_getBlockDetails") ?? 0).toBeGreaterThanOrEqual(2);
    expect(rpcMethodCounts.get("paranoid_verifyReceipt") ?? 0).toBeGreaterThanOrEqual(2);

    // Confirm parano1d-media stub simulated transient 503 AND retry recovered all 5 items!
    expect(mediaStub.simulated503Count).toBe(1);
    expect(mediaStub.publishedHashes).toHaveLength(5);
    const pubItems = page.getByTestId("media-publish-item");
    await expect(pubItems).toHaveCount(5);

    // Confirm all 5 verified preview images load cleanly from /api/media/images/<hash>.png.
    const previewImgs = page.getByTestId("published-preview-img");
    await expect(previewImgs).toHaveCount(5);
    for (let i = 0; i < 5; i += 1) {
      const img = previewImgs.nth(i);
      await expect(img).toBeVisible();
      await expect
        .poll(async () =>
          img.evaluate((el) => {
            const node = el as HTMLImageElement;
            return node.complete && node.naturalWidth > 0;
          }),
        )
        .toBe(true);
    }

    // Confirm save-first IndexedDB session exists with authorizedIntentHex, receipts & publishQueue and ZERO secret!
    await expect(page.getByTestId("persistence-status")).toContainText(/saved/i);
    const idbCheck = await page.evaluate(
      (forbiddenSecret) =>
        new Promise<{
          exists: boolean;
          receiptCount: number;
          publishCount: number;
          publishedCount: number;
          savedIntentHexCount: number;
          containsSecret: boolean;
        }>((resolve, reject) => {
          const req = indexedDB.open("pylon-launchpad-native");
          req.onerror = () => reject(req.error);
          req.onsuccess = () => {
            const db = req.result;
            const tx = db.transaction("sessions", "readonly");
            const getReq = tx.objectStore("sessions").get("latest");
            getReq.onerror = () => {
              db.close();
              reject(getReq.error);
            };
            getReq.onsuccess = () => {
              const value = getReq.result as
                | {
                    steps?: Array<{ kind?: string; authorizedIntentHex?: string }>;
                    receipts?: unknown[];
                    publishQueue?: Array<{ status?: string }>;
                  }
                | undefined;
              db.close();
              if (!value) {
                resolve({
                  exists: false,
                  receiptCount: 0,
                  publishCount: 0,
                  publishedCount: 0,
                  savedIntentHexCount: 0,
                  containsSecret: false,
                });
                return;
              }
              const serialized = JSON.stringify(value, (_k, v) =>
                v instanceof Uint8Array ? Array.from(v) : v,
              ).toLowerCase();
              const savedIntentHexCount = Array.isArray(value.steps)
                ? value.steps.filter(
                    (s) =>
                      (s.kind === "create_collection" || s.kind === "mint_nfts") &&
                      typeof s.authorizedIntentHex === "string" &&
                      s.authorizedIntentHex.toLowerCase().startsWith("4e4f49444e543231") &&
                      s.authorizedIntentHex.length > 20_000,
                  ).length
                : 0;
              resolve({
                exists: true,
                receiptCount: Array.isArray(value.receipts) ? value.receipts.length : 0,
                publishCount: Array.isArray(value.publishQueue) ? value.publishQueue.length : 0,
                publishedCount: Array.isArray(value.publishQueue)
                  ? value.publishQueue.filter((p) => p.status === "published").length
                  : 0,
                savedIntentHexCount,
                containsSecret: serialized.includes(forbiddenSecret),
              });
            };
          };
        }),
      secretHex.toLowerCase(),
    );
    expect(idbCheck).toEqual({
      exists: true,
      receiptCount: 2,
      publishCount: 5,
      publishedCount: 5,
      savedIntentHexCount: 2,
      containsSecret: false,
    });

    // Confirm Backup & Receipts .zip downloads with all required folders & ZERO secret!
    const backupPromise = page.waitForEvent("download");
    await page.getByTestId("btn-download-backup").click();
    const backupDownload = await backupPromise;
    const backupPath = await backupDownload.path();
    expect(backupPath).toBeTruthy();
    const backupBytes = readFileSync(backupPath!);
    const backupEntries = unzipSync(new Uint8Array(backupBytes));
    const backupKeys = Object.keys(backupEntries);
    expect(backupKeys.some((k) => k.startsWith("images/"))).toBe(true);
    expect(backupKeys.some((k) => k.startsWith("manifests/"))).toBe(true);
    expect(backupKeys).toContain("collection-manifest.json");
    expect(backupKeys).toContain("collection-summary.json");
    expect(backupKeys.some((k) => k.startsWith("receipts/") && k.endsWith(".hex"))).toBe(true);
    expect(backupKeys).toContain("publish-queue.json");
    expect(backupBytes.toString("utf8").toLowerCase()).not.toContain(secretHex.toLowerCase());
    expect(strFromU8(backupEntries["publish-queue.json"]!).toLowerCase()).not.toContain(
      secretHex.toLowerCase(),
    );

    await page.screenshot({ path: path.join(SCREENSHOT_DIR, "launch.png"), fullPage: true });

    // --- SECURITY & HYGIENE ASSERTIONS ---
    const storageCounts = await page.evaluate(() => ({
      local: window.localStorage.length,
      session: window.sessionStorage.length,
    }));
    expect(storageCounts).toEqual({ local: 0, session: 0 });

    for (const req of appServer.apiRequests) {
      expect(req.rawBody.toLowerCase()).not.toContain(secretHex.toLowerCase());
    }
    for (const req of rpcStub.requests) {
      expect(req.rawBody.toLowerCase()).not.toContain(secretHex.toLowerCase());
    }
    for (const resp of appServer.apiResponses) {
      expect(resp.rawBody).not.toContain(STUB_PYLON_API_KEY);
    }

    expect(pageErrors).toEqual([]);
    expect(unexpectedConsoleErrors).toEqual([]);
  });

  test("persists Studio canvas drawings in IndexedDB across reloads and stays cleared after Clear Project", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    // Stub external Google Fonts so offline/slow egress does not stall reloads or emit net::ERR_TIMED_OUT.
    await page.route(/https:\/\/fonts\.(googleapis|gstatic)\.com\//, (route) =>
      route.fulfill({ status: 200, contentType: "text/css", body: "" }),
    );

    async function countOpaquePixels(): Promise<number> {
      return page.getByTestId("studio-canvas").evaluate((el) => {
        const canvas = el as HTMLCanvasElement;
        const ctx = canvas.getContext("2d");
        if (!ctx) return -1;
        const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        let count = 0;
        for (let i = 3; i < data.length; i += 4) {
          if (data[i]! > 0) count += 1;
        }
        return count;
      });
    }

    async function readStudioDraftRecord(): Promise<{
      exists: boolean;
      hasHistoryMap: boolean;
      byteEntryCount: number;
      strippedDataUrlCount: number;
    }> {
      return page.evaluate(
        () =>
          new Promise((resolve, reject) => {
            const req = indexedDB.open("pylon-launchpad-studio", 1);
            req.onerror = () => reject(req.error);
            req.onupgradeneeded = () => {
              const db = req.result;
              if (!db.objectStoreNames.contains("drafts")) {
                db.createObjectStore("drafts");
              }
            };
            req.onsuccess = () => {
              const db = req.result;
              const tx = db.transaction("drafts", "readonly");
              const getReq = tx.objectStore("drafts").get("current");
              getReq.onerror = () => {
                db.close();
                reject(getReq.error);
              };
              getReq.onsuccess = () => {
                const val = getReq.result as
                  | {
                      historyMap?: unknown;
                      pngBytesByVariantId?: Record<string, Uint8Array>;
                      project?: {
                        categories?: Array<{
                          variants?: Array<{ id: string; dataUrl: string }>;
                        }>;
                      };
                    }
                  | undefined;
                db.close();
                if (!val) {
                  resolve({
                    exists: false,
                    hasHistoryMap: false,
                    byteEntryCount: 0,
                    strippedDataUrlCount: 0,
                  });
                  return;
                }
                const byteMap = val.pngBytesByVariantId ?? {};
                const byteEntryCount = Object.keys(byteMap).length;
                let strippedDataUrlCount = 0;
                for (const cat of val.project?.categories ?? []) {
                  for (const v of cat.variants ?? []) {
                    if (byteMap[v.id] && v.dataUrl === "") {
                      strippedDataUrlCount += 1;
                    }
                  }
                }
                resolve({
                  exists: true,
                  hasHistoryMap: "historyMap" in val,
                  byteEntryCount,
                  strippedDataUrlCount,
                });
              };
            };
          }),
      );
    }

    await page.goto(`${appServer.baseUrl}/#/studio`, { waitUntil: "networkidle" });
    await page.waitForTimeout(500);

    // No eager write of an empty default draft on initial load.
    expect((await readStudioDraftRecord()).exists).toBe(false);

    const canvas = page.getByTestId("studio-canvas");
    await expect(canvas).toBeVisible();
    expect(await countOpaquePixels()).toBe(0);

    // 1. Draw a visible stroke in freehand mode.
    await page.getByTestId("studio-mode-freehand").click();
    await page.getByTestId("studio-color-input").fill("#f59e0b");
    await drawStrokeOnCanvas(canvas, [0.2, 0.25], [0.75, 0.35]);
    const firstPixels = await countOpaquePixels();
    expect(firstPixels).toBeGreaterThan(50);

    // 2. Wait for debounced IndexedDB save and verify compact schema (no historyMap, stripped dataUrl).
    await expect
      .poll(readStudioDraftRecord, { timeout: 5_000 })
      .toEqual({
        exists: true,
        hasHistoryMap: false,
        byteEntryCount: 1,
        strippedDataUrlCount: 1,
      });

    // 3. Reload and confirm restored artwork renders immediately.
    await page.reload({ waitUntil: "networkidle" });
    await expect(canvas).toBeVisible();
    await expect.poll(countOpaquePixels, { timeout: 10_000 }).toBe(firstPixels);

    // 4. Draw a second stroke on the restored canvas without wiping the first stroke.
    await page.getByTestId("studio-color-input").fill("#38bdf8");
    await drawStrokeOnCanvas(canvas, [0.2, 0.65], [0.75, 0.75]);
    const combinedPixels = await countOpaquePixels();
    expect(combinedPixels).toBeGreaterThan(firstPixels + 50);

    await page.waitForTimeout(500);
    await page.reload({ waitUntil: "networkidle" });
    await expect(canvas).toBeVisible();
    await expect.poll(countOpaquePixels, { timeout: 10_000 }).toBe(combinedPixels);

    // 5. Clear Project via Project menu -> canvas & IndexedDB draft both cleared.
    await page.getByTestId("studio-project-menu-btn").click();
    await page.getByTestId("studio-clear-project").click();
    await expect.poll(countOpaquePixels, { timeout: 5_000 }).toBe(0);
    await expect
      .poll(async () => (await readStudioDraftRecord()).exists, { timeout: 5_000 })
      .toBe(false);

    // 6. Reload again -> canvas stays empty and draft stays absent.
    await page.reload({ waitUntil: "networkidle" });
    await page.waitForTimeout(500);
    await expect(canvas).toBeVisible();
    expect(await countOpaquePixels()).toBe(0);
    expect((await readStudioDraftRecord()).exists).toBe(false);

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test("live read-only paranoid_getChainInfo check via Hono /api/rpc (when .env keys set)", async () => {
    loadDotEnvIfPresent();
    const liveConfig = loadConfig(process.env);
    test.skip(
      !liveConfig.pylonRpcUrl || !liveConfig.pylonApiKey,
      "PYLON_RPC_URL / PYLON_API_KEY not configured in .env",
    );

    const app = createApp({ config: liveConfig });
    const res = await app.request("/api/rpc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "paranoid_getChainInfo",
        params: [],
      }),
    });

    const bodyText = await res.text();
    expect(bodyText).not.toContain(liveConfig.pylonApiKey);

    let isLoopback = false;
    try {
      const parsedUrl = new URL(liveConfig.pylonRpcUrl);
      isLoopback =
        parsedUrl.hostname === "127.0.0.1" || parsedUrl.hostname === "localhost";
    } catch {
      isLoopback = false;
    }

    if (isLoopback && res.status === 502) {
      const errBody = JSON.parse(bodyText) as { error?: { code?: number } };
      expect(errBody.error?.code).toBe(-32098);
      test.skip(true, "Local PYLON_RPC_URL is not listening; Hono safely returned 502 -32098");
      return;
    }

    expect(res.status).toBe(200);
    const parsed = JSON.parse(bodyText) as {
      result?: { height?: number; best_hash?: string };
      error?: unknown;
    };
    expect(parsed.error).toBeUndefined();
    expect(typeof parsed.result?.height).toBe("number");
    expect(parsed.result!.height!).toBeGreaterThan(0);
    expect(typeof parsed.result?.best_hash).toBe("string");
  });
});
