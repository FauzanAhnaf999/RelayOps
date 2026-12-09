import { defineConfig, devices } from "@playwright/test";

const testPort = Number(process.env.RELAYOPS_TEST_PORT ?? 4173);
const baseURL = process.env.RELAYOPS_BASE_URL ?? `http://127.0.0.1:${testPort}`;

export default defineConfig({
  testDir: "./tests",
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? "github" : "list",
  use: {
    ...devices["Desktop Chrome"],
    baseURL,
    headless: true,
    trace: "retain-on-failure",
  },
  webServer: process.env.RELAYOPS_BASE_URL ? undefined : {
    command: "npm run dev",
    url: `${baseURL}/api/orders`,
    // Never reuse an unrelated listener (for example a developer's portfolio)
    // as the backend for seeded state-changing tests.
    reuseExistingServer: false,
    env: { PORT: String(testPort), HOST: "127.0.0.1", RELAYOPS_LOCAL_DEMO: "false" },
    timeout: 30_000,
    stdout: "pipe",
    stderr: "pipe",
  },
});
