import { defineConfig } from "@playwright/test"

/**
 * The performance bench: the production build against an engine with a lot of data (`perf/engine.ts`).
 * It asserts nothing; it prints what it measured and writes it to `test-results/perf/<PERF_LABEL>.json`,
 * so a change can be compared with the build before it. One worker: two pages would share the CPU.
 *
 *   PERF_LABEL=before bun run perf
 *
 * `PERF_CHANNEL=chrome` uses the installed Chrome instead of Playwright's Chromium, and `PERF_CPU=4`
 * slows the page's CPU, 4 by default: on a fast laptop everything fits in a frame. `PERF_DIST` serves
 * another build, so two can be measured one after the other; `PERF_PROFILE=1` also writes a
 * `.cpuprofile` of each measure (build with `--minify false` to read the names).
 */
export default defineConfig({
  testDir: "./perf",
  testMatch: "*.perf.ts",
  timeout: 60_000,
  retries: 0,
  workers: 1,
  reporter: "list",
  outputDir: "test-results/perf-output",
  use: {
    baseURL: "http://localhost:4193",
    channel: process.env.PERF_CHANNEL,
    viewport: { width: 1440, height: 900 },
    serviceWorkers: "block",
    actionTimeout: 15_000,
  },
  webServer: [
    {
      command: "bun perf/engine.ts",
      url: "http://127.0.0.1:4191/__perf",
      reuseExistingServer: false,
      gracefulShutdown: { signal: "SIGTERM", timeout: 3_000 },
    },
    {
      command: `bun run preview --port 4193 --strictPort --outDir ${process.env.PERF_DIST ?? "dist"}`,
      url: "http://localhost:4193",
      reuseExistingServer: false,
    },
  ],
})
