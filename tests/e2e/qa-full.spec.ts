import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { expect, test, type Locator, type Page } from "@playwright/test";
import type { ServerConfig } from "../../apps/server/dist/config.js";
import { MemoryDropsStore } from "../../apps/server/dist/drops-store.js";
import { startE2eMediaStub, type E2eMediaStub } from "./media-stub.js";
import { startE2eRpcStub, type E2eRpcStub } from "./rpc-stub.js";
import { startE2eAppServer, type E2eAppServer } from "./static-server.js";

const SCREENSHOT_DIR = "/tmp/pylon-sunny-ui";
const STUB_PYLON_API_KEY = "pyl_sk_qa_full_never_leak_api_key";
const UNRELATED_COLLECTION_ID = "d".repeat(64);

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

function makeSpritePng(rgba: [number, number, number, number]): Buffer {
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
      if (x >= 6 && x < 26 && y >= 6 && y < 26) {
        const px = y * stride + 1 + x * 4;
        raw[px] = rgba[0];
        raw[px + 1] = rgba[1];
        raw[px + 2] = rgba[2];
        raw[px + 3] = rgba[3];
      }
    }
  }
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

async function drawStroke(canvas: Locator, a: [number, number], b: [number, number]) {
  await canvas.scrollIntoViewIfNeeded();
  const box = await canvas.boundingBox();
  if (!box) throw new Error("studio-canvas boundingBox was null");
  const x1 = box.x + box.width * a[0];
  const y1 = box.y + box.height * a[1];
  const x2 = box.x + box.width * b[0];
  const y2 = box.y + box.height * b[1];
  await canvas.page().mouse.move(x1, y1);
  await canvas.page().mouse.down();
  await canvas.page().mouse.move(x2, y2, { steps: 5 });
  await canvas.page().mouse.up();
}

async function assertNoHorizontalOverflow(page: Page, label: string) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(
    metrics.scrollWidth,
    `Horizontal overflow on ${label}: scrollWidth=${metrics.scrollWidth} innerWidth=${metrics.innerWidth}`,
  ).toBeLessThanOrEqual(metrics.innerWidth + 1);
}

async function assertAllVisibleImagesLoaded(page: Page, label: string) {
  const results = await page.evaluate(() => {
    const imgs = Array.from(document.querySelectorAll("img"));
    return imgs
      .filter((img) => {
        const r = img.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && img.offsetParent !== null;
      })
      .map((img) => ({
        src: img.getAttribute("src")?.slice(0, 80) ?? "",
        complete: img.complete,
        naturalWidth: img.naturalWidth,
      }));
  });
  for (const img of results) {
    expect(img.complete && img.naturalWidth > 0, `Broken img on ${label}: ${JSON.stringify(img)}`).toBe(
      true,
    );
  }
}

async function openProjectMenu(page: Page) {
  if ((await page.getByTestId("studio-project-menu").count()) === 0) {
    await page.getByTestId("studio-project-menu-btn").click();
  }
  await expect(page.getByTestId("studio-project-menu")).toBeVisible();
}

const VIEWPORTS = [
  { width: 1280, height: 800 },
  { width: 768, height: 1024 },
  { width: 390, height: 844 },
];

async function assertResponsiveClean(page: Page, label: string) {
  const original = page.viewportSize() ?? { width: 1280, height: 800 };
  for (const vp of VIEWPORTS) {
    await page.setViewportSize(vp);
    await page.waitForTimeout(100);
    await assertNoHorizontalOverflow(page, `${label} ${vp.width}x${vp.height}`);
    await assertAllVisibleImagesLoaded(page, `${label} ${vp.width}x${vp.height}`);
  }
  await page.setViewportSize(original);
}

