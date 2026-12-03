import { expect, test as base } from "@uiverify/playwright";

const failFirst = (retry: number) => {
  if (retry === 0) throw new Error("first attempt failed");
};

base("passes on retry", async ({ page }, testInfo) => {
  await page.setContent(`<h1>attempt ${testInfo.retry}</h1>`);
  failFirst(testInfo.retry);
});

base("passes on retry with other snapshots", async ({ page, uiVerify }, testInfo) => {
  await page.setContent("<h1>page</h1>");
  if (testInfo.retry === 0) {
    await uiVerify.snapshot("before");
    failFirst(testInfo.retry);
  }
  await uiVerify.snapshot("after");
});

base("passes on retry with no snapshot", async ({ page, uiVerify }, testInfo) => {
  await page.setContent("<h1>page</h1>");
  failFirst(testInfo.retry);
  uiVerify.disableAutoSnapshot();
});

base("times out on retry", async ({ page }, testInfo) => {
  base.setTimeout(2000);
  await page.setContent("<h1>page</h1>");
  failFirst(testInfo.retry);
  await new Promise(() => {});
});

/** A `page` torn down after `uiVerify` that fails the second attempt once `uiVerify` has torn down. */
const test = base.extend({
  page: async ({ page }, use, testInfo) => {
    await use(page);
    if (testInfo.retry === 1) throw new Error("a later fixture failed");
  },
});

test("fails in a later fixture on retry", async ({ page, uiVerify }, testInfo) => {
  await page.setContent(`<h1>attempt ${testInfo.retry}</h1>`);
  if (testInfo.retry === 0) {
    await uiVerify.snapshot("first");
    expect(testInfo.retry).toBe(1);
  }
  await uiVerify.snapshot("second");
});
