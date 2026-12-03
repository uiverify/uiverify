import { test } from "@uiverify/playwright";

// UIVERIFY_E2E_PROJECTS is `<project>-flaky` (that project fails its first attempt with the snapshot id the
// other project writes, then passes without it) or `<project>-fails` (it fails every attempt).
const [failing, mode] = (process.env.UIVERIFY_E2E_PROJECTS ?? "").split("-");

test("shares an id across projects", async ({ page, uiVerify }, testInfo) => {
  await page.setContent(`<h1>${testInfo.project.name}</h1>`);
  if (testInfo.project.name !== failing) return;
  if (mode === "fails" || testInfo.retry === 0) throw new Error(`${testInfo.project.name} failed`);
  uiVerify.disableAutoSnapshot();
});
