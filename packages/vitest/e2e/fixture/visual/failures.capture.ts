import { describe, expect, test } from "vitest";
import { takeSnapshot } from "@uiverify/vitest";

test("fails its assertion", () => {
  document.body.innerHTML = "<p>failed</p>";
  expect("broken").toBe("fixed");
});

describe.concurrent("concurrently", () => {
  test("passes beside a failing test", async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
  });

  test("fails beside a passing test", async () => {
    throw new Error("concurrent failure");
  });
});

let attempts = 0;
test("passes on retry with another snapshot", { retry: 1 }, async () => {
  attempts++;
  document.body.innerHTML = "<p>page</p>";
  if (attempts === 1) {
    await takeSnapshot("before");
    throw new Error("first attempt failed");
  }
  await takeSnapshot("after");
});

test.fails("fails as expected", () => {
  document.body.innerHTML = "<p>expected failure</p>";
  throw new Error("expected");
});

test.fails("passes though expected to fail", () => {
  document.body.innerHTML = "<p>unexpected pass</p>";
});

// The sibling begins last and finishes first: `duration` is set once Vitest is done with it.
describe.concurrent("after a sibling finished", () => {
  test("snapshots once its sibling finished", async ({ task }) => {
    const sibling = task.suite?.tasks.find((other) => other.name === "finishes first");
    while (sibling?.result?.duration === undefined) await new Promise((resolve) => setTimeout(resolve, 20));
    document.body.innerHTML = "<p>late</p>";
    await takeSnapshot("late");
    throw new Error("late failure");
  });

  test("finishes first", () => {
    document.body.innerHTML = "<p>first</p>";
  });
});

let repetition = 0;
test("passes every repetition", { repeats: 1 }, async () => {
  document.body.innerHTML = "<p>repeated</p>";
  await takeSnapshot(`repetition ${repetition++}`);
});

// The sibling finishes while the snapshot is still being captured: the capture waits for a slow request. The
// sibling begins last, so the snapshot is named after it (the API can't tell concurrent callers apart).
let siblingRunning = false;
let snapshotStarted = false;
describe.concurrent("a sibling finishing during a capture", () => {
  test("snapshots across its sibling's end", { timeout: 15_000 }, async () => {
    while (!siblingRunning) await new Promise((resolve) => setTimeout(resolve, 20));
    document.body.innerHTML = "<p>spanning</p>";
    void fetch(`${__ASSETS__}/held-data`).catch(() => undefined);
    snapshotStarted = true;
    await takeSnapshot("spanning");
  });

  test("finishes during the capture", async () => {
    siblingRunning = true;
    while (!snapshotStarted) await new Promise((resolve) => setTimeout(resolve, 20));
  });
});