test.describe("Exhaustive Cross-Stage Chrome QA", () => {
  test("Stage 1 -> Stage 2 -> Stage 3 (+ auto-publish) -> Stage 4 (scoped Drops) -> Stage 5 (multi-buy, caps, Creator Manager) + keyboard nav + responsive", async ({
    page,
  }) => {
    test.setTimeout(300_000);
    mkdirSync(SCREENSHOT_DIR, { recursive: true });
    const rpcStub: E2eRpcStub = await startE2eRpcStub({ apiKey: STUB_PYLON_API_KEY });
    // Seed an UNRELATED collection on-chain to verify Drops directory NEVER leaks it!
    rpcStub.seedCollection({
      collection_id: UNRELATED_COLLECTION_ID,
      creator: "o1unrelatedcreator0000000000000000000",
      maximum_items: "99",
      issued_items: "12",
      metadata_hash: "e".repeat(64),
    });

    const mediaStub: E2eMediaStub = await startE2eMediaStub({
      verifyReceipt: rpcStub.verifyReceipt,
      getReceiptMetadataHashes: rpcStub.getReceiptMetadataHashes,
      simulateTransient503Count: 1,
    });
    const dropsStore = new MemoryDropsStore();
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
    const appServer: E2eAppServer = await startE2eAppServer(config, { dropsStore });

    const pageErrors: string[] = [];
    const unexpectedConsoleErrors: string[] = [];
    let expected503Count = 0;
    let expected403Count = 0;
    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        const text = msg.text();
        if (text.includes("status of 503") || text.includes("503 (Service Unavailable)")) {
          expected503Count += 1;
        } else if (text.includes("status of 403") || text.includes("403 (Forbidden)")) {
          expected403Count += 1;
        } else {
          unexpectedConsoleErrors.push(text);
        }
      }
    });

    try {
      // Stub external Google Fonts so offline/slow egress does not stall loads or emit net::ERR_TIMED_OUT.
      await page.route(/https:\/\/fonts\.(googleapis|gstatic)\.com\//, (route) =>
        route.fulfill({ status: 200, contentType: "text/css", body: "" }),
      );
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto(appServer.baseUrl, { waitUntil: "networkidle" });

      // --- DEFAULT LANDING: #/drops, no diagnostics, no stepper ---
      await expect(page.getByTestId("drops-directory")).toBeVisible();
      await expect(page.locator("aside.drops-sidebar")).toBeVisible();
      const desktopSidebarPos = await page
        .locator("aside.drops-sidebar")
        .evaluate((el) => getComputedStyle(el).position);
      expect(desktopSidebarPos).toBe("sticky");
      const landingText = await page.locator("body").innerText();
      for (const gone of [
        "Server Health",
        "Probe WASM Prover",
        "All services ready",
        "MAX PNG",
        "MAX MANIFEST",
        "MINT_NFTS",
      ]) {
        expect(landingText, `diagnostic text "${gone}" leaked on landing`).not.toContain(gone);
      }
      await expect(page.locator("#tab-studio")).toHaveCount(0);
      await expect(page.getByRole("link", { name: "Drops", exact: true })).toBeVisible();
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, "00-drops-home-desktop.png") });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(150);
      await assertNoHorizontalOverflow(page, "Drops home 390x844");
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, "00-drops-home-mobile.png") });
      await page.setViewportSize({ width: 1280, height: 800 });

      // --- + Create enters 1. Studio -> 2. Generate -> 3. Launch ---
      await page.locator("header").getByRole("link", { name: /\+ Create/ }).click();
      await expect(page).toHaveURL(/#\/studio$/);
      await expect(page.locator("#tab-studio")).toHaveAttribute("aria-selected", "true");
      await expect(page.locator('[aria-label="Create collection steps"] [role="tab"]')).toHaveCount(3);
      await expect(page.locator("#tab-drops")).toHaveCount(0);
      await expect(page.locator("#tab-studio")).toContainText("1.");
      await expect(page.locator("#tab-generate")).toContainText("2.");
      await expect(page.locator("#tab-launch")).toContainText("3.");

      // --- KEYBOARD STEPPER NAVIGATION ---
      await page.locator("#tab-studio").focus();
      await page.keyboard.press("ArrowRight");
      await expect(page.locator("#tab-generate")).toHaveAttribute("aria-selected", "true");
      await page.keyboard.press("End");
      await expect(page.locator("#tab-launch")).toHaveAttribute("aria-selected", "true");
      await page.keyboard.press("Home");
      await expect(page.locator("#tab-studio")).toHaveAttribute("aria-selected", "true");

      // Studio declutter: canvas above the fold, hidden file inputs, no marketing blurb
      const canvasBox = await page.getByTestId("studio-canvas").boundingBox();
      expect(canvasBox).toBeTruthy();
      expect(canvasBox!.y + canvasBox!.height).toBeLessThanOrEqual(800);
      await expect(page.getByText("CLIENT-SIDE ZK PROVING")).toHaveCount(0);
      await expect(page.getByText("No file chosen")).toHaveCount(0);
      await expect(page.getByTestId("studio-project-menu-btn")).toBeVisible();
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, "01-studio-workbench.png") });

      // --- STAGE 1: STUDIO ---
      const canvas = page.getByTestId("studio-canvas");
      await page.getByTestId("studio-mode-freehand").click();
      await expect(page.getByTestId("studio-brush-smoothing")).toBeVisible();
      await page.getByTestId("studio-color-input").fill("#f59e0b");
      await drawStroke(canvas, [0.2, 0.25], [0.8, 0.75]);
      await expect(page.getByTestId("studio-undo")).toBeEnabled();

      // Switch to Pixel Grid 32x32
      await page.getByTestId("studio-mode-pixel").click();
      await expect(page.getByTestId("studio-brush-smoothing")).toHaveCount(0);
      await page.getByTestId("studio-symmetry-toggle").click();
      await page.getByTestId("studio-tool-fill").click();
      await page.getByTestId("studio-color-input").fill("#1e293b");
      await drawStroke(canvas, [0.05, 0.05], [0.05, 0.05]);
      await page.getByTestId("studio-tool-brush").click();
      await page.getByTestId("studio-color-input").fill("#ef4444");
      await drawStroke(canvas, [0.25, 0.25], [0.45, 0.45]);
      await page.getByTestId("studio-tool-eraser").click();
      await drawStroke(canvas, [0.3, 0.3], [0.35, 0.35]);
      await page.getByTestId("studio-undo").click();
      await expect(page.getByTestId("studio-redo")).toBeEnabled();
      await page.getByTestId("studio-redo").click();

      // Add/reorder/delete category & toggle Req/Opt
      await page.getByTestId("studio-add-category-input").fill("Aura");
      await page.getByTestId("studio-add-category-btn").click();
      await expect(page.locator('[data-category-name="Aura"]')).toBeVisible();
      await page.locator('button[aria-label="Move Aura down"]').click();
      await page.locator('[data-category-name="Headwear"] button[aria-label="Delete Headwear"]').click();
      await expect(page.locator('[data-category-name="Headwear"]')).toHaveCount(0);
      await page.getByTestId("studio-category-required-eyes").click();
      await expect(page.getByTestId("studio-category-required-eyes")).toHaveAttribute(
        "aria-pressed",
        "true",
      );

      // Import 2 Background + 2 Body + 2 Eyes sprites so 8 combos exist (6 valid after exclusion)
      await page.locator('[data-category-name="Background"] .category-select-btn').click();
      await page.getByTestId("studio-import-png").setInputFiles([
        { name: "night.png", mimeType: "image/png", buffer: makeSpritePng([15, 23, 42, 255]) },
        { name: "sunset.png", mimeType: "image/png", buffer: makeSpritePng([234, 88, 12, 255]) },
      ]);
      await expect(page.locator('[data-variant-name="night"]')).toBeVisible();
      await expect(page.locator('[data-variant-name="sunset"]')).toBeVisible();

      // Import sprites + rename autofocus test + delete variant
      await page.locator('[data-category-name="Body"] .category-select-btn').click();
      await page.getByTestId("studio-import-png").setInputFiles([
        { name: "crimson.png", mimeType: "image/png", buffer: makeSpritePng([220, 38, 38, 255]) },
        { name: "obsidian.png", mimeType: "image/png", buffer: makeSpritePng([24, 24, 27, 255]) },
      ]);
      await expect(page.locator('[data-variant-name="crimson"]')).toBeVisible();
      await page.locator('button[aria-label="Rename crimson"]').click();
      const renameInput = page.locator('input[aria-label="Rename trait"]');
      await expect(renameInput).toBeFocused();
      await renameInput.fill("classic-red");
      await renameInput.press("Enter");
      await expect(page.locator('[data-variant-name="classic-red"]')).toBeVisible();

      // Add & delete temporary variant
      await page.getByTestId("studio-add-trait-btn").click();
      const tempVarChip = page.locator('[data-category-name="Body"] .variant-chip').last();
      await tempVarChip.locator('button[aria-label^="Delete "]').click();

      await page.locator('[data-category-name="Eyes"] .category-select-btn').click();
      await page.getByTestId("studio-import-png").setInputFiles([
        { name: "white.png", mimeType: "image/png", buffer: makeSpritePng([255, 255, 255, 255]) },
        { name: "cyan.png", mimeType: "image/png", buffer: makeSpritePng([34, 211, 238, 255]) },
      ]);
      await expect(page.locator('[data-variant-name="white"]')).toBeVisible();

      // Export & re-import Studio .zip
      const studioDlP = page.waitForEvent("download");
      await openProjectMenu(page);
      await page.getByTestId("studio-export-zip").click();
      const studioDl = await studioDlP;
      const studioZipPath = await studioDl.path();
      const studioZipBytes = await (await import("node:fs/promises")).readFile(studioZipPath!);
      await openProjectMenu(page);
      await page.getByTestId("studio-clear-project").click();
      await expect(page.locator('[data-category-name="Aura"]')).toHaveCount(0);
      await page.getByTestId("studio-import-zip").setInputFiles({
        name: "qa-studio.zip",
        mimeType: "application/zip",
        buffer: studioZipBytes,
      });
      await expect(page.locator('[data-category-name="Aura"]')).toBeVisible();
      await expect(page.locator('[data-variant-name="classic-red"]')).toBeVisible();
      await expect(page.getByTestId("studio-category-required-eyes")).toHaveAttribute(
        "aria-pressed",
        "true",
      );

      await page.screenshot({
        path: path.join(SCREENSHOT_DIR, "01-studio-full.png"),
        fullPage: true,
      });

      await assertResponsiveClean(page, "Studio");

      // --- STAGE 2: GENERATE ---
      await page.locator("#tab-generate").click();
      await page.getByTestId("gen-name").fill("QA Heroes");
      await page.getByTestId("gen-symbol").fill("QAH");
      await page.getByTestId("gen-description").fill("End-to-end Chrome QA collection.");
      await page.getByTestId("gen-supply").fill("4");
      await page.getByTestId("gen-seed").fill("qa-full-2026");
      await page.locator('[data-weight-variant="obsidian"]').fill("5");

      // Exclusion rule
      const excA = page.getByTestId("gen-exclusion-a");
      const excB = page.getByTestId("gen-exclusion-b");
      const obsVal = await excA.locator("option", { hasText: "Body: obsidian" }).getAttribute("value");
      const cyanVal = await excB.locator("option", { hasText: "Eyes: cyan" }).getAttribute("value");
      await excA.selectOption(obsVal!);
      await excB.selectOption(cyanVal!);
      await page.getByTestId("gen-add-exclusion-btn").click();
      await expect(page.getByTestId("gen-exclusion-list")).toContainText("obsidian");

      // Verify determinism (generate twice with same seed -> identical metadata hashes)
      await page.getByTestId("gen-generate-btn").click();
      await expect(page.getByTestId("gen-edition-card")).toHaveCount(4);
      const firstRunText = await page.getByTestId("gen-edition-card").allInnerTexts();
      await assertAllVisibleImagesLoaded(page, "Generate gallery");
      await page.getByTestId("gen-generate-btn").click();
      await expect(page.getByTestId("gen-edition-card")).toHaveCount(4);
      const secondRunText = await page.getByTestId("gen-edition-card").allInnerTexts();
      expect(secondRunText).toEqual(firstRunText);

      await page.screenshot({ path: path.join(SCREENSHOT_DIR, "02-generate-viewport.png") });
      await page.screenshot({
        path: path.join(SCREENSHOT_DIR, "02-generate.png"),
        fullPage: true,
      });
      await assertResponsiveClean(page, "Generate");

      // Export Asset Pack zip
      const packDlP = page.waitForEvent("download");
      await page.getByTestId("gen-export-zip").click();
      const packDl = await packDlP;
      expect(await packDl.path()).toBeTruthy();

      // --- STAGE 3: LAUNCH + AUTO-PUBLISH TO DROPS ---
      await page.getByTestId("gen-proceed-launch").click();

      await page.screenshot({ path: path.join(SCREENSHOT_DIR, "03-launch-viewport.png") });
      await assertResponsiveClean(page, "Launch");

      // Invalid secret shows clear error
      await page.getByTestId("launch-wallet-mode").selectOption("spend");
      await page.getByTestId("launch-secret-input").fill("not-a-valid-hex");
      await page.getByTestId("launch-unlock-btn").click();
      await expect(page.getByTestId("launch-derived-address")).toHaveCount(0);
      await expect(page.getByRole("alert").first()).toBeVisible();

      // Unlock valid fixture wallet
      await page.getByTestId("launch-secret-input").fill(rpcStub.fixtureSecretHex);
      await page.getByTestId("launch-unlock-btn").click();
      await expect(page.getByTestId("launch-derived-address")).toHaveText(rpcStub.fixtureAddress);
      await expect(page.getByTestId("launch-secret-input")).toHaveValue("");

      await page.getByTestId("launch-refresh-chain").click();
      await expect(page.getByTestId("launch-chain-status")).toContainText("279,999");

      // Enable listing + Publish to Launchpad Drops
      await page.getByTestId("launch-list-enabled").check();
      await page.getByLabel("Editions to List").selectOption("all");
      await page.getByTestId("launch-drops-enabled").check();

      // Verify concise allowlist/caps enforcement note is visible
      await expect(page.getByTestId("launch-caps-note")).toBeVisible();
      await expect(page.getByTestId("launch-caps-note")).toContainText("permissionless");

      // Verify list_now warning banner appears with future startAt AND with allowlist,
      // and disappears when switched to list_when_live.
      await page.getByTestId("launch-drops-listing-strategy").selectOption("list_now");
      await expect(page.getByTestId("launch-list-now-warning")).toHaveCount(0);
      await page.getByTestId("launch-drops-start-at").fill("2030-01-02T12:00");
      await expect(page.getByTestId("launch-list-now-warning")).toBeVisible();
      await expect(page.getByTestId("launch-list-now-warning")).toContainText("list_when_live");
      await page.getByTestId("launch-list-now-warning").scrollIntoViewIfNeeded();
      await page.screenshot({
        path: path.join(SCREENSHOT_DIR, "03-launch-list-now-warning.png"),
        fullPage: true,
      });
      await page.getByTestId("launch-drops-listing-strategy").selectOption("list_when_live");
      await expect(page.getByTestId("launch-list-now-warning")).toHaveCount(0);
      await page.getByTestId("launch-drops-listing-strategy").selectOption("list_now");
      await page.getByTestId("launch-drops-start-at").fill("");
      await page.getByTestId("launch-drops-allowlist-enabled").check();
      await expect(page.getByTestId("launch-list-now-warning")).toBeVisible();
      await page.getByTestId("launch-drops-allowlist-enabled").uncheck();
      await expect(page.getByTestId("launch-list-now-warning")).toHaveCount(0);

      // Validation check 1: 0 price rejected inside modal without broadcasting
      const submitCountBeforeValidation = rpcStub.requests.filter(
        (r) => r.method === "paranoid_submitTxIntent",
      ).length;
      const launchModal = page.getByTestId("launch-approval-modal");

      await page.getByTestId("launch-drops-price").fill("0");
      await page.getByTestId("launch-start-btn").click();
      await expect(launchModal).toBeVisible();
      await page.getByTestId("launch-approve-confirm-btn").click();
      await expect(launchModal.getByRole("alert")).toContainText("0.000001");
      await page.getByTestId("launch-approve-cancel-btn").click();
      await expect(launchModal).toBeHidden();

      // Validation check 2: bad allowlist CSV rejected
      await page.getByTestId("launch-drops-free-mint-btn").click();
      await expect(page.getByTestId("launch-drops-price")).toHaveValue("0.000001");
      await expect(page.getByTestId("launch-drops-cost-preview")).toContainText("0.100001");
      await page.getByTestId("launch-drops-allowlist-enabled").check();
      await page.getByTestId("launch-drops-allowlist-text").fill("bad-address-line");
      await page.getByTestId("launch-start-btn").click();
      await expect(launchModal).toBeVisible();
      await page.getByTestId("launch-approve-confirm-btn").click();
      await expect(launchModal.getByRole("alert")).toContainText(/allowlist/i);
      await page.getByTestId("launch-approve-cancel-btn").click();
      await expect(launchModal).toBeHidden();
      await page.getByTestId("launch-drops-allowlist-enabled").uncheck();

      // Validation check 3: endAt <= startAt rejected
      await page.getByTestId("launch-drops-start-at").fill("2030-01-02T12:00");
      await page.getByTestId("launch-drops-end-at").fill("2030-01-01T12:00");
      await page.getByTestId("launch-start-btn").click();
      await expect(launchModal).toBeVisible();
      await page.getByTestId("launch-approve-confirm-btn").click();
      await expect(launchModal.getByRole("alert")).toContainText(/after|end/i);
      await page.getByTestId("launch-approve-cancel-btn").click();
      await expect(launchModal).toBeHidden();
      await page.getByTestId("launch-drops-start-at").fill("");
      await page.getByTestId("launch-drops-end-at").fill("");

      // Validation check 4: allowlistStartAt >= startAt rejected
      await page.getByTestId("launch-drops-allowlist-enabled").check();
      await page.getByTestId("launch-drops-allowlist-text").fill("");
      await page.getByTestId("launch-drops-start-at").fill("2030-01-01T12:00");
      await page.getByTestId("launch-drops-allowlist-start-at").fill("2030-01-02T12:00");
      await page.getByTestId("launch-start-btn").click();
      await expect(launchModal).toBeVisible();
      await page.getByTestId("launch-approve-confirm-btn").click();
      await expect(launchModal.getByRole("alert")).toContainText(/before|allowlist/i);
      await page.getByTestId("launch-approve-cancel-btn").click();
      await expect(launchModal).toBeHidden();
      await page.getByTestId("launch-drops-allowlist-enabled").uncheck();
      await page.getByTestId("launch-drops-start-at").fill("");

      // Validation check 5: maxPerTx > 128 rejected
      await page.getByTestId("launch-drops-max-per-tx").fill("200");
      await page.getByTestId("launch-start-btn").click();
      await expect(launchModal).toBeVisible();
      await page.getByTestId("launch-approve-confirm-btn").click();
      await expect(launchModal.getByRole("alert")).toContainText("128");
      await page.getByTestId("launch-approve-cancel-btn").click();
      await expect(launchModal).toBeHidden();

      expect(
        rpcStub.requests.filter((r) => r.method === "paranoid_submitTxIntent").length,
      ).toBe(submitCountBeforeValidation);

      // Configure valid Live Free Mint drop (max 2 / wallet, max 2 / tx, list_now)
      await page.getByTestId("launch-drops-max-per-address").fill("2");
      await page.getByTestId("launch-drops-max-per-tx").fill("2");
      await page.getByTestId("launch-drops-listing-strategy").selectOption("list_now");

      await page.getByTestId("launch-start-btn").click();
      await expect(launchModal).toBeVisible();
      await expect(launchModal).toContainText("QA Heroes");
      await expect(launchModal).toContainText("4 editions");
      await expect(page.getByTestId("launch-approve-confirm-btn")).toHaveText(/Prove & Launch/);
      await page.getByTestId("launch-approve-confirm-btn").click();
      await expect(launchModal).toContainText("Collection launched!", { timeout: 150_000 });
      await page.getByTestId("launch-approve-cancel-btn").click();
      await expect(launchModal).toBeHidden();

      // Wait for full queue + media 503 retry + auto-register drop!
      await expect(page.getByTestId("launch-view-drop-link")).toBeVisible({ timeout: 150_000 });
      await expect(page.getByTestId("launch-collection-id")).toHaveText(rpcStub.fixtureCollectionId);
      expect(rpcStub.tipChangedInjections).toBe(1);
      expect(mediaStub.simulated503Count).toBe(1);
      await expect(page.getByTestId("media-publish-item")).toHaveCount(5);
      await assertAllVisibleImagesLoaded(page, "Launch published previews");

      await page.screenshot({
        path: path.join(SCREENSHOT_DIR, "04-launch-drops-published.png"),
        fullPage: true,
      });
      await assertResponsiveClean(page, "Launch published");

      // Click View Drop & Manage -> opens Stage 5 directly!
      await page.getByTestId("launch-view-drop-link").click();
      await expect(page.getByTestId("drop-detail-view")).toBeVisible();
      await expect(page.getByTestId("drop-detail-name")).toHaveText("QA Heroes");

      // Verify direct reload on #/drops/<id>
      await page.reload({ waitUntil: "networkidle" });
      await expect(page.getByTestId("drop-detail-view")).toBeVisible();
      await expect(page.getByTestId("drop-detail-name")).toHaveText("QA Heroes");
      await expect(page.getByTestId("drop-detail-progress-text")).toContainText("0 / 4");
      await assertAllVisibleImagesLoaded(page, "Drop Detail hero & editions");

      // Buttons: Share link, Sync Chain, Trade on Noidium
      await page.getByTestId("drop-copy-share-btn").click();
      await page.getByTestId("drop-sync-btn").click();
      await expect(page.getByTestId("drop-noidium-link")).toHaveAttribute(
        "href",
        "https://noidium.com/#/nfts",
      );

      // Trait filter + status + sort + reset button
      await page.getByTestId("drop-edition-sort").selectOption("rarity");
      await page.getByTestId("drop-edition-status-filter").selectOption("listed");
      await expect(page.getByTestId("drop-edition-card")).toHaveCount(4);
      await page.getByTestId("drop-reset-filters-btn").click();
      await expect(page.getByTestId("drop-edition-status-filter")).toHaveValue("all");
      await page.getByTestId("drop-edition-sort").selectOption("serial");

      // Public eligibility check
      await page.getByTestId("drop-eligibility-input").fill(rpcStub.fixtureAddress);
      await page.getByTestId("drop-eligibility-btn").click();
      await expect(page.getByTestId("drop-eligibility-result")).toContainText(/eligible/i);

      // Sequential multi-buy (qty = 2) inside Web Worker!
      await page.getByTestId("drop-wallet-mode").selectOption("spend");
      await page.getByTestId("drop-secret-input").fill(rpcStub.fixtureSecretHex);
      await page.getByTestId("drop-unlock-btn").click();
      await expect(page.getByTestId("drop-wallet-address")).toHaveText(rpcStub.fixtureAddress);
      await expect(page.getByTestId("drop-secret-input")).toHaveValue("");

      await page.getByTestId("drop-buy-quantity").fill("2");
      await expect(page.getByTestId("drop-checkout-total")).toContainText("0.200002");

      const submitCountBeforeBuy = rpcStub.requests.filter(
        (r) => r.method === "paranoid_submitTxIntent",
      ).length;
      const buyModal = page.getByTestId("drop-buy-approval-modal");
      await page.getByTestId("drop-buy-submit-btn").click();
      await expect(buyModal).toBeVisible();
      await expect(buyModal).toContainText("QA Heroes");
      await expect(buyModal).toContainText("2 NFTs");
      await expect(buyModal).toContainText("0.200002 NOID");
      await expect(page.getByTestId("drop-buy-approve-confirm-btn")).toHaveText(/Prove & Buy \(2\)/);
      await page.getByTestId("drop-buy-approve-cancel-btn").click();
      await expect(buyModal).toBeHidden();
      expect(
        rpcStub.requests.filter((r) => r.method === "paranoid_submitTxIntent").length,
      ).toBe(submitCountBeforeBuy);

      await page.getByTestId("drop-buy-submit-btn").click();
      await expect(buyModal).toBeVisible();
      await page.getByTestId("drop-buy-approve-confirm-btn").click();
      await expect(buyModal).toContainText("Purchased 2 editions!", { timeout: 120_000 });
      await page.getByTestId("drop-buy-approve-cancel-btn").click();
      await expect(buyModal).toBeHidden();

      await expect(page.getByTestId("drop-detail-progress-text")).toContainText("2 / 4", {
        timeout: 120_000,
      });

      // maxPerAddress=2 now blocks extra buys!
      await page.getByTestId("drop-eligibility-btn").click();
      await expect(page.getByTestId("drop-eligibility-result")).toContainText(/cannot buy|0/i);
      await expect(page.getByTestId("drop-buy-submit-btn")).toBeDisabled();

      // --- SPOOFING-REJECTION CHECK (via real confirmed receipt from multi-buy) ---
      const confirmPurchaseReq = appServer.apiRequests.find(
        (r) => r.method === "POST" && r.url.endsWith("/confirm-purchase"),
      );
      expect(confirmPurchaseReq).toBeTruthy();
      const legConfirmPayload = JSON.parse(confirmPurchaseReq!.rawBody) as {
        buyerAddress: string;
        serial: number;
        txid: string;
        receiptHex: string;
        priceMicronoid?: string;
      };
      const spoofedSerialRes = await fetch(
        `${appServer.baseUrl}/api/drops/${rpcStub.fixtureCollectionId}/confirm-purchase`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            buyerAddress: legConfirmPayload.buyerAddress,
            serial: 3,
            txid: legConfirmPayload.txid,
            receiptHex: legConfirmPayload.receiptHex,
          }),
        },
      );
      expect([400, 409]).toContain(spoofedSerialRes.status);
      const spoofedPriceRes = await fetch(
        `${appServer.baseUrl}/api/drops/${rpcStub.fixtureCollectionId}/confirm-purchase`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            buyerAddress: legConfirmPayload.buyerAddress,
            serial: legConfirmPayload.serial,
            txid: legConfirmPayload.txid,
            receiptHex: legConfirmPayload.receiptHex,
            priceMicronoid: "9999999",
          }),
        },
      );
      expect([400, 409]).toContain(spoofedPriceRes.status);
      await expect(
        page.locator('[data-testid="drop-edition-card"][data-serial="3"]'),
      ).toHaveAttribute("data-edition-status", "listed");

      // Creator Manager: save real token, test wrong token rejection, edit metadata, cancel & relist #3!
      const savedToken = await page.evaluate(() => {
        const raw = window.localStorage.getItem("pylon_drop_manage_tokens") ?? "{}";
        const parsed = JSON.parse(raw) as Record<string, string>;
        return Object.values(parsed)[0] ?? "";
      });
      expect(savedToken.length).toBeGreaterThan(10);

      await page.getByRole("button", { name: "Forget Token" }).click();
      await page.getByTestId("drop-creator-token-input").fill("wrong-token-should-fail");
      await page.getByTestId("drop-creator-token-save-btn").click();
      await expect(page.getByTestId("drop-creator-token-error")).toBeVisible();

      await page.getByTestId("drop-creator-token-input").fill(savedToken);
      await page.getByTestId("drop-creator-token-save-btn").click();
      await expect(page.getByTestId("drop-manager-save-btn")).toBeVisible();
      await expect(page.getByTestId("drop-manager-caps-note")).toBeVisible();
      await expect(page.getByTestId("drop-manager-caps-note")).toContainText("permissionless");
      await page.getByTestId("drop-manager-description").fill("Updated via Creator Manager QA.");
      await page.getByTestId("drop-manager-save-btn").click();
      await expect(page.getByTestId("drop-status-banner")).toContainText(/saved|updated/i);

      // Spoofing check on confirm-listing: reject using buy_nft receipt for list action
      const spoofedListRes = await fetch(
        `${appServer.baseUrl}/api/drops/${rpcStub.fixtureCollectionId}/confirm-listing`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Creator-Token": savedToken,
          },
          body: JSON.stringify({
            action: "list",
            serial: 3,
            txid: legConfirmPayload.txid,
            receiptHex: legConfirmPayload.receiptHex,
          }),
        },
      );
      expect([400, 409]).toContain(spoofedListRes.status);

      // Cancel listing on #3, then relist #3!
      await page.getByTestId("drop-creator-cancel-3").click();
      await expect(
        page.locator('[data-testid="drop-edition-card"][data-serial="3"]'),
      ).toHaveAttribute("data-edition-status", "cancelled", { timeout: 90_000 });
      await page.getByTestId("drop-creator-list-3").click();
      await expect(
        page.locator('[data-testid="drop-edition-card"][data-serial="3"]'),
      ).toHaveAttribute("data-edition-status", "listed", { timeout: 90_000 });

      // Reload confirms persistence
      await page.reload({ waitUntil: "networkidle" });
      await expect(page.getByTestId("drop-detail-view")).toContainText(
        "Updated via Creator Manager QA.",
      );
      await expect(page.getByTestId("drop-detail-progress-text")).toContainText("2 / 4");
      await expect(page.getByTestId("drop-manager-caps-note")).toBeVisible();

      await page.screenshot({
        path: path.join(SCREENSHOT_DIR, "05-drop-detail-creator-manager.png"),
        fullPage: true,
      });

      // Responsive overflow check on Detail
      for (const vp of [
        { width: 1280, height: 800, label: "Detail 1280x800" },
        { width: 768, height: 1024, label: "Detail 768x1024" },
        { width: 390, height: 844, label: "Detail 390x844" },
      ]) {
        await page.setViewportSize({ width: vp.width, height: vp.height });
        await page.waitForTimeout(100);
        await assertNoHorizontalOverflow(page, vp.label);
      }

      // --- STAGE 4: DROPS DIRECTORY (verify unrelated on-chain collection excluded!) ---
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.getByTestId("drop-back-btn").click();
      await expect(page.getByTestId("drops-directory")).toBeVisible();
      await expect(page.locator("aside.drops-sidebar")).toBeVisible();
      await expect(page.getByTestId("drop-card")).toHaveCount(1);
      await expect(page.locator(`[data-collection-id="${UNRELATED_COLLECTION_ID}"]`)).toHaveCount(0);
      await expect(page.locator(`[data-collection-id="${rpcStub.fixtureCollectionId}"]`)).toBeVisible();
      await assertAllVisibleImagesLoaded(page, "Drops Directory");

      // Search filter + empty state
      await page.getByTestId("drops-search-input").fill("nonexistent-xyz");
      await expect(page.getByTestId("drops-empty")).toBeVisible();
      await page.getByTestId("drops-search-input").fill("");
      await expect(page.getByTestId("drop-card")).toHaveCount(1);

      await page.screenshot({
        path: path.join(SCREENSHOT_DIR, "06-drops-directory-desktop.png"),
        fullPage: true,
      });

      for (const vp of [
        { width: 1280, height: 800, label: "Directory 1280x800" },
        { width: 768, height: 1024, label: "Directory 768x1024" },
        { width: 390, height: 844, label: "Directory 390x844" },
      ]) {
        await page.setViewportSize({ width: vp.width, height: vp.height });
        await page.waitForTimeout(100);
        await assertNoHorizontalOverflow(page, vp.label);
      }

      // Assert 390x844 stacked mobile sidebar controls layout
      const mobileToolbar = await page.evaluate(() => {
        const sidebar = document.querySelector("aside.drops-sidebar") as HTMLElement | null;
        const controls = document.querySelector(".sidebar-controls") as HTMLElement | null;
        const search = document.querySelector(
          '[data-testid="drops-search-input"]',
        ) as HTMLInputElement | null;
        const sort = document.querySelector(
          '[data-testid="drops-sort-select"]',
        ) as HTMLSelectElement | null;
        if (!sidebar || !controls || !search || !sort) {
          return { found: false as const };
        }
        const sidebarStyle = getComputedStyle(sidebar);
        const controlsStyle = getComputedStyle(controls);
        const searchStyle = getComputedStyle(search);
        const controlsRect = controls.getBoundingClientRect();
        const searchRect = search.getBoundingClientRect();
        const sortRect = sort.getBoundingClientRect();
        const canvas = document.createElement("canvas");
        const ctx = canvas.getContext("2d");
        let placeholderTextWidth = 0;
        if (ctx) {
          ctx.font = `${searchStyle.fontWeight} ${searchStyle.fontSize} ${searchStyle.fontFamily}`;
          placeholderTextWidth = ctx.measureText(search.placeholder || "").width;
        }
        const padLeft = parseFloat(searchStyle.paddingLeft) || 0;
        const padRight = parseFloat(searchStyle.paddingRight) || 0;
        const availablePlaceholderWidth = search.clientWidth - padLeft - padRight;
        return {
          found: true as const,
          sidebarPosition: sidebarStyle.position,
          display: controlsStyle.display,
          controlsWidth: controlsRect.width,
          searchWidth: searchRect.width,
          sortWidth: sortRect.width,
          sortStackedBelowSearch: sortRect.top >= searchRect.bottom - 1,
          placeholder: search.placeholder,
          placeholderTextWidth,
          availablePlaceholderWidth,
        };
      });
      expect(mobileToolbar.found).toBe(true);
      if (mobileToolbar.found) {
        expect(mobileToolbar.sidebarPosition).toBe("static");
        expect(["grid", "flex"]).toContain(mobileToolbar.display);
        expect(mobileToolbar.sortStackedBelowSearch).toBe(true);
        expect(mobileToolbar.sortWidth).toBeGreaterThanOrEqual(mobileToolbar.controlsWidth - 2);
        expect(mobileToolbar.searchWidth).toBeGreaterThanOrEqual(mobileToolbar.controlsWidth - 2);
        expect(mobileToolbar.availablePlaceholderWidth).toBeGreaterThanOrEqual(
          mobileToolbar.placeholderTextWidth,
        );
      }

      await page.screenshot({
        path: path.join(SCREENSHOT_DIR, "07-drops-directory-mobile.png"),
        fullPage: true,
      });

      // --- SECURITY & LEAK AUDIT ---
      const secretLower = rpcStub.fixtureSecretHex.toLowerCase();
      const tokenHash = createHash("sha256").update(savedToken, "utf8").digest("hex");
      for (const req of appServer.apiRequests) {
        expect(req.rawBody.toLowerCase()).not.toContain(secretLower);
      }
      for (const req of rpcStub.requests) {
        expect(req.rawBody.toLowerCase()).not.toContain(secretLower);
      }
      for (const resp of appServer.apiResponses) {
        expect(resp.rawBody).not.toContain(STUB_PYLON_API_KEY);
        expect(resp.rawBody).not.toContain(secretLower);
        expect(resp.rawBody).not.toContain(tokenHash);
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
      expect(storageAudit.keys).toEqual(["pylon_drop_manage_tokens"]);

      expect(expected503Count).toBe(1);
      expect(expected403Count).toBe(1);
      expect(pageErrors).toEqual([]);
      expect(unexpectedConsoleErrors).toEqual([]);
    } finally {
      await appServer.close();
      await mediaStub.close();
      await rpcStub.close();
    }
  });

  test("dropsConfigured=false shows graceful unconfigured banner with zero errors", async ({
    page,
  }) => {
    const rpcStub = await startE2eRpcStub({
      apiKey: STUB_PYLON_API_KEY,
      skipTipChangedInjection: true,
    });
    const mediaStub = await startE2eMediaStub({
      verifyReceipt: rpcStub.verifyReceipt,
      getReceiptMetadataHashes: rpcStub.getReceiptMetadataHashes,
      simulateTransient503Count: 0,
    });
    const appServer = await startE2eAppServer({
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
    });

    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    try {
      await page.goto(`${appServer.baseUrl}/#/drops`, { waitUntil: "networkidle" });
      await expect(page.getByTestId("drops-unconfigured")).toBeVisible();
      const bodyText = await page.locator("body").innerText();
      for (const leak of ["SUPABASE", "apps/server", "/api/", "X-Creator-Token", "Hono"]) {
        expect(bodyText).not.toContain(leak);
      }
      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await appServer.close();
      await mediaStub.close();
      await rpcStub.close();
    }
  });
});
