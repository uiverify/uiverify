import { expect, test } from "@uiverify/playwright";

test("passes", async ({ page }) => {
  await page.setContent("<h1>passed</h1>");
});

test("fails an assertion", async ({ page }) => {
  await page.setContent("<h1>broken</h1>");
  await expect(page.locator("h1")).toHaveText("fixed", { timeout: 100 });
});

test("times out", async ({ page }) => {
  test.setTimeout(1000);
  await page.setContent("<h1>stuck</h1>");
  await new Promise(() => {});
});

test("expected to fail with its page closed", async ({ page }) => {
  test.fail();
  await page.close();
  throw new Error("expected");
});

test("fails after a manual snapshot", async ({ page, uiVerify }) => {
  await page.setContent("<h1>manual</h1>");
  await uiVerify.snapshot("mid-test");
  throw new Error("failed after its snapshot");
});

test("times out after a manual snapshot", async ({ page, uiVerify }) => {
  test.setTimeout(2000);
  await page.setContent("<h1>manual, then stuck</h1>");
  await uiVerify.snapshot("mid-test");
  await new Promise(() => {});
});

test("fails as expected", async ({ page }) => {
  test.fail();
  await page.setContent("<h1>expected failure</h1>");
  throw new Error("expected");
});

test("passes though expected to fail", async ({ page }) => {
  test.fail();
  await page.setContent("<h1>unexpected pass</h1>");
});
