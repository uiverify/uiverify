import { defineConfig } from "@playwright/test";

// Two projects running one spec, the second after the first, write the same snapshot ids into one archive.
// The second waits for the first only when the first passes: a failed dependency skips its dependents.
const failing = process.env.UIVERIFY_E2E_PROJECTS;
const twoProjects = [
  { name: "first", testMatch: "projects.spec.ts" },
  { name: "second", testMatch: "projects.spec.ts", ...(failing?.startsWith("second") ? { dependencies: ["first"] } : {}) },
];

export default defineConfig({
  testDir: "tests",
  outputDir: process.env.PLAYWRIGHT_E2E_OUTPUT,
  workers: 1,
  retries: 1,
  reporter: [["json"]],
  use: { headless: true, browserName: "chromium" },
  projects: failing ? twoProjects : [{ name: "one", testIgnore: "projects.spec.ts" }],
});
