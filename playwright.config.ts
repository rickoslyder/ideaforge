import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "./tests/browser",
  use: { launchOptions: { executablePath: process.env.CHROMIUM_PATH } },
});
