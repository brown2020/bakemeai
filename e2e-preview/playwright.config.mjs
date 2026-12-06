export default {
  testDir: ".",
  testMatch: "*.spec.mjs",
  timeout: 120_000,
  retries: 0,
  workers: 1,
  reporter: [["list"], ["json", { outputFile: "results.json" }]],
  use: { headless: true, screenshot: "only-on-failure" },
};
