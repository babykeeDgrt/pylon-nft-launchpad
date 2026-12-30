import { defineConfig } from "@playwright/test";

const CHROMIUM_EXECUTABLE_PATH =
  process.env.CHROMIUM_EXECUTABLE_PATH ||
  "/home/michael/.cache/ms-playwright/chromium-1260/chrome-linux64/chrome";

export default defineConfig({
  testDir: "./tests/e2e",
  workers: 1,
  retries: 0,
  timeout: 180_000,
  expect: {
    timeout: 30_000,
  },
  reporter: [["list"]],
  use: {
    headless: true,
    acceptDownloads: true,
    viewport: { width: 1440, height: 960 },
    launchOptions: {
      executablePath: CHROMIUM_EXECUTABLE_PATH,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    },
  },
});
