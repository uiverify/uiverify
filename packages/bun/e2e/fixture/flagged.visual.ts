import { expect, takeSnapshot } from "../../dist/index.js";
import { injectFaults } from "./faults";
import { suite } from "./fixtures";

const SHORT_MS = 4_000;
const faults = injectFaults({});
const { describe, test } = suite(import.meta.path);

describe("Flagged", () => {
  test("passes", async (page) => {
    await page.goto("/locators");
  });

  test("fails only on a page error after its snapshot", async (page) => {
    await page.addInitScript(() => {
      document.addEventListener("click", () => {
        throw new Error("a click handler broke");
      });
    });
    await page.goto("/locators");
    await takeSnapshot("before the click");
    await page.getByRole("heading", { name: "Locators" }).click();
    await Bun.sleep(500);
  });

  faults.testTimeoutMs = SHORT_MS;
  test("times out after a snapshot, then returns", async (page) => {
    await page.goto("/");
    await takeSnapshot("before the timeout");
    await Bun.sleep(SHORT_MS + 1_000);
  });
  faults.testTimeoutMs = undefined;

  test("runs after a timed-out test", async (page) => {
    await page.goto("/locators");
    await expect(page.getByRole("heading", { name: "Locators" })).toBeVisible();
    // Outlasts the timed-out test before it, whose body is still sleeping.
    await Bun.sleep(2_000);
  });

  // Last, so only the file's end comes after it.
  faults.testTimeoutMs = SHORT_MS;
  test("hangs past its timeout after a snapshot", async (page) => {
    await page.goto("/");
    await takeSnapshot("before hanging");
    await new Promise(() => {});
  });
  faults.testTimeoutMs = undefined;
});
