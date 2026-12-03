import { test } from "@uiverify/playwright";

// The run number, so a test can behave differently in a second run into the same archive.
const run = Number(process.env.UIVERIFY_E2E_RUN ?? "1");

test.describe.configure({ retries: 0 });

test("renames its snapshot in run 2", async ({ page, uiVerify }) => {
  await page.setContent("<h1>page</h1>");
  if (run === 1) {
    await uiVerify.snapshot("one");
    throw new Error("run 1 failed");
  }
  await uiVerify.snapshot("two");
});

test("fails in run 1 only", async ({ page }) => {
  await page.setContent("<h1>page</h1>");
  if (run === 1) throw new Error("run 1 failed");
});

test("always passes", async ({ page }) => {
  await page.setContent("<h1>stable</h1>");
});
